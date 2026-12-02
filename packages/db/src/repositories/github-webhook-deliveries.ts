import { and, desc, eq, sql } from "drizzle-orm";
import { Context, Effect, Layer, Schema } from "effect";

import { SealantDB } from "../client.js";
import {
  githubWebhookDeliveries,
  type GitHubWebhookDelivery,
  type GitHubWebhookDeliveryStatus,
  type NewGitHubWebhookDelivery,
} from "../schema.js";

export interface ClaimGitHubWebhookDeliveryInput {
  /** The row's id, when this claim inserts it. */
  readonly id: string;
  readonly deliveryId: string;
  readonly eventType: string;
  readonly action?: string;
  readonly installationExternalId?: string;
  readonly payload?: Record<string, unknown>;
  /** When this delivery arrived: the claim's time. */
  readonly receivedAt: Date;
  /**
   * A claim older than this whose handler never finished (it died) is taken over by a redelivery;
   * one younger is still being processed.
   */
  readonly staleAfterMs: number;
}

/**
 * What a delivery's claim answered: this handler processes it (`claimed`), or another handler
 * processed it or is processing it, and `delivery` says how it stands.
 */
export interface GitHubWebhookDeliveryClaim {
  readonly claimed: boolean;
  readonly delivery: GitHubWebhookDelivery;
}

/** @deprecated Use GitHubWebhookDeliveryRepo + GitHubWebhookDeliveryRepoLive instead. */
export const createGitHubWebhookDeliveryRepository = (): never => {
  throw new Error(
    "createGitHubWebhookDeliveryRepository is disabled during the Effect transition.",
  );
};

/** @deprecated Use GitHubWebhookDeliveryRepoService instead. */
export type GitHubWebhookDeliveryRepository = GitHubWebhookDeliveryRepoService;

const gitHubWebhookDeliveryRepoOperationSchema = Schema.Literals([
  "claimWebhookDelivery",
  "getWebhookDeliveryByDeliveryId",
  "listWebhookDeliveries",
  "markWebhookDeliveryFailed",
  "markWebhookDeliveryProcessed",
]);

export class GitHubWebhookDeliveryRepoInvariantError extends Schema.TaggedError<GitHubWebhookDeliveryRepoInvariantError>()(
  "GitHubWebhookDeliveryRepoInvariantError",
  {
    operation: gitHubWebhookDeliveryRepoOperationSchema,
    message: Schema.String,
  },
) {}

export class GitHubWebhookDeliveryRepoUnexpectedError extends Schema.TaggedError<GitHubWebhookDeliveryRepoUnexpectedError>()(
  "GitHubWebhookDeliveryRepoUnexpectedError",
  {
    operation: gitHubWebhookDeliveryRepoOperationSchema,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export const gitHubWebhookDeliveryRepoErrorSchema = Schema.Union([
  GitHubWebhookDeliveryRepoInvariantError,
  GitHubWebhookDeliveryRepoUnexpectedError,
]);

export type GitHubWebhookDeliveryRepoError = typeof gitHubWebhookDeliveryRepoErrorSchema.Type;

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

const withGitHubWebhookDeliveryRepoError = <A>(
  operation: GitHubWebhookDeliveryRepoOperation,
  effect: Effect.Effect<A, unknown>,
): Effect.Effect<A, GitHubWebhookDeliveryRepoError> => {
  return effect.pipe(
    Effect.mapError((cause) => mapGitHubWebhookDeliveryRepoError(operation, cause)),
  );
};

export interface GitHubWebhookDeliveryRepoService {
  /**
   * Claims the delivery for this handler, in one statement: a delivery never seen is recorded
   * `received`; one whose processing failed, or whose claim went stale, is claimed again. A
   * delivery processed, ignored, or in another handler's hands is answered unclaimed, so two
   * handlers of one delivery never both process it.
   */
  readonly claimWebhookDelivery: (
    input: ClaimGitHubWebhookDeliveryInput,
  ) => Effect.Effect<GitHubWebhookDeliveryClaim, GitHubWebhookDeliveryRepoError>;
  readonly getWebhookDeliveryByDeliveryId: (
    deliveryId: string,
  ) => Effect.Effect<GitHubWebhookDelivery | undefined, GitHubWebhookDeliveryRepoError>;
  readonly markWebhookDeliveryProcessed: (input: {
    readonly deliveryId: string;
    readonly processedAt?: Date;
    readonly status?: Extract<GitHubWebhookDeliveryStatus, "processed" | "ignored">;
  }) => Effect.Effect<GitHubWebhookDelivery | null, GitHubWebhookDeliveryRepoError>;
  /**
   * Records the claimed delivery's processing as failed; `null` when it is no longer claimed (it
   * was processed or ignored meanwhile), which is left as it is.
   */
  readonly markWebhookDeliveryFailed: (input: {
    readonly deliveryId: string;
    readonly errorMessage: string;
    readonly processedAt?: Date;
  }) => Effect.Effect<GitHubWebhookDelivery | null, GitHubWebhookDeliveryRepoError>;
  readonly listWebhookDeliveries: (
    limit?: number,
  ) => Effect.Effect<readonly GitHubWebhookDelivery[], GitHubWebhookDeliveryRepoError>;
}

export class GitHubWebhookDeliveryRepo extends Context.Service<
  GitHubWebhookDeliveryRepo,
  GitHubWebhookDeliveryRepoService
>()("@sealant/db/GitHubWebhookDeliveryRepo") {}

export const GitHubWebhookDeliveryRepoLive = Layer.effect(
  GitHubWebhookDeliveryRepo,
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
  }),
);
