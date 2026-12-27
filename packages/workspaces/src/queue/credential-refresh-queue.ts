import { defineJobQueue, JobQueue, type JobQueueConsumerMessage } from "@sealant/jobs";
/**
 * The credential refresh queue. Only the worker refreshes a stored login, so the API asks it to:
 * one message naming the account, and the worker refreshes that login now if it is about to expire.
 * The API sends one when it puts an Antigravity login into a person's home, where the worker's
 * sweep would refresh it within a minute anyway, and when an inference exchange needs a login that
 * is about to expire. The sweep covers only logins in use, so an exchange whose message is lost
 * fails and is tried again.
 */
import type { TraceCarrier } from "@sealant/observability";
import { Effect } from "effect";

export const credentialRefreshQueueName = "credential-refreshes";

export const credentialRefreshRequestedMessageKind = "credential.refresh.requested";

export interface CredentialRefreshRequestedMessage {
  readonly kind: typeof credentialRefreshRequestedMessageKind;
  /** The connected account whose stored login is about to be used. */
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

/** Asks the worker to refresh this login if it is about to expire. */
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
