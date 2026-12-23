import { defineJobQueue, JobQueue, type JobQueueConsumerMessage } from "@sealant/jobs";
/**
 * The credential refresh queue. Only the worker refreshes a stored login, because only it holds
 * the provider's CLI (`agy`). When the API puts an Antigravity login into a person's home, it
 * enqueues one message naming the account, and the worker refreshes that login now if it is about
 * to expire, pushing the new copy into the home. The worker's sweep refreshes every login in use
 * within a minute anyway, so a message that is lost, dropped or failed costs that minute and
 * nothing else.
 */
import type { TraceCarrier } from "@sealant/observability";
import { Effect } from "effect";

export const credentialRefreshQueueName = "credential-refreshes";

export const credentialRefreshRequestedMessageKind = "credential.refresh.requested";

export interface CredentialRefreshRequestedMessage {
  readonly kind: typeof credentialRefreshRequestedMessageKind;
  /** The connected account whose stored login a home now holds a copy of. */
  readonly connectedAccountId: string;
}

/**
 * One waiting message per account: placements in a burst collapse to one refresh. A refresh holds
 * its claim for at most five minutes, which the active window covers.
 */
export const credentialRefreshQueue = defineJobQueue(credentialRefreshQueueName, {
  activeTimeoutSeconds: 10 * 60,
  collapseWaiting: true,
});

export const parseCredentialRefreshRequestedMessage = (
  input: unknown,
): CredentialRefreshRequestedMessage => {
  if (typeof input !== "object" || input === null) {
    throw new Error("Invalid credential-refreshes message: not an object.");
  }
  const kind: unknown = "kind" in input ? input.kind : undefined;
  const connectedAccountId: unknown =
    "connectedAccountId" in input ? input.connectedAccountId : undefined;
  if (kind !== credentialRefreshRequestedMessageKind) {
    throw new Error(`Invalid credential-refreshes message: unexpected kind ${String(kind)}.`);
  }
  if (typeof connectedAccountId !== "string" || connectedAccountId.length === 0) {
    throw new Error("Invalid credential-refreshes message: missing connectedAccountId.");
  }
  return { kind: credentialRefreshRequestedMessageKind, connectedAccountId };
};

/** Publishes "a home now holds this login" (called by the API's credential put). */
export const publishCredentialRefreshRequested = (
  input: { readonly connectedAccountId: string },
  /** The sender's trace, which the refresh continues. */
  trace?: TraceCarrier,
) => {
  const message: CredentialRefreshRequestedMessage = {
    kind: credentialRefreshRequestedMessageKind,
    connectedAccountId: input.connectedAccountId,
  };
  return Effect.flatMap(JobQueue, (jobs) =>
    jobs.publish({
      queue: credentialRefreshQueue,
      message,
      collapseKey: input.connectedAccountId,
      trace,
    }),
  );
};

export type CredentialRefreshConsumerMessage =
  JobQueueConsumerMessage<CredentialRefreshRequestedMessage>;

export interface ConsumeCredentialRefreshJobsOptions<R> {
  readonly concurrency?: number;
  /** Failing fails the delivery (dead-lettered, never retried); the sweep still refreshes it. */
  readonly onMessage: (
    message: CredentialRefreshConsumerMessage,
  ) => Effect.Effect<void, unknown, R>;
}

export const consumeCredentialRefreshJobs = <R>(options: ConsumeCredentialRefreshJobsOptions<R>) =>
  Effect.flatMap(JobQueue, (jobs) =>
    jobs.consume({
      queue: credentialRefreshQueue,
      ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
      parseMessage: parseCredentialRefreshRequestedMessage,
      onMessage: options.onMessage,
    }),
  );
