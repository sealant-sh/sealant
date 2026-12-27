/**
 * `Sealant` — the public client and the import users reach for.
 *
 *   import { Sealant, opencode } from "@sealant/sdk"
 *   const sealant = new Sealant({ baseUrl: "http://localhost:8080" })
 *
 * This is the plain-Promise facade over the Effect core: an app `Layer` built once in the
 * constructor providing the wire client derived from `@sealant/api-contracts`. Everything is a plain
 * HTTP call to `baseUrl`. Operations whose endpoints have not landed yet stay TYPED against the
 * stable surface and reject with `SealantNotImplementedError` so callers can compile and wire
 * against the final shape today.
 */
import type {
  BoatAccountWire,
  ConnectedAccountSummary,
  WorkspaceCreateState as WireWorkspaceCreateState,
} from "@sealant/api-contracts";

import {
  archiveConnectedAccountOp,
  archiveSshKeyOp,
  cancelWorkspaceCreateOp,
  createAccessTokenOp,
  checkBoatAccountOp,
  checkBoatInstallKeyOp,
  getBoatInstallKeyOp,
  proveBoatAccountOp,
  createBoatAccountOp,
  createConnectedAccountOp,
  createSshKeyOp,
  createWorkspaceOp,
  ensureUserOp,
  getRunOp,
  getSetupStateOp,
  getUserOp,
  bindUserPersonOp,
  getWorkspaceCreateOp,
  getWorkspaceOp,
  inferenceRespondOp,
  inspectWorkspaceImageOp,
  listWorkspaceRuntimesOp,
  listBoatAccountsOp,
  listConnectedAccountsOp,
  listSshKeysOp,
  listWorkspacesOp,
  markConnectedAccountInvalidOp,
  removeBoatAccountOp,
  rotateBoatAccountKeyOp,
  setBoatAccountOrganizationOp,
  setConnectedAccountDefaultOp,
} from "./effect/operations.js";
import { runHarness, startHarness } from "./effect/run-harness.js";
import { makeSdkRuntime, type SdkRuntime } from "./effect/runtime.js";
import { withCallerTrace } from "./effect/trace.js";
import { SealantBudgetExceededError, SealantError } from "./errors.js";
import { captureTrace, type SdkContext } from "./facade/context.js";
import { execWorkspaceSync } from "./facade/exec-sync.js";
import { makeRun } from "./facade/run.js";
import {
  makeWorkspace,
  registerHarnessExecutors,
  toRuntimeInfo,
  toWorkspaceImage,
} from "./facade/workspace.js";
import { buildCreateWorkspaceRequest } from "./internal/blueprint.js";
import { resolveInternalConfig } from "./internal/config.js";
import { parseTtlSeconds } from "./internal/duration.js";
import {
  readFeatures,
  requireConnectedAccountDefaults,
  requireConnectedAccountEndpoints,
  requireConnectedAccountLoginClass,
  requireInferenceAllowedLogin,
  requireInferenceAntigravity,
} from "./internal/features.js";
import { imageSpecKey } from "./internal/image-key.js";
import { buildInferenceRespondRequest, mapInferenceResponse } from "./internal/inference.js";
import { requireProcessUser, requireSshUser } from "./internal/process-user.js";
import { mapSshKey, mapWorkspaceSshInfo } from "./internal/ssh.js";
import { makeScopes, type ScopesNamespace } from "./scopes.js";
import type {
  AccessTokensNamespace,
  BoatAccount,
  BoatAccountsNamespace,
  ConnectedAccount,
  ConnectedAccountsNamespace,
  CreateOptions,
  InferenceNamespace,
  ListOptions,
  Run,
  SealantFeatures,
  SshKeysNamespace,
  Workspace,
  WorkspaceCreateState,
  WorkspaceExecOptions,
  WorkspaceExecSyncResult,
  WorkspaceImageInspection,
  WorkspaceRuntimes,
  WorkspaceSshNamespace,
  SealantConfig,
  UsersNamespace,
} from "./types.js";

/** An idempotent create's state as the SDK reports it (an unknown wire state fails closed). */
const toCreateState = (wire: WireWorkspaceCreateState): WorkspaceCreateState => ({
  idempotencyKey: wire.idempotencyKey,
  state: wire.state,
  ...(wire.workspaceId === undefined ? {} : { workspaceId: wire.workspaceId }),
  ...(wire.runId === undefined ? {} : { runId: wire.runId }),
  ...(wire.launchId === undefined ? {} : { launchId: wire.launchId }),
});

const mapBoatAccount = (wire: BoatAccountWire): BoatAccount => ({
  boatAccountId: wire.boatAccountId,
  label: wire.label,
  state: wire.state,
  createdAt: wire.createdAt,
  keyRotatedAt: wire.keyRotatedAt,
  // An older control plane sends neither: no organization named, no report.
  organization: wire.organization ?? null,
  report: wire.report ?? null,
  lastProof: wire.lastProof ?? null,
  unreachable: wire.unreachable ?? null,
});

const mapConnectedAccount = (wire: ConnectedAccountSummary): ConnectedAccount => ({
  connectedAccountId: wire.connectedAccountId,
  ownerUserId: wire.ownerUserId,
  provider: wire.provider,
  name: wire.name,
  kind: wire.kind,
  status: wire.status,
  metadata: wire.metadata,
  connectedAt: wire.connectedAt,
  updatedAt: wire.updatedAt,
  lastUsedAt: wire.lastUsedAt,
  lastSyncedAt: wire.lastSyncedAt,
  credential: wire.credential,
  isDefault: wire.isDefault ?? wire.name === "default",
  ...(wire.credentialRevision === undefined ? {} : { credentialRevision: wire.credentialRevision }),
  ...(wire.login === undefined ? {} : { login: wire.login }),
});

// Wire the run-execution implementations into the Workspace facade (the injection point exists to
// break the workspace <-> run-harness import cycle; the client is the composition root).
registerHarnessExecutors({ run: runHarness, start: startHarness });

export class Sealant {
  readonly #config: SealantConfig;
  readonly #runtime: SdkRuntime;
  readonly #ctx: SdkContext;

  /**
   * Owners that are projects, not people: ensure one per project and name its members. With a
   * service key; `actAs` gives a client for one scope that cannot reach a credential or a harness.
   */
  readonly scopes: ScopesNamespace;

  constructor(config: SealantConfig) {
    if (config.baseUrl.trim().length === 0) {
      throw new SealantError("Sealant requires a non-empty `baseUrl`.", { code: "invalid_config" });
    }
    const internalConfig = resolveInternalConfig(config);
    this.#config = config;
    this.#runtime = makeSdkRuntime(internalConfig);
    this.#ctx = { runtime: this.#runtime, config: internalConfig };
    this.scopes = makeScopes(this.#runtime, internalConfig);
  }

  /** The configured control-plane base URL. */
  get baseUrl(): string {
    return this.#config.baseUrl;
  }

  /**
   * What the control plane can do that an older one cannot (see {@link SealantFeatures}), read
   * once per client and kept five minutes. Rejects when the control plane could not be asked.
   */
  features(): Promise<SealantFeatures> {
    return readFeatures(this.#ctx);
  }

  /** Workspace lifecycle: create, fetch, and list live environments. */
  readonly workspaces = {
    /**
     * `workspace.execSync()` by the workspace's id, with no read of the workspace first: one
     * command run in one request, answered with its exit code and bounded output.
     */
    execSync: async (
      workspaceId: string,
      argv: readonly string[],
      options?: WorkspaceExecOptions,
    ): Promise<WorkspaceExecSyncResult> => {
      const trace = captureTrace(this.#ctx);
      const user = options?.user;
      if (user !== undefined) {
        await withCallerTrace(trace, () => requireProcessUser(this.#ctx, user));
      }
      return execWorkspaceSync(this.#ctx, workspaceId, argv, options, trace);
    },
    create: async (options: CreateOptions): Promise<Workspace> => {
      // Every request create makes, readiness polls included, continues the caller's trace.
      const trace = captureTrace(this.#ctx);
      if (options.sshAsOwner === true) {
        await withCallerTrace(trace, () => requireSshUser(this.#ctx));
      }
      const { payload } = buildCreateWorkspaceRequest(options, this.#ctx.config);
      const created = await this.#runtime.run(createWorkspaceOp(payload), trace);
      const workspace = makeWorkspace(this.#ctx, {
        id: created.workspaceId,
        name: created.name,
        status: created.status,
        harness: options.harness,
        // A replayed create did not start this launch here: a readiness timeout on it is not an
        // abandoned launch this handle owns.
        created: created.replayed !== true,
        ...(options.readyTimeoutMs === undefined ? {} : { readyTimeoutMs: options.readyTimeoutMs }),
        ...(options.imageBuildTimeoutMs === undefined
          ? {}
          : { imageBuildTimeoutMs: options.imageBuildTimeoutMs }),
        launch: {
          replayed: created.replayed === true,
          ...(created.runId === undefined ? {} : { runId: created.runId }),
          ...(created.launchId === undefined ? {} : { launchId: created.launchId }),
          ...(created.controlScope === undefined ? {} : { controlScope: created.controlScope }),
          ...(created.runtime === undefined ? {} : { runtime: toRuntimeInfo(created.runtime) }),
        },
      });
      if (options.wait === false) {
        return workspace;
      }
      // Pump provisioning events to onEvent (best-effort) while we wait for ready. Never let an
      // event-stream hiccup fail create().
      if (options.onEvent !== undefined) {
        const onEvent = options.onEvent;
        void (async () => {
          try {
            for await (const event of withCallerTrace(trace, () => workspace.events())) {
              onEvent(event);
            }
          } catch {
            // best-effort observation only
          }
        })();
      }
      return withCallerTrace(trace, () => workspace.ready()).catch((error: unknown) => {
        if (error instanceof SealantBudgetExceededError) {
          throw new SealantError(
            `Workspace ${created.workspaceId} was created, but a readiness request reached its budget. Resume this workspace instead of creating it again.`,
            { code: "workspace_readiness_refused", cause: error },
          );
        }
        throw error;
      });
    },

    get: async (id: string): Promise<Workspace> => {
      const details = await this.#runtime.run(
        getWorkspaceOp(id, this.#ctx.config.hostLocal.ownerUserId),
      );
      return makeWorkspace(this.#ctx, {
        id: details.workspaceId,
        name: details.name,
        status: details.status,
      });
    },

    /**
     * A key to keep the per-person capability of `create(options)`'s image under, computed here
     * from the spec alone, with no call. It is the same for creates whose image-shaping parts
     * (harness, tooling, customization, lifecycle, access, target) are the same, whatever their
     * repository, credentials or homes. It keys the capability, not the image itself. Keep what a
     * launch's `launch.image` told you under it, and call `inspectImage` only for a key you have not
     * seen.
     */
    imageKey: (options: CreateOptions): string =>
      imageSpecKey(buildCreateWorkspaceRequest(options, this.#ctx.config).payload.spec),

    /**
     * The runtimes this control plane launches workspaces on, and what each supports, read before
     * any create: OS families, a custom base image, host directories, Docker inside, gVisor,
     * Kubernetes references, the source and dotfiles a workspace may start from, a screen, the ports
     * the runtime holds, how resources attach, and whether an idle workspace costs money. A create
     * that asks a runtime for an item it marks unsupported is refused with that item's `message`:
     * both answers come from one table. `default` is the runtime a create that names none runs on.
     */
    runtimes: async (): Promise<WorkspaceRuntimes> => {
      const answered = await this.#runtime.run(listWorkspaceRuntimesOp());
      return {
        default: answered.default,
        runtimes: answered.runtimes.map(({ networkPolicy, ...support }) => ({
          ...support,
          ...(networkPolicy === undefined ? {} : { networkPolicy }),
          screen: support.screen.supported
            ? { supported: true, architectures: [...support.screen.architectures] }
            : support.screen,
          reservedPorts: [...support.reservedPorts],
        })),
      };
    },

    /**
     * What `create(options)` would build, read before the create: the spec is planned exactly as
     * the build plans it, and the latest image published for that plan answers with its
     * per-person capability (Mend ADR 0016 chooses a layout with it). Nothing is created, built or
     * reserved. A spec whose dotfiles or source the control plane resolves at create may plan
     * differently; then nothing is found and the capability is `unknown`.
     */
    inspectImage: async (options: CreateOptions): Promise<WorkspaceImageInspection> => {
      const { payload } = buildCreateWorkspaceRequest(options, this.#ctx.config);
      const answered = await this.#runtime.run(
        inspectWorkspaceImageOp({
          ownerUserId: payload.ownerUserId,
          registryId: payload.registryId,
          spec: payload.spec,
          ...(payload.imageScopeId === undefined ? {} : { imageScopeId: payload.imageScopeId }),
        }),
      );
      return {
        imageKey: imageSpecKey(payload.spec),
        planHash: answered.planHash,
        ...(answered.publication === undefined ? {} : { publication: answered.publication }),
        ...(answered.publishedImage === undefined
          ? {}
          : { image: toWorkspaceImage(answered.publishedImage) }),
        personLayout: {
          ...answered.personLayout,
          missing: [...answered.personLayout.missing],
          unknown: [...answered.personLayout.unknown],
        },
      };
    },

    /**
     * The owner's workspace a `create({ idempotencyKey })` made, or `null`: what a caller that
     * lost a create's answer uses to find the executor it started.
     */
    findByIdempotencyKey: async (idempotencyKey: string): Promise<Workspace | null> => {
      const response = await this.#runtime.run(
        listWorkspacesOp({
          ownerUserId: this.#ctx.config.hostLocal.ownerUserId,
          idempotencyKey,
        }),
      );
      const item = response.items[0];
      return item === undefined
        ? null
        : makeWorkspace(this.#ctx, { id: item.workspaceId, name: item.name, status: item.status });
    },

    /**
     * What became of the create with this idempotency key: `pending` (started, not committed),
     * `found` (committed: `workspaceId`, `runId`, `launchId`), `cancelled`, or `none` (nothing has
     * reached the control plane — as of now only; use `cancelCreate` for an answer that stays
     * true).
     */
    createState: async (idempotencyKey: string): Promise<WorkspaceCreateState> =>
      toCreateState(
        await this.#runtime.run(
          getWorkspaceCreateOp(idempotencyKey, this.#ctx.config.hostLocal.ownerUserId),
        ),
      ),

    /**
     * Make sure the create with this idempotency key never launches: a pending or unknown key is
     * cancelled for good (a delayed original request with it is refused, `create-cancelled`). A
     * create that already committed answers `found` — stop that workspace instead.
     */
    cancelCreate: async (idempotencyKey: string): Promise<WorkspaceCreateState> =>
      toCreateState(
        await this.#runtime.run(
          cancelWorkspaceCreateOp(idempotencyKey, {
            ownerUserId: this.#ctx.config.hostLocal.ownerUserId,
          }),
        ),
      ),

    list: async (options?: ListOptions): Promise<readonly Workspace[]> => {
      const response = await this.#runtime.run(
        listWorkspacesOp({
          ownerUserId: this.#ctx.config.hostLocal.ownerUserId,
          ...(options?.status === undefined ? {} : { status: options.status }),
          ...(options?.limit === undefined ? {} : { limit: String(options.limit) }),
        }),
      );
      return response.items.map((item) =>
        makeWorkspace(this.#ctx, {
          id: item.workspaceId,
          name: item.name,
          status: item.status,
        }),
      );
    },
  };

  /**
   * Inference on connected accounts — server-side via the official agent SDKs, never raw model-API
   * calls. Tool calls park server-side; execute them here and `respond()` with the results.
   */
  readonly inference: InferenceNamespace = {
    respond: async (options) => {
      const trace = captureTrace(this.#ctx);
      if ("allowedLogin" in options && options.allowedLogin === "subscription") {
        await withCallerTrace(trace, () => requireInferenceAllowedLogin(this.#ctx));
      }
      const payload = buildInferenceRespondRequest(options, this.#ctx.config.hostLocal.ownerUserId);
      if (payload.credentials?.antigravity !== undefined) {
        await withCallerTrace(trace, () => requireInferenceAntigravity(this.#ctx));
      }
      const wire = await this.#runtime.run(inferenceRespondOp(payload), trace);
      return mapInferenceResponse(wire);
    },
  };

  /**
   * Scoped bearer tokens for the session surface — `session:read` / `session:input` /
   * `workspace:exec`. The returned secret is shown once; hand it to a client as its `apiKey` and
   * the session endpoints enforce exactly those scopes (a read-stream token can stream but is
   * rejected for input and exec).
   */
  /** Identity rows for products that own their own login (one client per user afterwards). */
  readonly users: UsersNamespace = {
    ensure: async (options) => {
      const wire = await this.#runtime.run(
        ensureUserOp({
          email: options.email,
          name: options.name,
          ...(options.userId === undefined ? {} : { userId: options.userId }),
        }),
      );
      return {
        userId: wire.userId,
        email: wire.email,
        name: wire.name,
        createdAt: wire.createdAt,
        created: wire.created,
      };
    },
    get: async (userId) => {
      const wire = await this.#runtime.run(getUserOp(userId));
      return { userId: wire.userId, email: wire.email, name: wire.name, createdAt: wire.createdAt };
    },
    bindPerson: async (userId, person) => {
      const wire = await this.#runtime.run(
        bindUserPersonOp(userId, { id: person.id, uid: person.uid, home: person.home }),
      );
      return { userId: wire.userId, person: wire.person, created: wire.created };
    },
  };

  /**
   * The Boat accounts the control plane keeps beside its default one: one Boat API key each, for
   * the workspaces created with `boatAccountId`. With a service key; keys go in, none come out.
   */
  readonly boatAccounts: BoatAccountsNamespace = {
    create: async (options) =>
      mapBoatAccount(
        await this.#runtime.run(
          createBoatAccountOp({
            label: options.label,
            apiKey: options.apiKey,
            ...(options.organization === undefined ? {} : { organization: options.organization }),
          }),
        ),
      ),
    list: async () => (await this.#runtime.run(listBoatAccountsOp())).items.map(mapBoatAccount),
    setOrganization: async (boatAccountId, organization) =>
      mapBoatAccount(
        await this.#runtime.run(setBoatAccountOrganizationOp(boatAccountId, { organization })),
      ),
    rotateKey: async (boatAccountId, apiKey) =>
      mapBoatAccount(await this.#runtime.run(rotateBoatAccountKeyOp(boatAccountId, { apiKey }))),
    check: async (boatAccountId) =>
      mapBoatAccount(await this.#runtime.run(checkBoatAccountOp(boatAccountId))),
    prove: async (boatAccountId) => await this.#runtime.run(proveBoatAccountOp(boatAccountId)),
    installKey: async () => await this.#runtime.run(getBoatInstallKeyOp()),
    checkInstallKey: async () => await this.#runtime.run(checkBoatInstallKeyOp()),
    remove: async (boatAccountId) =>
      mapBoatAccount(await this.#runtime.run(removeBoatAccountOp(boatAccountId))),
  };

  /** This client's owner's Claude / Codex / GitHub accounts. Secrets go in; none come out. */
  readonly connectedAccounts: ConnectedAccountsNamespace = {
    list: async () => {
      const wire = await this.#runtime.run(
        listConnectedAccountsOp(this.#ctx.config.hostLocal.ownerUserId),
      );
      return wire.items.map(mapConnectedAccount);
    },
    listWithHistory: async () => {
      const wire = await this.#runtime.run(
        listConnectedAccountsOp(this.#ctx.config.hostLocal.ownerUserId),
      );
      return {
        accounts: wire.items.map(mapConnectedAccount),
        ...(wire.hasApiKeyHistory === undefined ? {} : { hasApiKeyHistory: wire.hasApiKeyHistory }),
      };
    },
    connect: async (options) => {
      const trace = captureTrace(this.#ctx);
      if (options.accountId !== undefined || options.makeDefault !== undefined) {
        await withCallerTrace(trace, () => requireConnectedAccountDefaults(this.#ctx));
      }
      if (options.login !== undefined) {
        await withCallerTrace(trace, () => requireConnectedAccountLoginClass(this.#ctx));
      }
      if (options.endpoint !== undefined) {
        await withCallerTrace(trace, () => requireConnectedAccountEndpoints(this.#ctx));
      }
      const wire = await this.#runtime.run(
        createConnectedAccountOp({
          ownerUserId: this.#ctx.config.hostLocal.ownerUserId,
          provider: options.provider,
          secret: options.secret,
          ...(options.name === undefined ? {} : { name: options.name }),
          ...(options.accountId === undefined ? {} : { accountId: options.accountId }),
          ...(options.makeDefault === undefined ? {} : { makeDefault: options.makeDefault }),
          ...(options.login === undefined ? {} : { login: options.login }),
          ...(options.endpoint === undefined ? {} : { endpoint: options.endpoint }),
        }),
        trace,
      );
      return mapConnectedAccount(wire);
    },
    disconnect: async (connectedAccountId) => {
      const wire = await this.#runtime.run(
        archiveConnectedAccountOp(connectedAccountId, this.#ctx.config.hostLocal.ownerUserId),
      );
      return mapConnectedAccount(wire);
    },
    setDefault: async (options) => {
      const trace = captureTrace(this.#ctx);
      await withCallerTrace(trace, () => requireConnectedAccountDefaults(this.#ctx));
      const wire = await this.#runtime.run(
        setConnectedAccountDefaultOp(options.provider, {
          ownerUserId: this.#ctx.config.hostLocal.ownerUserId,
          connectedAccountId: options.accountId,
        }),
        trace,
      );
      return mapConnectedAccount(wire);
    },
    markInvalid: async (connectedAccountId, options) => {
      const trace = captureTrace(this.#ctx);
      if (options?.revision !== undefined) {
        await withCallerTrace(trace, () => requireConnectedAccountDefaults(this.#ctx));
      }
      const wire = await this.#runtime.run(
        markConnectedAccountInvalidOp(connectedAccountId, {
          ownerUserId: this.#ctx.config.hostLocal.ownerUserId,
          ...(options?.revision === undefined ? {} : { revision: options.revision }),
        }),
        trace,
      );
      return { outcome: wire.outcome ?? "marked", account: mapConnectedAccount(wire) };
    },
  };

  /**
   * Where workspace SSH connects for this deployment — how an editor (VS Code Remote-SSH) or
   * plain `ssh` reaches a workspace. Destination: `<usernamePrefix>-<workspaceId>@<host>:<port>`;
   * the gateway authorizes each connection from the offered key's owning account.
   */
  readonly workspaceSsh: WorkspaceSshNamespace = {
    info: async () => {
      const wire = await this.#runtime.run(getSetupStateOp());
      return mapWorkspaceSshInfo(wire);
    },
  };

  /**
   * The owner's SSH public keys — what the workspace SSH gateway resolves a connection to.
   * `ensure` is idempotent: re-offering the same key returns the existing row.
   */
  readonly sshKeys: SshKeysNamespace = {
    ensure: async (options) =>
      mapSshKey(
        await this.#runtime.run(
          createSshKeyOp({
            ownerUserId: this.#ctx.config.hostLocal.ownerUserId,
            publicKey: options.publicKey,
            ...(options.name === undefined ? {} : { name: options.name }),
          }),
        ),
      ),
    list: async () => {
      const wire = await this.#runtime.run(listSshKeysOp(this.#ctx.config.hostLocal.ownerUserId));
      return wire.items.map(mapSshKey);
    },
    remove: async (sshKeyId) =>
      mapSshKey(
        await this.#runtime.run(archiveSshKeyOp(sshKeyId, this.#ctx.config.hostLocal.ownerUserId)),
      ),
  };

  readonly accessTokens: AccessTokensNamespace = {
    create: async (options) => {
      const wire = await this.#runtime.run(
        createAccessTokenOp({
          ownerUserId: this.#ctx.config.hostLocal.ownerUserId,
          scopes: [...options.scopes],
          ...(options.name === undefined ? {} : { name: options.name }),
          ...(options.workspaceId === undefined ? {} : { workspaceId: options.workspaceId }),
          ...(options.ttl === undefined ? {} : { ttlSeconds: parseTtlSeconds(options.ttl) }),
        }),
      );
      return {
        tokenId: wire.tokenId,
        token: wire.token,
        scopes: [...wire.scopes],
        ...(wire.workspaceId === undefined ? {} : { workspaceId: wire.workspaceId }),
        ...(wire.expiresAt === undefined ? {} : { expiresAt: wire.expiresAt }),
      };
    },
  };

  /** Runs by id — so a record can be replayed long after its workspace is gone. */
  readonly runs = {
    get: async (runId: string): Promise<Run> => {
      const wire = await this.#runtime.run(getRunOp(runId, this.#ctx.config.hostLocal.ownerUserId));
      return makeRun(this.#ctx, { wire });
    },
  };

  /**
   * Release what the client holds: interrupt every call still running (a `ready()`, a `wait()`, a
   * stream) and close its HTTP client and event subscriptions. Calls made after it fail.
   */
  async close(): Promise<void> {
    await this.#runtime.dispose();
  }

  /** {@link close}, by the name an Effect `ManagedRuntime` uses. */
  dispose(): Promise<void> {
    return this.close();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
