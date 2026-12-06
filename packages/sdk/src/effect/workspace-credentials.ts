/**
 * People's logins in a workspace, one person per home, as Effects over `SealantApiClient`: put,
 * prune, release and list. Each call acts for `ActingOwner` (else the configured owner) and keeps
 * the caller's `RequestPriority`, so one layer serves every user. The Promise facade's
 * `workspace.credentials` runs these same effects.
 */
import type { WorkspaceCredentialHome as WireWorkspaceCredentialHome } from "@sealant/api-contracts";
import { Effect } from "effect";

import { SealantError } from "../errors.js";
import { elapsed } from "../internal/clock.js";
import { mapAccountRef } from "../internal/credentials.js";
import type {
  CredentialPlacementLogin,
  WorkspaceCredentialHome,
  WorkspaceCredentialsAccountChoice,
  WorkspaceCredentialsPutOptions,
  WorkspaceCredentialsPutResult,
} from "../types.js";
import { SealantApiClient } from "./api-client/service.js";
import type { SealantConfig } from "./config/service.js";
import { currentOwner } from "./context.js";
import type { EndpointError } from "./endpoint.js";
import { transported } from "./errors.js";
import {
  getIndexOp,
  listWorkspaceCredentialsOp,
  pruneWorkspaceCredentialsOp,
  putWorkspaceCredentialsOp,
  releaseWorkspaceCredentialsOp,
} from "./operations.js";

const toPlacementLogin = (
  login: NonNullable<WireWorkspaceCredentialHome["placements"]>[number]["login"],
): CredentialPlacementLogin =>
  login.kind === "subscription"
    ? login
    : {
        kind: "api-key",
        suffix: login.suffix,
        ...(login.keyPath === undefined ? {} : { keyPath: login.keyPath }),
        ...(login.baseUrl === undefined ? {} : { baseUrl: login.baseUrl }),
      };

/** Wire → public credential home. */
export const toCredentialHome = (home: WireWorkspaceCredentialHome): WorkspaceCredentialHome => ({
  ...(home.placements === undefined
    ? {}
    : {
        placements: home.placements.map((receipt) => ({
          ...receipt,
          login: toPlacementLogin(receipt.login),
        })),
      }),
  home: home.home,
  onBehalfOf: home.onBehalfOfUserId,
  accounts: {
    ...(home.accounts.claude === undefined ? {} : { claude: { ...home.accounts.claude } }),
    ...(home.accounts.codex === undefined ? {} : { codex: { ...home.accounts.codex } }),
    ...(home.accounts.github === undefined ? {} : { github: { ...home.accounts.github } }),
    ...(home.accounts.antigravity === undefined
      ? {}
      : { antigravity: { ...home.accounts.antigravity } }),
    ...(home.accounts.pi === undefined ? {} : { pi: { ...home.accounts.pi } }),
    ...(home.accounts.opencode === undefined ? {} : { opencode: { ...home.accounts.opencode } }),
  },
});

/** A provider's choice → its wire value: `null` removes, `false`/absent leaves it out. */
const accountChoice = (
  choice: WorkspaceCredentialsAccountChoice | undefined,
): string | null | undefined => (choice === null ? null : mapAccountRef(choice));

/** How long a control plane's answer about placements is kept: an upgrade is noticed within this. */
const PLACEMENTS_ANSWER_TTL_MS = 5 * 60_000;

/** Each client's last answer; a read that failed is not kept, so the next call asks again. */
const placementsAnswers = new WeakMap<
  SealantApiClient["Service"],
  { readonly supported: boolean; readonly expiresAt: number }
>();

/**
 * Fails, before anything is sent, unless the control plane says it keeps live credential
 * placements. A control plane that could not be asked is taken as one that does not.
 */
const requireCredentialPlacements: Effect.Effect<void, SealantError, SealantApiClient> =
  Effect.gen(function* () {
    const client = yield* SealantApiClient;
    const kept = placementsAnswers.get(client);
    const supported =
      kept !== undefined && kept.expiresAt > elapsed()
        ? kept.supported
        : yield* getIndexOp().pipe(
            Effect.map((index) => index.features?.credentialPlacements === true),
            Effect.tap((answer) =>
              Effect.sync(() => {
                placementsAnswers.set(client, {
                  supported: answer,
                  expiresAt: elapsed() + PLACEMENTS_ANSWER_TTL_MS,
                });
              }),
            ),
            Effect.orElseSucceed(() => false),
          );
    if (!supported) {
      return yield* Effect.fail(
        new SealantError(
          "This control plane cannot protect live credential placements or prune them; nothing was sent.",
          { code: "credential-placements-unsupported" },
        ),
      );
    }
  });

/**
 * Writes a person's logins into a home of the workspace and records them. With `live`, the
 * placements it names are kept whatever else changes; that needs a control plane that reports
 * `credentialPlacements`, and fails with `SealantError` code `credential-placements-unsupported`
 * before anything is sent when it does not.
 */
export const putWorkspaceCredentials: (
  workspaceId: string,
  options: WorkspaceCredentialsPutOptions,
) => Effect.Effect<
  WorkspaceCredentialsPutResult,
  EndpointError<"workspaces", "putWorkspaceCredentials"> | SealantError,
  SealantApiClient | SealantConfig
> = Effect.fn("sealant.sdk.put_workspace_credentials")(function* (
  workspaceId: string,
  options: WorkspaceCredentialsPutOptions,
) {
  if (options.live !== undefined) yield* requireCredentialPlacements;
  const choices = {
    claude: accountChoice(options.claude),
    codex: accountChoice(options.codex),
    github: accountChoice(options.github),
    antigravity: accountChoice(options.antigravity),
    pi: accountChoice(options.pi),
    opencode: accountChoice(options.opencode),
  };
  const answered = yield* putWorkspaceCredentialsOp(workspaceId, {
    ownerUserId: yield* currentOwner,
    onBehalfOfUserId: options.onBehalfOf,
    home: options.home,
    ...(options.uid === undefined ? {} : { uid: options.uid }),
    ...(options.gid === undefined ? {} : { gid: options.gid }),
    ...(choices.claude === undefined ? {} : { claude: choices.claude }),
    ...(choices.codex === undefined ? {} : { codex: choices.codex }),
    ...(choices.github === undefined ? {} : { github: choices.github }),
    ...(choices.antigravity === undefined ? {} : { antigravity: choices.antigravity }),
    ...(choices.pi === undefined ? {} : { pi: choices.pi }),
    ...(choices.opencode === undefined ? {} : { opencode: choices.opencode }),
    ...(options.partial === true ? { partial: true } : {}),
    ...(options.live === undefined ? {} : { live: options.live }),
  }).pipe(transported("Workspaces.putCredentials"));
  return {
    ...toCredentialHome(answered.home),
    skipped: (answered.skipped ?? []).map((skip) => ({
      provider: skip.provider,
      reason: skip.code,
      message: skip.message,
    })),
  };
});

/**
 * Removes the logins of `home` that `live` does not name; `undefined` when the home has no record.
 * Needs a control plane that reports `credentialPlacements` (see {@link putWorkspaceCredentials}).
 */
export const pruneWorkspaceCredentials: (
  workspaceId: string,
  home: string,
  live: readonly string[],
) => Effect.Effect<
  WorkspaceCredentialHome | undefined,
  EndpointError<"workspaces", "pruneWorkspaceCredentials"> | SealantError,
  SealantApiClient | SealantConfig
> = Effect.fn("sealant.sdk.prune_workspace_credentials")(function* (
  workspaceId: string,
  home: string,
  live: readonly string[],
) {
  yield* requireCredentialPlacements;
  const answered = yield* pruneWorkspaceCredentialsOp(workspaceId, {
    ownerUserId: yield* currentOwner,
    home,
    live,
  }).pipe(transported("Workspaces.pruneCredentials"));
  return answered.home === undefined ? undefined : toCredentialHome(answered.home);
});

/** Removes a home's logins and its record; idempotent. */
export const releaseWorkspaceCredentials: (
  workspaceId: string,
  home: string,
) => Effect.Effect<
  { readonly released: boolean },
  EndpointError<"workspaces", "releaseWorkspaceCredentials">,
  SealantApiClient | SealantConfig
> = Effect.fn("sealant.sdk.release_workspace_credentials")(function* (
  workspaceId: string,
  home: string,
) {
  const answered = yield* releaseWorkspaceCredentialsOp(workspaceId, {
    ownerUserId: yield* currentOwner,
    home,
  }).pipe(transported("Workspaces.releaseCredentials"));
  return { released: answered.released };
});

/** The homes of the workspace's running executor, with whose logins each holds. */
export const listWorkspaceCredentials: (
  workspaceId: string,
) => Effect.Effect<
  ReadonlyArray<WorkspaceCredentialHome>,
  EndpointError<"workspaces", "listWorkspaceCredentials">,
  SealantApiClient | SealantConfig
> = Effect.fn("sealant.sdk.list_workspace_credentials")(function* (workspaceId: string) {
  const answered = yield* listWorkspaceCredentialsOp(workspaceId, {
    ownerUserId: yield* currentOwner,
  }).pipe(transported("Workspaces.listCredentials"));
  return answered.homes.map(toCredentialHome);
});
