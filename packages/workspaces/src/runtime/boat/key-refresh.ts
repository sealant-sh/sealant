import type { BoatKeyReport } from "@sealant/api-contracts";
/**
 * Keeps every Boat key's report fresh without anyone asking: the install's own key and each stored
 * account's are checked against Boat (read-only) once their last report is older than
 * `everyMs`, and the new report replaces it. A key Boat now refuses is reported as refused; a check
 * Boat does not answer keeps the last report. Nothing here creates, changes or deletes anything in
 * Boat, and no key reaches a report, a log or an error.
 */
import type { CredentialCipherService } from "@sealant/credentials";
import { BoatAccountRepo, BoatInstallRepo, BoatWalletRepo } from "@sealant/db";
import type { NativeReopenReason } from "@sealant/validators";
import { Effect, Option, Schema } from "effect";

import { HttpBoatApi } from "./api.js";
import { BoatSecret, type BoatResult } from "./config.js";
import { observeBoatKey, type BoatKeyCheckClient } from "./key-check.js";

/** Once a day: enough to see an expiry approaching or an account suspended. */
export const BOAT_KEY_REFRESH_MS = 24 * 3_600_000;

/**
 * The quarantine reasons (`NATIVE_REOPEN_BOAT_FAILURES`) whose cause a report shows cleared, each by
 * what Boat itself answered: the key is accepted now (Boat showed who it is); the permissions
 * sealant needs are all held and the key reaches every VM; the account is active; the wallet can
 * start a VM; a saved snapshot slot is free. A cause the report did not observe is not cleared. A
 * key rotation reopens every reason (`reopenBoatQuarantine` with no `reasons`).
 */
export const boatReopenableReasons = (report: BoatKeyReport): readonly NativeReopenReason[] => {
  const reasons: NativeReopenReason[] = [];
  const { identity, permissions, start, snapshots } = report;
  if (identity.observed)
    reasons.push(
      "native-boat-key-refused",
      "native-boat-key-expired",
      "native-boat-organization-mismatch",
    );
  if (permissions.observed && !permissions.limitedToSandboxes)
    reasons.push("native-boat-sandbox-outside-key");
  if (permissions.observed && permissions.missing.length === 0)
    reasons.push("native-boat-permission-missing");
  if (identity.observed && identity.accountStatus === "active")
    reasons.push("native-boat-account-suspended");
  if (start.observed && start.canStart)
    reasons.push(
      "native-boat-billing-required",
      "native-boat-member-cap",
      "native-boat-trial-restricted",
    );
  if (snapshots.observed && snapshots.used < snapshots.included)
    reasons.push("native-boat-snapshot-allowance-full");
  return reasons;
};

/**
 * Reopens the deployment's quarantined builds whose Boat reason a person fixes, so the next launch
 * tries each once more: those of `reasons` (what a report shows cleared), or every such reason (a
 * key rotation). Answers how many were reopened.
 */
export const reopenBoatQuarantine = (
  deploymentId: string,
  at: Date = new Date(),
  reasons?: readonly NativeReopenReason[],
) =>
  Effect.flatMap(BoatInstallRepo, (repo) =>
    repo.reopenQuarantined({ deploymentId, at, ...(reasons === undefined ? {} : { reasons }) }),
  );

/** The repositories a key's check and its report are read and stored through. */
export type BoatKeyRepos = BoatAccountRepo | BoatWalletRepo | BoatInstallRepo;

/** The account id of the install's own key in `boat_key_reports`. */
const DEFAULT_ACCOUNT = "default";

export interface BoatKeyRefreshOptions {
  readonly cipher: CredentialCipherService;
  /** The install's own key and the organization it names; absent: the install has none. */
  readonly defaultKey?: {
    readonly credential: BoatSecret;
    readonly organization: string | undefined;
    /** The install's own deployment label: its quarantined builds are reopened by its checks. */
    readonly deploymentId?: string;
  };
  /** How a key is opened into the client its check reads with. Default: Boat's real API. */
  readonly clientFor?: (
    credential: BoatSecret,
    options?: { readonly organization?: string },
  ) => BoatResult<BoatKeyCheckClient>;
  /** How old a report may get before the key is checked again. Default once a day. */
  readonly everyMs?: number;
  readonly now?: () => Date;
}

/**
 * One key's pass: `refreshed` (a new report is stored), `kept` (Boat did not answer; the last
 * report stays), `fresh` (its report is recent enough), `unavailable` (its key could not be opened
 * or its report not stored; tried again next pass).
 */
export interface BoatKeyRefreshOutcome {
  readonly account: string;
  readonly outcome: "refreshed" | "kept" | "fresh" | "unavailable";
}

/** A key opened into its credential, with the organization it names. */
export interface OpenedBoatKey {
  readonly credential: BoatSecret;
  readonly organization: string | undefined;
}

/** Opens a stored account's sealed key, with its organization; `undefined` when it does not open. */
export const openStoredBoatKey = (cipher: CredentialCipherService, accountId: string) =>
  Effect.gen(function* () {
    const sealed = yield* Effect.flatMap(BoatAccountRepo, (repo) => repo.sealedKey(accountId));
    if (sealed === undefined) return undefined;
    const opened = yield* cipher.decrypt(sealed.sealedKey).pipe(Effect.option);
    if (Option.isNone(opened)) return undefined;
    const credential = BoatSecret.parse(opened.value);
    return credential.ok
      ? ({
          credential: credential.value,
          organization: sealed.organization ?? undefined,
        } satisfies OpenedBoatKey)
      : undefined;
  });

const defaultClientFor: NonNullable<BoatKeyRefreshOptions["clientFor"]> = (credential, options) =>
  HttpBoatApi.create({
    credential,
    ...(options?.organization === undefined ? {} : { organization: options.organization }),
  });

/** A key's check could not be made or stored; its pass answers `unavailable`. */
class KeyUnavailable extends Schema.TaggedError<KeyUnavailable>()("KeyUnavailable", {
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * One pass over every key: each whose report is missing or older than `everyMs` is checked, one
 * after another. `force` checks the named accounts whatever their report's age (the worker checks
 * the install's own key when it starts). One key failing stops no other.
 */
export const refreshBoatKeyReports = (
  options: BoatKeyRefreshOptions,
  pass: { readonly force?: readonly string[] } = {},
) =>
  Effect.gen(function* () {
    const now = options.now ?? (() => new Date());
    const everyMs = options.everyMs ?? BOAT_KEY_REFRESH_MS;
    const clientFor = options.clientFor ?? defaultClientFor;
    const [reports, accounts] = yield* Effect.all(
      [
        Effect.flatMap(BoatInstallRepo, (repo) => repo.reports()),
        Effect.flatMap(BoatAccountRepo, (repo) => repo.list()),
      ],
      { concurrency: "unbounded" },
    );
    const due = (account: string) => {
      if (pass.force?.includes(account) === true) return true;
      const last = reports.get(account);
      return last === undefined || now().getTime() - last.observedAt.getTime() >= everyMs;
    };

    const refresh = <E, R>(
      account: string,
      deploymentId: string | undefined,
      key: Effect.Effect<OpenedBoatKey | undefined, E, R>,
    ) =>
      Effect.gen(function* () {
        if (!due(account)) return { account, outcome: "fresh" } as const;
        const opened = yield* key.pipe(Effect.mapError((cause) => new KeyUnavailable({ cause })));
        if (opened === undefined) return { account, outcome: "unavailable" } as const;
        const client = clientFor(
          opened.credential,
          opened.organization === undefined ? undefined : { organization: opened.organization },
        );
        if (!client.ok) return { account, outcome: "unavailable" } as const;
        const observed = yield* Effect.tryPromise({
          try: () =>
            observeBoatKey(client.value, {
              organization: opened.organization ?? null,
              previous: reports.get(account)?.report,
              now,
            }),
          catch: (cause) => new KeyUnavailable({ cause }),
        });
        if (observed.kind === "kept") return { account, outcome: "kept" } as const;
        const report = observed.report;
        yield* Effect.flatMap(BoatInstallRepo, (repo) =>
          repo.saveReport({ account, report, observedAt: new Date(report.observedAt) }),
        ).pipe(Effect.mapError((cause) => new KeyUnavailable({ cause })));
        // What the key is decides whether it is pinned (personal) or needs no pin (organization).
        if (report.keyKind.observed) {
          const kind = report.keyKind.kind;
          yield* Effect.flatMap(BoatAccountRepo, (repo) => repo.setKeyKind(account, kind)).pipe(
            Effect.mapError((cause) => new KeyUnavailable({ cause })),
          );
        }
        const cleared = boatReopenableReasons(report);
        if (deploymentId !== undefined && cleared.length > 0)
          yield* reopenBoatQuarantine(deploymentId, now(), cleared).pipe(Effect.ignore);
        return { account, outcome: "refreshed" } as const;
      }).pipe(
        Effect.catchTag("KeyUnavailable", () =>
          Effect.succeed({ account, outcome: "unavailable" } as const),
        ),
      );

    const outcomes: BoatKeyRefreshOutcome[] = [];
    const defaultKey = options.defaultKey;
    if (defaultKey !== undefined)
      outcomes.push(
        // Under the wallet the install's key names now (`boat_install`), as its every request
        // does. Read-only: a report is never read as an object's absence.
        yield* refresh(
          DEFAULT_ACCOUNT,
          defaultKey.deploymentId,
          Effect.flatMap(BoatWalletRepo, (repo) => repo.installWallet()).pipe(
            // Not applied yet (the worker's resolve pass applies it): observed under the setting.
            Effect.map(
              (wallet): OpenedBoatKey => ({
                credential: defaultKey.credential,
                organization: wallet?.organization ?? defaultKey.organization,
              }),
            ),
          ),
        ),
      );
    for (const account of accounts) {
      // An account being removed is going away: its key is not checked again.
      if (account.removalRequestedAt !== null) continue;
      outcomes.push(
        yield* refresh(
          account.id,
          account.deploymentId,
          openStoredBoatKey(options.cipher, account.id),
        ),
      );
    }
    return outcomes;
  });
