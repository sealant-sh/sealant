import { and, desc, eq, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../client/service.js";
import { githubWebhookDeliveries, type NewGitHubWebhookDelivery } from "../../schema.js";
import {
  GitHubWebhookDeliveryRepo,
  type GitHubWebhookDeliveryRepoError,
  GitHubWebhookDeliveryRepoInvariantError,
  gitHubWebhookDeliveryRepoOperationSchema,
  type GitHubWebhookDeliveryRepoService,
  GitHubWebhookDeliveryRepoUnexpectedError,
} from "./service.js";

type GitHubWebhookDeliveryRepoOperation = typeof gitHubWebhookDeliveryRepoOperationSchema.Type;

const mapGitHubWebhookDeliveryRepoError = (
  operation: GitHubWebhookDeliveryRepoOperation,
  cause: unknown,
): GitHubWebhookDeliveryRepoError => {
  if (
    cause instanceof GitHubWebhookDeliveryRepoInvariantError ||
    cause instanceof GitHubWebhookDeliveryRepoUnexpectedError
  ) {
    return cause;
  }

  return new GitHubWebhookDeliveryRepoUnexpectedError({
    operation,
    message: cause instanceof Error ? cause.message : `${operation} failed.`,
    cause,
  });
};

const withGitHubWebhookDeliveryRepoError = <A, E>(
  operation: GitHubWebhookDeliveryRepoOperation,
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, GitHubWebhookDeliveryRepoError> => {
  return effect.pipe(
    Effect.mapError((cause) => mapGitHubWebhookDeliveryRepoError(operation, cause)),
  );
};

export const make: Effect.Effect<GitHubWebhookDeliveryRepo["Service"], never, SealantDB> =
  Effect.gen(function* () {
    const db = yield* SealantDB;

    const getWebhookDeliveryByDeliveryId = (deliveryId: string) =>
      withGitHubWebhookDeliveryRepoError(
        "getWebhookDeliveryByDeliveryId",
        Effect.gen(function* () {
          const [delivery] = yield* db
            .select()
            .from(githubWebhookDeliveries)
            .where(eq(githubWebhookDeliveries.deliveryId, deliveryId))
            .limit(1);

          return delivery;
        }),
      );

    return {
      claimWebhookDelivery: (input) =>
        withGitHubWebhookDeliveryRepoError(
          "claimWebhookDelivery",
          Effect.gen(function* () {
            const fields = {
              eventType: input.eventType,
              action: input.action ?? null,
              installationExternalId: input.installationExternalId ?? null,
              payload: input.payload ?? null,
              receivedAt: input.receivedAt,
              status: "received",
              processedAt: null,
              errorMessage: null,
            } as const;
            const staleBefore = new Date(input.receivedAt.getTime() - input.staleAfterMs);
            const [claimed] = yield* db
              .insert(githubWebhookDeliveries)
              .values({
                id: input.id,
                deliveryId: input.deliveryId,
                ...fields,
              } satisfies NewGitHubWebhookDelivery)
              .onConflictDoUpdate({
                target: githubWebhookDeliveries.deliveryId,
                set: fields,
                // A failed delivery is retried; a claim nobody finished in time is taken over.
                setWhere: sql`${githubWebhookDeliveries.status} = 'failed' or (${githubWebhookDeliveries.status} = 'received' and ${githubWebhookDeliveries.receivedAt} < ${staleBefore.toISOString()}::timestamptz)`,
              })
              .returning();

            if (claimed !== undefined) {
              return { claimed: true, delivery: claimed };
            }

            const existing = yield* getWebhookDeliveryByDeliveryId(input.deliveryId);
            if (existing === undefined) {
              return yield* new GitHubWebhookDeliveryRepoInvariantError({
                operation: "claimWebhookDelivery",
                message: "A GitHub webhook delivery's claim conflicted, and no delivery holds it.",
              });
            }

            return { claimed: false, delivery: existing };
          }),
        ),

      getWebhookDeliveryByDeliveryId,

      markWebhookDeliveryProcessed: (input) =>
        withGitHubWebhookDeliveryRepoError(
          "markWebhookDeliveryProcessed",
          Effect.gen(function* () {
            const [delivery] = yield* db
              .update(githubWebhookDeliveries)
              .set({
                status: input.status ?? "processed",
                processedAt: input.processedAt ?? new Date(),
                errorMessage: null,
              })
              .where(eq(githubWebhookDeliveries.deliveryId, input.deliveryId))
              .returning();

            return delivery ?? null;
          }),
        ),

      markWebhookDeliveryFailed: (input) =>
        withGitHubWebhookDeliveryRepoError(
          "markWebhookDeliveryFailed",
          Effect.gen(function* () {
            const [delivery] = yield* db
              .update(githubWebhookDeliveries)
              .set({
                status: "failed",
                errorMessage: input.errorMessage,
                processedAt: input.processedAt ?? new Date(),
              })
              // Only while it is claimed: a delivery processed meanwhile stays processed.
              .where(
                and(
                  eq(githubWebhookDeliveries.deliveryId, input.deliveryId),
                  eq(githubWebhookDeliveries.status, "received"),
                ),
              )
              .returning();

            return delivery ?? null;
          }),
        ),

      listWebhookDeliveries: (limit = 100) =>
        withGitHubWebhookDeliveryRepoError(
          "listWebhookDeliveries",
          db
            .select()
            .from(githubWebhookDeliveries)
            .orderBy(desc(githubWebhookDeliveries.receivedAt))
            .limit(limit),
        ),
    } satisfies GitHubWebhookDeliveryRepoService;
  });

export const layer: Layer.Layer<GitHubWebhookDeliveryRepo, never, SealantDB> = Layer.effect(
  GitHubWebhookDeliveryRepo,
  make,
);
