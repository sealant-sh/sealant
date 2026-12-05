import type { SealantRuntime } from "@sealant/workspaces";
import { Context, type Effect } from "effect";

import type { ProcessUserVerdict } from "../../routes/process-user.js";

/** Whether a run's executor binds forwards to their owner, or could not be asked. */
export type ForwardOwnerAnswer = boolean | "unreachable";

/**
 * What a run's executor said yes to, kept for a while so each request does not ask it again: that
 * a Linux user may run a process there, and that it binds forwards to their owner. Only a yes is
 * kept (10 minutes, at most 1,024 of each); a refusal or no answer asks again next time, and
 * questions asked at once share one answer.
 */
export interface ExecutorAnswersShape {
  readonly processUser: (
    runId: string,
    user: string,
    ask: Effect.Effect<ProcessUserVerdict, never, SealantRuntime>,
  ) => Effect.Effect<ProcessUserVerdict, never, SealantRuntime>;
  readonly forwardOwner: (
    runId: string,
    ask: Effect.Effect<ForwardOwnerAnswer, never, SealantRuntime>,
  ) => Effect.Effect<ForwardOwnerAnswer, never, SealantRuntime>;
}

export class ExecutorAnswers extends Context.Service<ExecutorAnswers, ExecutorAnswersShape>()(
  "@sealant/api/services/executor-answers/ExecutorAnswers",
) {}
