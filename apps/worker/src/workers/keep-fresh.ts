/**
 * What the Claude, Codex and Antigravity keep-fresh sweepers share (docs/connected-accounts-design.md
 * §6a "One refresher"): refreshing a login only from the account as it stands once claimed, and
 * pushing the refreshed copy to running workspaces with a mark the next sweep reads when one missed
 * it.
 *
 * A sweep lists every account once, then refreshes them one after another, minutes apart. By the
 * time an account's turn comes, another worker or a reconnect may have rotated its login: the
 * refresh token in the listed row is spent, and handing it to the CLI can trip the provider's reuse
 * detection and end the login the person just made. So the listed row decides only whether to
 * claim; the claim hands back the row as it stands, and that row alone decides whether to refresh
 * and supplies the login the CLI is given.
 */
import { type ConnectedAccount, ConnectedAccountSyncRepo } from "@sealant/db";
import {
  pushCredentialCopy,
  type CredentialPushProvider,
  type PushCredentialCopyInput,
} from "@sealant/workspaces";
import { Cause, Effect } from "effect";

/**
 * - `refreshed`: the CLI refreshed, the store has the new login, running workspaces got the copy.
 * - `refused`: the provider refused the refresh for good: the login is ended.
 * - `fresh`: the login needs no refresh yet.
 * - `skipped`: nothing to say about this login (a key, a copy, another refresher holds it).
 * - `failed`: nothing was learned (a network fault, a crash); the next sweep tries again.
 */
export type KeepFreshOutcome = "refreshed" | "refused" | "fresh" | "skipped" | "failed";

/** What a sweeper's look at one account found. */
export type KeepFreshLook<Login> =
  | { readonly kind: "skipped" }
  /** `copyJson`: the copy running workspaces hold, made only to push again one they missed. */
  | { readonly kind: "fresh"; readonly copyJson: () => string }
  | { readonly kind: "due"; readonly login: Login };

/** Where a refreshed copy goes, and how. */
export type KeepFreshPush = Pick<
  PushCredentialCopyInput,
  "credentialCipher" | "targetOptions" | "controlChannel"
> & { readonly provider: CredentialPushProvider };

/** Set in an account's metadata while a running workspace or home may hold a copy it revoked. */
const PUSH_INCOMPLETE = "lastPushIncomplete";

const pushWasIncomplete = (account: ConnectedAccount): boolean =>
  account.metadata[PUSH_INCOMPLETE] === true;

/**
 * Pushes `copyJson` to every running workspace and home holding the account, and records whether
 * one was left unwritten after its retries. A workspace with no address to reach does not count:
 * trying it again cannot help. Never fails.
 */
export const pushRefreshedCopy = (input: {
  readonly account: ConnectedAccount;
  readonly copyJson: string;
  readonly push: KeepFreshPush;
  readonly describe: string;
}) =>
  Effect.gen(function* () {
    const incomplete = yield* pushCredentialCopy({
      ...input.push,
      connectedAccountId: input.account.id,
      copyJson: input.copyJson,
    }).pipe(
      Effect.map((summary) => summary.failed > 0),
      Effect.catch((error) =>
        Effect.logWarning(
          `${input.describe}: pushing the refreshed copy failed.`,
          Cause.fail(error),
        ).pipe(Effect.as(true)),
      ),
    );
    if (incomplete === pushWasIncomplete(input.account)) return;
    yield* (yield* ConnectedAccountSyncRepo)
      .updateSyncState({ id: input.account.id, metadataPatch: { [PUSH_INCOMPLETE]: incomplete } })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning(
            `${input.describe}: could not record how the push went.`,
            Cause.fail(error),
          ),
        ),
      );
  });

/**
 * Refreshes `account` when `look` finds it due: first on the listed row, so a login that is fresh
 * takes no claim, then again on the row the claim hands back. `refresh` sees only the claimed row
 * and its login, and runs inside the claim's release, so a failure anywhere in it (setting up the
 * CLI's home included) gives the claim back. A fresh login a running workspace missed the last
 * push of is pushed again.
 */
export const refreshUnderClaim = <Login, E1, R1, E2, R2>(input: {
  readonly account: ConnectedAccount;
  readonly now: number;
  readonly claimMs: number;
  readonly describe: string;
  readonly push: KeepFreshPush;
  readonly look: (account: ConnectedAccount) => Effect.Effect<KeepFreshLook<Login>, E1, R1>;
  readonly refresh: (
    claimed: ConnectedAccount,
    login: Login,
  ) => Effect.Effect<KeepFreshOutcome, E2, R2>;
}) =>
  Effect.gen(function* () {
    const { describe } = input;
    const listed = yield* input.look(input.account);
    if (listed.kind === "fresh" && pushWasIncomplete(input.account)) {
      yield* Effect.logInfo(`${describe}: pushing again the copy a running workspace missed.`);
      yield* Effect.try(listed.copyJson).pipe(
        Effect.flatMap((copyJson) =>
          pushRefreshedCopy({ account: input.account, copyJson, push: input.push, describe }),
        ),
        Effect.catch((error) =>
          Effect.logWarning(`${describe}: the stored login makes no copy to push.`, error),
        ),
      );
    }
    if (listed.kind !== "due") return listed.kind;

    // One refresh per login at a time, across every worker: a second refresher would spend the
    // refresh token this one is using.
    const accounts = yield* ConnectedAccountSyncRepo;
    const until = new Date(input.now + input.claimMs);
    const claimed = yield* accounts.claimRefresh({
      id: input.account.id,
      until,
      now: new Date(input.now),
    });
    if (claimed === undefined) {
      yield* Effect.logInfo(`${describe} skipped-claimed: another refresher holds this login.`);
      return "skipped" as const;
    }

    return yield* Effect.gen(function* () {
      if (claimed.status !== "active") {
        yield* Effect.logInfo(`${describe} skipped: the login is ${claimed.status} now.`);
        return "skipped" as const;
      }
      const current = yield* input.look(claimed);
      if (current.kind !== "due") {
        yield* Effect.logInfo(
          `${describe} ${current.kind}: the login changed since the sweep listed it; left as it is.`,
        );
        return current.kind;
      }
      return yield* input.refresh(claimed, current.login);
    }).pipe(
      // A pass that outlived its claim gives back only its own, never the next refresher's.
      Effect.ensuring(
        accounts.releaseRefresh({ id: claimed.id, claimedUntil: until }).pipe(
          Effect.ignore({
            log: "Warn",
            message: "A refresh claim was not given back; it lapses on its own",
          }),
        ),
      ),
    );
  });
