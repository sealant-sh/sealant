import type { SealantRuntime } from "@sealant/workspaces";
import { Cache, Duration, Effect, Equal, Exit, Hash, Layer } from "effect";

import type { ProcessUserVerdict } from "../../routes/process-user.js";
import { ExecutorAnswers, type ForwardOwnerAnswer } from "./service.js";

/** How long a yes is kept: a user or a capability an executor had seconds ago it still has. */
const YES_TTL = Duration.minutes(10);

/** How many yeses of each kind are kept; the least recently used goes first. */
const CAPACITY = 1024;

/**
 * One question to one run's executor. Two questions are the same when they ask the same run about
 * the same subject; how to ask rides along, and the first asker's way is used.
 */
class Question<A> implements Equal.Equal {
  constructor(
    readonly runId: string,
    readonly subject: string,
    readonly ask: Effect.Effect<A, never, SealantRuntime>,
  ) {}
  [Equal.symbol](that: unknown): boolean {
    return that instanceof Question && that.runId === this.runId && that.subject === this.subject;
  }
  [Hash.symbol](): number {
    return Hash.string(`${this.runId}\u0000${this.subject}`);
  }
}

/** A cache of answers that keeps only those `isYes` accepts. */
const yesCache = <A>(isYes: (answer: A) => boolean) =>
  Cache.makeWith((question: Question<A>) => question.ask, {
    capacity: CAPACITY,
    timeToLive: (exit) => (Exit.isSuccess(exit) && isYes(exit.value) ? YES_TTL : Duration.zero),
    requireServicesAt: "lookup",
  });

export const make: Effect.Effect<ExecutorAnswers["Service"]> = Effect.gen(function* () {
  const processUsers = yield* yesCache((verdict: ProcessUserVerdict) => verdict.kind === "allowed");
  const forwardOwners = yield* yesCache((answer: ForwardOwnerAnswer) => answer === true);
  return ExecutorAnswers.of({
    processUser: (runId, user, ask) => Cache.get(processUsers, new Question(runId, user, ask)),
    forwardOwner: (runId, ask) => Cache.get(forwardOwners, new Question(runId, "", ask)),
  });
});

/** One set of answers per API process, built with its request services. */
export const layer: Layer.Layer<ExecutorAnswers> = Layer.effect(ExecutorAnswers, make);
