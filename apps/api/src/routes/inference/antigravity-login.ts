/**
 * An Antigravity login that is fit to hand out a copy of. Its access token lasts an hour, a copy
 * cannot refresh itself, and only the worker refreshes the stored login, which it does by itself
 * only for logins a workspace or a home holds. So an exchange on a login about to expire asks the
 * worker for the refresh a launch gets, and waits for the store to have it.
 */
import { InferenceConflictError, InferenceUnavailableError } from "@sealant/api-contracts";
import {
  antigravityTokenCanRefresh,
  needsAntigravitySessionRefresh,
  parseAntigravityTokenJson,
  parseAntigravityTokenPayload,
} from "@sealant/credentials";
import { type ConnectedAccount, ConnectedAccountRepo } from "@sealant/db";
import { currentTraceCarrier } from "@sealant/observability";
import { Cause, Clock, Effect } from "effect";

import { CredentialRefreshPublisherService } from "../../services/control-plane-capabilities/service.js";

/** `agy models` settles in seconds; past this the worker is down or cannot reach Google. */
const REFRESH_WAIT = "45 seconds";
const REFRESH_POLL = "500 millis";

/** An account and its decrypted payload, read together. */
export interface OpenedAccount {
  readonly account: ConnectedAccount;
  readonly payloadJson: string;
}

const readTokenJson = (payloadJson: string): string | undefined => {
  try {
    return parseAntigravityTokenPayload(JSON.parse(payloadJson)).tokenJson;
  } catch {
    return undefined;
  }
};

/** Whether the copy this payload makes would be refused by `agy` as too close to its expiry. */
const isDue = (tokenJson: string, now: number): boolean => {
  const parsed = parseAntigravityTokenJson(tokenJson);
  return parsed.valid && needsAntigravitySessionRefresh(parsed.metadata.expiresAt, now);
};

const ended = (account: ConnectedAccount) =>
  new InferenceConflictError({
    message: `The Antigravity login "${account.name}" has expired and cannot be refreshed. Reconnect Antigravity.`,
  });

/**
 * `opened` as it stands, or as the worker stored it after a refresh. A payload that does not parse
 * comes back as it is: reading the login reports it. Fails with a conflict when the login is over,
 * and as unavailable, to be tried again, when the refresh did not come in time.
 */
export const freshAntigravityLogin = <E, R>(
  opened: OpenedAccount,
  open: (account: ConnectedAccount) => Effect.Effect<OpenedAccount, E, R>,
) =>
  Effect.gen(function* () {
    const { account } = opened;
    const tokenJson = readTokenJson(opened.payloadJson);
    if (tokenJson === undefined || !isDue(tokenJson, yield* Clock.currentTimeMillis)) return opened;
    if (!antigravityTokenCanRefresh(tokenJson)) return yield* ended(account);

    const unavailable = new InferenceUnavailableError({
      message: "The Antigravity login is due a refresh and did not get one in time. Try again.",
    });
    const refreshes = yield* CredentialRefreshPublisherService;
    const trace = yield* currentTraceCarrier;
    yield* refreshes.publishRefreshRequested({ connectedAccountId: account.id, trace }).pipe(
      Effect.tapError((error) =>
        Effect.logWarning(
          `Asking the worker to refresh Antigravity account ${account.id} failed.`,
          Cause.fail(error),
        ),
      ),
      Effect.mapError(() => unavailable),
    );

    const accounts = yield* ConnectedAccountRepo;
    const refreshed = Effect.gen(function* () {
      for (;;) {
        yield* Effect.sleep(REFRESH_POLL);
        const current = yield* accounts
          .getById(account.id)
          .pipe(Effect.mapError(() => unavailable));
        if (current === undefined || current.archivedAt !== null || current.status !== "active") {
          return yield* ended(account);
        }
        if (current.credentialRevision === account.credentialRevision) continue;
        const reopened = yield* open(current);
        const currentToken = readTokenJson(reopened.payloadJson);
        if (currentToken === undefined || !isDue(currentToken, yield* Clock.currentTimeMillis)) {
          return reopened;
        }
      }
    });
    return yield* refreshed.pipe(
      Effect.timeoutOrElse({ duration: REFRESH_WAIT, orElse: () => Effect.fail(unavailable) }),
    );
  });
