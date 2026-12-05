import { Context, Effect, Schema } from "effect";

import { type GitHubWebhookDelivery, type GitHubWebhookDeliveryStatus } from "../../schema.js";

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

/** @deprecated Use GitHubWebhookDeliveryRepoService instead. */
export type GitHubWebhookDeliveryRepository = GitHubWebhookDeliveryRepoService;

export const gitHubWebhookDeliveryRepoOperationSchema = Schema.Literals([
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
>()("@sealant/db/repositories/github-webhook-deliveries/GitHubWebhookDeliveryRepo") {}
