/**
 * GitHub webhook deliveries are idempotent by delivery id: a redelivery of one already processed
 * changes nothing, but a redelivery of one whose processing failed (here, the installation's
 * repositories could not be listed) runs it again, as GitHub's redelivery is its retry.
 */
import { describe, expect, it } from "@effect/vitest";
import {
  GitHubInstallationRepo,
  GitHubInstallationRepositoryCacheRepo,
  GitHubWebhookDeliveryRepo,
  RepositoryProfileRepo,
  type GitHubWebhookDelivery,
} from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import { githubInstallationRow } from "@sealant/db/testing/rows";
import {
  GitHubSourceIntegrationHttpError,
  GitHubSourceIntegrationService,
} from "@sealant/source-integrations";
import { Deferred, Effect, Fiber, Layer, Result } from "effect";

import { handleWebhook } from "./github.module.js";

const installationEvent = (deliveryId: string) => ({
  deliveryIdHeader: deliveryId,
  eventTypeHeader: "installation",
  signatureHeader: "sha256=verified-by-the-fake",
  payloadText: JSON.stringify({
    action: "created",
    installation: { id: 42, account: { login: "octo-org", id: 7, type: "Organization" } },
  }),
});

/**
 * A GitHub that fails to list the installation's repositories `failures` times, then answers; with
 * `hold`, each listing waits for it first.
 */
const world = (failures: number, hold?: Deferred.Deferred<void>) => {
  const deliveries = new Map<string, GitHubWebhookDelivery>();
  let listings = 0;
  const installation = githubInstallationRow({
    id: "ghi_1",
    externalInstallationId: "42",
    status: "active",
  });
  const serviceLayer = Layer.mergeAll(
    Layer.succeed(
      GitHubSourceIntegrationService,
      fakeService({
        isWebhookVerificationConfigured: () => true,
        verifyWebhookSignature: () => true,
        listInstallationRepositories: () =>
          (hold === undefined ? Effect.void : Deferred.await(hold)).pipe(
            Effect.andThen(() => {
              listings += 1;
              return listings <= failures
                ? Effect.fail(
                    new GitHubSourceIntegrationHttpError({
                      operation: "listInstallationRepositories",
                      statusCode: 502,
                      message: "GitHub answered 502",
                    }),
                  )
                : Effect.succeed([]);
            }),
          ),
      }),
    ),
    Layer.succeed(
      GitHubWebhookDeliveryRepo,
      fakeService({
        // As the repository: one statement claims a delivery never seen, one whose processing
        // failed, or one whose claim is older than the stale window.
        claimWebhookDelivery: (input) =>
          Effect.sync(() => {
            const existing = deliveries.get(input.deliveryId);
            const takeable =
              existing === undefined ||
              existing.status === "failed" ||
              (existing.status === "received" &&
                existing.receivedAt.getTime() < input.receivedAt.getTime() - input.staleAfterMs);
            if (existing !== undefined && !takeable) return { claimed: false, delivery: existing };
            const claimed: GitHubWebhookDelivery = {
              id: existing?.id ?? input.id,
              deliveryId: input.deliveryId,
              eventType: input.eventType,
              action: input.action ?? null,
              installationExternalId: input.installationExternalId ?? null,
              payload: input.payload ?? null,
              receivedAt: input.receivedAt,
              processedAt: null,
              status: "received",
              errorMessage: null,
            };
            deliveries.set(input.deliveryId, claimed);
            return { claimed: true, delivery: claimed };
          }),
        markWebhookDeliveryProcessed: (input) =>
          Effect.sync(() => {
            const delivery = deliveries.get(input.deliveryId);
            if (delivery === undefined) return null;
            const processed = {
              ...delivery,
              status: input.status ?? "processed",
              errorMessage: null,
            } satisfies GitHubWebhookDelivery;
            deliveries.set(input.deliveryId, processed);
            return processed;
          }),
        markWebhookDeliveryFailed: (input) =>
          Effect.sync(() => {
            const delivery = deliveries.get(input.deliveryId);
            if (delivery?.status !== "received") return null;
            const failed = {
              ...delivery,
              status: "failed",
              errorMessage: input.errorMessage,
            } satisfies GitHubWebhookDelivery;
            deliveries.set(input.deliveryId, failed);
            return failed;
          }),
      }),
    ),
    Layer.succeed(
      GitHubInstallationRepo,
      fakeService({
        getInstallationByExternalId: () => Effect.succeed(installation),
        getInstallationById: () => Effect.succeed(installation),
        upsertInstallation: () => Effect.succeed(installation),
        setInstallationStatus: () => Effect.succeed(installation),
      }),
    ),
    Layer.succeed(
      GitHubInstallationRepositoryCacheRepo,
      fakeService({ markInstallationRepositoriesRemoved: () => Effect.succeed(0) }),
    ),
    Layer.succeed(RepositoryProfileRepo, fakeService({})),
  );
  const delivering = (deliveryId: string) =>
    handleWebhook(installationEvent(deliveryId)).pipe(Effect.result, Effect.provide(serviceLayer));
  const deliver = (deliveryId: string) => delivering(deliveryId);
  return { deliver, delivering, deliveries, listings: () => listings };
};

describe("a GitHub webhook delivery", () => {
  it.effect("runs again when GitHub redelivers one whose processing failed", () =>
    Effect.gen(function* () {
      const github = world(1);

      const first = yield* github.deliver("dlv_1");
      expect(Result.isFailure(first)).toBe(true);
      expect(github.deliveries.get("dlv_1")?.status).toBe("failed");

      const redelivered = yield* github.deliver("dlv_1");
      expect(redelivered).toMatchObject({
        _tag: "Success",
        success: { deliveryId: "dlv_1", status: "processed" },
      });
      expect(github.listings()).toBe(2);
      expect(github.deliveries.get("dlv_1")).toMatchObject({
        status: "processed",
        errorMessage: null,
      });
    }),
  );

  it.effect("changes nothing when GitHub redelivers one already processed", () =>
    Effect.gen(function* () {
      const github = world(0);

      yield* github.deliver("dlv_2");
      const redelivered = yield* github.deliver("dlv_2");

      expect(redelivered).toMatchObject({
        _tag: "Success",
        success: { deliveryId: "dlv_2", status: "processed" },
      });
      // The installation's repositories were synced once.
      expect(github.listings()).toBe(1);
    }),
  );

  it.effect(
    "is processed once when GitHub redelivers it while the first delivery is still processing",
    () =>
      Effect.gen(function* () {
        const hold = Effect.runSync(Deferred.make<void>());
        const github = world(0, hold);

        const outcome = yield* Effect.gen(function* () {
          const first = yield* Effect.forkChild(github.delivering("dlv_3"));
          yield* Effect.repeat(Effect.yieldNow, { times: 50 });
          const redelivered = yield* github.delivering("dlv_3");
          yield* Deferred.succeed(hold, undefined);
          return { redelivered, first: yield* Fiber.join(first) };
        });

        expect(outcome.redelivered).toMatchObject({
          _tag: "Success",
          success: { deliveryId: "dlv_3", status: "received" },
        });
        expect(outcome.first).toMatchObject({
          _tag: "Success",
          success: { deliveryId: "dlv_3", status: "processed" },
        });
        expect(github.listings()).toBe(1);
        expect(github.deliveries.get("dlv_3")?.status).toBe("processed");
      }),
  );
});
