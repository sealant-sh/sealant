import {
  WorkspaceBadRequestError,
  WorkspaceConflictError,
  WorkspaceInternalServerError,
  WorkspaceNotFoundError,
  WorkspaceServiceUnavailableError,
} from "@sealant/api-contracts";
import { BoatAccountRepo, createBoatWalletOf, BoatInstallRepo } from "@sealant/db";
import { BOAT_RUNTIME_ID } from "@sealant/validators";
import {
  BOAT_LAUNCH_REPORT_FRESH_MS,
  HttpBoatApi,
  boatLaunchRefusal,
  boatLaunchSupportOf,
  loadBoatCredential,
  type BoatKeyCheckClient,
  type BoatKeyProofClient,
  type BoatResult,
  type BoatSecret,
} from "@sealant/workspaces";
import { Context, Effect, Layer } from "effect";

import { ApiEnv } from "../config/service.js";

/**
 * Whether the API can take part in Boat at all: it can open sealed Boat keys and run bearers
 * (`SEALANT_CREDENTIALS_KEY`). Whether Boat can launch is the worker's to say (`boatLaunchable`).
 * Unset, no: the API's own value comes from its settings ({@link BoatSettingsLayer}).
 */
export const BoatConfigured = Context.Reference<boolean>(
  "@sealant/api/services/boat-availability/BoatConfigured",
  {
    defaultValue: () => false,
  },
);

/** The Boat organization the install's own key bills (`SEALANT_BOAT_ORGANIZATION`), if named. */
export const BoatDefaultOrganization = Context.Reference<string | undefined>(
  "@sealant/api/services/boat-availability/BoatDefaultOrganization",
  { defaultValue: () => undefined },
);

const storeFailed = () =>
  new WorkspaceInternalServerError({ message: "Failed to read whether Boat can launch here." });

/** When this API process started (milliseconds since the epoch, by its own clock). */
const STARTED_AT = Date.now();
export const BoatApiStartedAt = Context.Reference<number>(
  "@sealant/api/services/boat-availability/BoatApiStartedAt",
  {
    defaultValue: () => STARTED_AT,
  },
);

/**
 * What the workers that reported in the last five minutes (by the database's clock) do for Boat
 * (`boat_launch_reports`), or `unknown`: none reported, and this API started too recently for a
 * worker started beside it to have reported yet (an upgrade, a restart). Unknown is not a refusal:
 * the create is accepted and waits for the worker, as it did before workers reported.
 */
const boatLaunchSupport = Effect.gen(function* () {
  const reports = yield* (yield* BoatInstallRepo)
    .launchReports(BOAT_LAUNCH_REPORT_FRESH_MS)
    .pipe(Effect.mapError(storeFailed));
  const support = boatLaunchSupportOf(reports);
  if (support.observedAt !== undefined) return support;
  return Date.now() - (yield* BoatApiStartedAt) < BOAT_LAUNCH_REPORT_FRESH_MS
    ? ("unknown" as const)
    : support;
});

/**
 * Whether this install can launch a Boat workspace, and why not: the one answer the create's
 * refusal and the runtime report both read. It is the worker's own: a worker launches Boat
 * workspaces and reports so (`boat_launch_reports`), with or without the install's own key; and
 * some account can run one, the install's own key on that worker or a stored account.
 */
export const boatLaunchRefusalNow = Effect.gen(function* () {
  if (!(yield* BoatConfigured))
    return "This install's API has no SEALANT_CREDENTIALS_KEY, so it cannot open Boat keys; the install's operator can set it.";
  const support = yield* boatLaunchSupport;
  if (support === "unknown") return undefined;
  const refusal = boatLaunchRefusal(support, { namesAccount: true, resources: "none" });
  if (refusal !== undefined || support.defaultAccount) return refusal;
  const stored = yield* (yield* BoatAccountRepo).list().pipe(Effect.mapError(storeFailed));
  return stored.some((account) => account.removalRequestedAt === null)
    ? undefined
    : "This install has no Boat key of its own and stores no Boat account, so no Boat workspace can be started. Store one (POST /v1/boat-accounts), or ask the install's operator to set SEALANT_BOAT_API_KEY.";
});

/**
 * Whether a worker that launches Boat workspaces has the resource gateway: what the runtime report
 * says of Boat's `resources`, from the same reports the create reads.
 */
export const boatResourceGateway = Effect.map(boatLaunchSupport, (support) =>
  support === "unknown" ? undefined : support.resourceGateway,
);

/** `boatLaunchable`: true when a Boat workspace can be launched here (see `boatLaunchRefusalNow`). */
export const boatLaunchable = Effect.map(boatLaunchRefusalNow, (refusal) => refusal === undefined);

/** The reads the API asks of Boat with a key: its check, and what a rotation must still see. */
export type BoatKeyClient = BoatKeyCheckClient &
  BoatKeyProofClient &
  Pick<HttpBoatApi, "get" | "getSnapshot">;

/**
 * How the API opens a Boat key into a client, naming the organization it bills when the account
 * names one: Boat's real API ({@link BoatKeyClientsLayer}), provided by the API's root; a test's
 * fake.
 */
export class BoatKeyClients extends Context.Service<
  BoatKeyClients,
  (
    credential: BoatSecret,
    options?: { readonly organization?: string },
  ) => BoatResult<BoatKeyClient>
>()("@sealant/api/services/boat-availability/BoatKeyClients") {}

/** {@link BoatKeyClients} over Boat's real API. */
export const BoatKeyClientsLayer: Layer.Layer<BoatKeyClients> = Layer.succeed(
  BoatKeyClients,
  (credential, options) =>
    HttpBoatApi.create({
      credential,
      ...(options?.organization === undefined ? {} : { organization: options.organization }),
    }),
);

/**
 * The install's own Boat key (`SEALANT_BOAT_API_KEY` or its file), for its check; never returned.
 * `undefined`: the install has none, as when nothing provides one.
 */
export const BoatDefaultKey = Context.Reference<() => BoatResult<BoatSecret> | undefined>(
  "@sealant/api/services/boat-availability/BoatDefaultKey",
  { defaultValue: () => () => undefined },
);

/** The install's Boat settings, from the API's: what {@link BoatConfigured} and its neighbours say. */
export const BoatSettingsLayer: Layer.Layer<never, never, ApiEnv> = Layer.unwrap(
  Effect.map(ApiEnv, (env) =>
    Layer.mergeAll(
      Layer.succeed(BoatConfigured, env.SEALANT_CREDENTIALS_KEY !== undefined),
      Layer.succeed(BoatDefaultOrganization, env.SEALANT_BOAT_ORGANIZATION),
      Layer.succeed(BoatDefaultKey, () =>
        env.SEALANT_BOAT_API_KEY === undefined && env.SEALANT_BOAT_API_KEY_FILE === undefined
          ? undefined
          : loadBoatCredential({
              value: env.SEALANT_BOAT_API_KEY,
              file: env.SEALANT_BOAT_API_KEY_FILE,
            }),
      ),
    ),
  ),
);

/**
 * Boat where no worker launches it, or where no account can run it, is refused at create with the
 * sentence that says who can change it, under the code of any unregistered runtime.
 */
export const requireBoatConfigured = Effect.gen(function* () {
  const refusal = yield* boatLaunchRefusalNow;
  if (refusal === undefined) return;
  return yield* new WorkspaceServiceUnavailableError({
    code: "unsupported-runtime",
    message: refusal,
  });
});

/**
 * The Boat account a workspace's spec names (`runtime.boatAccountId`) is one it may run in: the
 * workspace runs on Boat, and the account is stored on this install and not being removed. A spec
 * that names none runs in the install's own account, which a launching worker must have
 * (`boat-account-required`). A spec that reaches project resources needs a launching worker with
 * the resource gateway (`gateway-unavailable`). Each is what the worker would refuse after the
 * create; it is refused here, before anything is reserved.
 */
export const requireBoatAccount = (
  spec: {
    readonly runtime: {
      readonly boatAccountId?: string | undefined;
      readonly resources?: string | undefined;
    };
  },
  runtimeFamily: string,
) =>
  Effect.gen(function* () {
    const accountId = spec.runtime.boatAccountId;
    const support =
      runtimeFamily === BOAT_RUNTIME_ID && (yield* BoatConfigured)
        ? yield* boatLaunchSupport
        : ("unknown" as const);
    if (support !== "unknown") {
      const refusal = boatLaunchRefusal(support, {
        namesAccount: accountId !== undefined,
        resources: spec.runtime.resources,
      });
      if (refusal !== undefined)
        return yield* new WorkspaceServiceUnavailableError({
          code: !support.launches
            ? "unsupported-runtime"
            : accountId === undefined && !support.defaultAccount
              ? "boat-account-required"
              : "gateway-unavailable",
          message: refusal,
        });
    }
    // The install's own account, unresolved or absent, is refused above from the workers' report.
    if (accountId === undefined) return;
    if (runtimeFamily !== BOAT_RUNTIME_ID)
      return yield* new WorkspaceBadRequestError({
        message: `spec.runtime.boatAccountId names a Boat account, and this workspace runs on ${runtimeFamily}, not Boat. Name a Boat account only for a workspace on the Boat runtime.`,
      });
    const account = yield* (yield* BoatAccountRepo)
      .get(accountId)
      .pipe(
        Effect.mapError(
          () =>
            new WorkspaceInternalServerError({ message: "Failed to read the named Boat account." }),
        ),
      );
    if (account === undefined || account.removedAt !== null)
      return yield* new WorkspaceNotFoundError({
        message: `No Boat account ${accountId} is stored on this install (spec.runtime.boatAccountId).`,
      });
    if (account.removalRequestedAt !== null)
      return yield* new WorkspaceConflictError({
        message: `Boat account ${accountId} is being removed: no new workspace runs in it.`,
      });
    // Connected before sealant pinned accounts, and not pinned yet: nothing new starts with its key
    // until sealant has seen the wallet the key bills (the worker's next pass, or a rotation). Its
    // workspaces already running are not touched.
    if (createBoatWalletOf(account.organization, account.keyKind).kind === "unresolved")
      return yield* new WorkspaceConflictError({
        code: "boat-account-wallet-unresolved",
        message:
          "The Boat account this workspace names was connected before sealant pinned accounts to a Boat wallet, and sealant has not seen yet which wallet its key bills: no new workspace starts in it until then, usually within a minute of an upgrade. If the key lacks Boat's account.read permission, sealant cannot see it: replace the account's key with one that has account.read (rotate it). Its workspaces already running are not affected.",
      });
  });
