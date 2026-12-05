/**
 * A GitHub webhook delivery's claim against a real, migrated Postgres: of several handlers of one
 * delivery, exactly one claims it; a handler that lost, or whose claim was taken over, never
 * writes `failed` over a delivery processed meanwhile; a failed or stale claim is claimed again.
 * Gated on SEALANT_TEST_DATABASE_URL (a disposable database; the deliveries are removed at the end).
 */
import { randomUUID } from "node:crypto";

import * as PgClient from "@effect/sql-pg/PgClient";
import { describe, expect, it } from "@effect/vitest";
import { inArray } from "drizzle-orm";
import { Effect, Layer, Redacted } from "effect";

import { SealantDB } from "../client/service.js";
import * as SealantDBLayer from "../client/layer.js";
import { githubWebhookDeliveries } from "../schema/control-plane.js";
import { GitHubWebhookDeliveryRepo } from "./github-webhook-deliveries/service.js";
import * as GitHubWebhookDeliveryRepoLayer from "./github-webhook-deliveries/layer.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

const TestLayer = GitHubWebhookDeliveryRepoLayer.layer.pipe(
  Layer.provideMerge(SealantDBLayer.layer),
  Layer.provideMerge(PgClient.layer({ url: Redacted.make(DATABASE_URL ?? "") })),
);

const STALE_AFTER_MS = 5 * 60_000;
const T0 = Date.parse("2026-12-01T00:00:00.000Z");

/** Fresh delivery ids, removed when the test ends. */
const deliveryIds = (count: number) =>
  Effect.gen(function* () {
    const db = yield* SealantDB;
    const ids = Array.from({ length: count }, () => `dlv_${randomUUID()}`);
    yield* Effect.addFinalizer(() =>
      Effect.orDie(
        db.delete(githubWebhookDeliveries).where(inArray(githubWebhookDeliveries.deliveryId, ids)),
      ).pipe(Effect.ignore),
    );
    return ids;
  });

const claim = (deliveryId: string, atMs: number) =>
  Effect.flatMap(GitHubWebhookDeliveryRepo, (repo) =>
    repo.claimWebhookDelivery({
      id: randomUUID(),
      deliveryId,
      eventType: "installation",
      receivedAt: new Date(atMs),
      staleAfterMs: STALE_AFTER_MS,
    }),
  );

describe.skipIf(DATABASE_URL === undefined)("a GitHub webhook delivery's claim (Postgres)", () => {
  it.live("is won by one of several racing handlers, and a loser never fails it", () =>
    Effect.gen(function* () {
      const repo = yield* GitHubWebhookDeliveryRepo;
      const [deliveryId = ""] = yield* deliveryIds(1);

      const claims = yield* Effect.all(
        Array.from({ length: 8 }, () => claim(deliveryId, T0)),
        { concurrency: "unbounded" },
      );
      expect(claims.filter((answer) => answer.claimed)).toHaveLength(1);
      expect(claims.filter((answer) => !answer.claimed)[0]?.delivery.status).toBe("received");

      // The winner processes it; a stale handler's failure then changes nothing.
      yield* repo.markWebhookDeliveryProcessed({ deliveryId });
      const late = yield* repo.markWebhookDeliveryFailed({ deliveryId, errorMessage: "late" });
      expect(late).toBeNull();
      expect(yield* repo.getWebhookDeliveryByDeliveryId(deliveryId)).toMatchObject({
        status: "processed",
        errorMessage: null,
      });
      // A redelivery of a processed delivery is not claimed.
      expect((yield* claim(deliveryId, T0 + 2 * STALE_AFTER_MS)).claimed).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("is claimed again once its processing failed, or once its claim went stale", () =>
    Effect.gen(function* () {
      const repo = yield* GitHubWebhookDeliveryRepo;
      const [failing = "", abandoned = ""] = yield* deliveryIds(2);

      expect((yield* claim(failing, T0)).claimed).toBe(true);
      yield* repo.markWebhookDeliveryFailed({ deliveryId: failing, errorMessage: "GitHub 502" });
      expect((yield* claim(failing, T0 + 1000)).claimed).toBe(true);

      // A handler that died holds its claim only for the stale window.
      expect((yield* claim(abandoned, T0)).claimed).toBe(true);
      expect((yield* claim(abandoned, T0 + STALE_AFTER_MS - 1000)).claimed).toBe(false);
      expect((yield* claim(abandoned, T0 + STALE_AFTER_MS + 1000)).claimed).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );
});
