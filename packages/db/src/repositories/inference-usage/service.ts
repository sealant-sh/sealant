import { Context, Effect, Schema } from "effect";

export class InferenceUsageRepoError extends Schema.TaggedError<InferenceUsageRepoError>()(
  "InferenceUsageRepoError",
  {
    operation: Schema.String,
    message: Schema.String,
    cause: Schema.Unknown,
  },
) {}

export interface InferenceUsageRepoService {
  /** Tokens (input + output) the owner has spent on `day` (`YYYY-MM-DD`, UTC). */
  readonly tokensOn: (
    ownerUserId: string,
    day: string,
  ) => Effect.Effect<number, InferenceUsageRepoError>;
  readonly record: (input: {
    readonly ownerUserId: string;
    readonly day: string;
    readonly inputTokens: number;
    readonly outputTokens: number;
  }) => Effect.Effect<void, InferenceUsageRepoError>;
}

export class InferenceUsageRepo extends Context.Service<
  InferenceUsageRepo,
  InferenceUsageRepoService
>()("@sealant/db/repositories/inference-usage/InferenceUsageRepo") {}
