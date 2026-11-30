/**
 * GitHub webhook deliveries are idempotent by delivery id: a redelivery of one already processed
 * changes nothing, but a redelivery of one whose processing failed (here, the installation's
 * repositories could not be listed) runs it again, as GitHub's redelivery is its retry.
 */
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
import { Effect, Layer, Result } from "effect";
import { describe, expect, it } from "vitest";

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

/** A GitHub that fails to list the installation's repositories `failures` times, then answers. */
const world = (failures: number) => {
  const deliveries = new Map<string, GitHubWebhookDelivery>();
  let listings = 0;
  const installation = githubInstallationRow({
    id: "ghi_1",
    externalInstallationId: "42",
    status: "active",
  });
  const layer = Layer.mergeAll(
    Layer.succeed(
      GitHubSourceIntegrationService,
      fakeService({
        isWebhookVerificationConfigured: () => true,
        verifyWebhookSignature: () => true,
        listInstallationRepositories: () =>
          Effect.suspend(() => {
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
      }),
    ),
    Layer.succeed(
      GitHubWebhookDeliveryRepo,
      fakeService({
        getWebhookDeliveryByDeliveryId: (deliveryId: string) =>
          Effect.sync(() => deliveries.get(deliveryId)),
        createWebhookDelivery: (input) =>
          Effect.sync(() => {
            const existing = deliveries.get(input.deliveryId);
            if (existing !== undefined) return existing;
            const created: GitHubWebhookDelivery = {
              id: input.id,
              deliveryId: input.deliveryId,
              eventType: input.eventType,
              action: input.action ?? null,
              installationExternalId: input.installationExternalId ?? null,
              payload: input.payload ?? null,
              receivedAt: new Date(),
              processedAt: null,
              status: "received",
              errorMessage: null,
            };
            deliveries.set(input.deliveryId, created);
            return created;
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
            if (delivery === undefined) return null;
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
  const deliver = (deliveryId: string) =>
    Effect.runPromise(
      handleWebhook(installationEvent(deliveryId)).pipe(Effect.result, Effect.provide(layer)),
    );
  return { deliver, deliveries, listings: () => listings };
};

describe("a GitHub webhook delivery", () => {
  it("runs again when GitHub redelivers one whose processing failed", async () => {
    const github = world(1);

    const first = await github.deliver("dlv_1");
    expect(Result.isFailure(first)).toBe(true);
    expect(github.deliveries.get("dlv_1")?.status).toBe("failed");

    const redelivered = await github.deliver("dlv_1");
    expect(redelivered).toMatchObject({
      _tag: "Success",
      success: { deliveryId: "dlv_1", status: "processed" },
    });
    expect(github.listings()).toBe(2);
    expect(github.deliveries.get("dlv_1")).toMatchObject({
      status: "processed",
      errorMessage: null,
    });
  });

  it("changes nothing when GitHub redelivers one already processed", async () => {
    const github = world(0);

    await github.deliver("dlv_2");
    const redelivered = await github.deliver("dlv_2");

    expect(redelivered).toMatchObject({
      _tag: "Success",
      success: { deliveryId: "dlv_2", status: "processed" },
    });
    // The installation's repositories were synced once.
    expect(github.listings()).toBe(1);
  });
});
