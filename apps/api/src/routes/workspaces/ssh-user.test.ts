/**
 * A workspace's SSH user (Mend ADR 0016: Remote-SSH runs as the launcher's Linux user): the owner's
 * own uid, taken at create from their `credentialsHome` (`sshAsOwner`), never a user a caller
 * names; after create it can only go back to root (`DELETE .../ssh-user`). The gateway's target
 * always states it (`sessionUser`, `null` for root), and a workspace with a user answers no target
 * to a gateway that does not say it runs sessions as one (it would run them as root). The gateway
 * token is the API's setting, given through a test `ConfigProvider` (`testApiEnv`).
 */
import { beforeAll, describe, expect, it } from "@effect/vitest";
import {
  WorkspaceConflictError,
  WorkspaceNotFoundError,
  WorkspaceSshKeyNoLongerRegisteredError,
  WorkspaceUnauthorizedError,
} from "@sealant/api-contracts";
import {
  SshKeyRepo,
  WorkspaceRepo,
  WorkspaceRuntimeInstanceRepo,
  type SshKeyRepoService,
  type WorkspaceRepoService,
  type WorkspaceRuntimeInstanceRepoService,
  WorkspaceRuntimeLaunchRepo,
  type WorkspaceRuntimeLaunchRepoService,
  WorkspaceRuntimeRemainsRepo,
  type WorkspaceRuntimeRemainsRepoService,
  WorkspaceCaptureDrainRepo,
} from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import { runtimeInstanceRow, sshKeyRow, workspaceRow } from "@sealant/db/testing/rows";
import { Effect, Layer, Result } from "effect";

import { testApiEnv } from "../../config/api-env.fixture.js";

let workspacesModule: typeof import("./workspaces.module.js");

beforeAll(async () => {
  workspacesModule = await import("./workspaces.module.js");
});

const OWNER = "usr_alice";

const instance = runtimeInstanceRow({
  runId: "run_1",
  adapter: "docker",
  resourceId: "container-1",
  reference: "ref-1",
  status: "ready",
  endpoint: "unix:///run/sealant/control.sock",
});

const ALICE_KEY = "SHA256:aliceKeyFingerprint";

/**
 * One workspace row, kept in `row` so a test sees what a PUT wrote, and the registered keys by
 * fingerprint (`keys`), which a test edits to remove one.
 */
const harness = (sshUser: string | null) => {
  const row = {
    current: workspaceRow({ id: "wks_1", ownerUserId: OWNER, latestRunId: "run_1", sshUser }),
  };
  const keys = new Map<string, string>([[ALICE_KEY, OWNER]]);
  const serviceLayer = Layer.mergeAll(
    Layer.succeed(WorkspaceCaptureDrainRepo, fakeService({})),
    testApiEnv({ WORKSPACE_SSH_GATEWAY_TOKEN: "gateway-test-token" }),
    Layer.succeed(
      SshKeyRepo,
      fakeService<SshKeyRepoService>({
        findActiveSshKeyByFingerprint: (fingerprint: string) => {
          const ownerUserId = keys.get(fingerprint);
          return Effect.succeed(
            ownerUserId === undefined
              ? undefined
              : sshKeyRow({ id: `key_${fingerprint}`, ownerUserId, fingerprint }),
          );
        },
      }),
    ),
    Layer.succeed(
      WorkspaceRepo,
      fakeService<WorkspaceRepoService>({
        getWorkspaceById: (id: string) =>
          Effect.succeed(id === row.current.id ? row.current : undefined),
        setWorkspaceSshUser: (input: { readonly id: string; readonly sshUser: string | null }) => {
          if (input.id !== row.current.id) return Effect.succeed(null);
          row.current = { ...row.current, sshUser: input.sshUser };
          return Effect.succeed(row.current);
        },
      }),
    ),
    Layer.mergeAll(
      Layer.succeed(
        WorkspaceRuntimeInstanceRepo,
        fakeService<
          WorkspaceRuntimeInstanceRepoService &
            WorkspaceRuntimeLaunchRepoService &
            WorkspaceRuntimeRemainsRepoService
        >({
          getRuntimeInstanceByRunId: () => Effect.succeed(instance),
        }),
      ),
      Layer.succeed(WorkspaceRuntimeLaunchRepo, fakeService<WorkspaceRuntimeLaunchRepoService>({})),
      Layer.succeed(
        WorkspaceRuntimeRemainsRepo,
        fakeService<WorkspaceRuntimeRemainsRepoService>({}),
      ),
    ),
  );
  return { row, keys, layer: serviceLayer };
};

const target = (
  serviceLayer: ReturnType<typeof harness>["layer"],
  input: {
    readonly principal: string;
    readonly sshUserGateway: boolean;
    readonly keyFingerprint?: string;
  },
) =>
  workspacesModule
    .getWorkspaceSshTarget({
      workspaceId: "wks_1",
      headers: {
        "x-sealant-gateway-token": "gateway-test-token",
        "x-sealant-principal-id": input.principal,
        ...(input.sshUserGateway ? { "x-sealant-gateway-ssh-user": "1" } : {}),
        ...(input.keyFingerprint === undefined
          ? {}
          : { "x-sealant-ssh-key-fingerprint": input.keyFingerprint }),
      },
    })
    .pipe(Effect.result, Effect.provide(serviceLayer));

describe("the gateway's target for a workspace's SSH sessions", () => {
  it.effect("names the workspace's user to a gateway that runs sessions as one", () =>
    Effect.gen(function* () {
      const { layer: serviceLayer } = harness("40001");
      const result = yield* target(serviceLayer, { principal: OWNER, sshUserGateway: true });
      expect(Result.isSuccess(result) && result.success.sessionUser).toBe("40001");
    }),
  );

  it.effect(
    "answers an older gateway nothing for a workspace with a user, never a root session",
    () =>
      Effect.gen(function* () {
        const { layer: serviceLayer } = harness("40001");
        const result = yield* target(serviceLayer, { principal: OWNER, sshUserGateway: false });
        expect(Result.isFailure(result) && result.failure).toBeInstanceOf(WorkspaceConflictError);
      }),
  );

  it.effect("says root outright for a workspace without a user, whatever the gateway", () =>
    Effect.gen(function* () {
      const { layer: serviceLayer } = harness(null);
      for (const sshUserGateway of [true, false]) {
        const result = yield* target(serviceLayer, { principal: OWNER, sshUserGateway });
        // Stated, never left out: a gateway refuses a target that does not say (an older API).
        expect(Result.isSuccess(result) && result.success.sessionUser).toBeNull();
      }
    }),
  );

  it.effect("admits only the owner: another principal is refused before any user is named", () =>
    Effect.gen(function* () {
      const { layer: serviceLayer } = harness("40001");
      const result = yield* target(serviceLayer, { principal: "usr_bob", sshUserGateway: true });
      expect(Result.isFailure(result) && result.failure).toBeInstanceOf(WorkspaceUnauthorizedError);
    }),
  );
});

describe("the gateway's target for a connection's key", () => {
  it.effect(
    "answers while the key the connection logged in with is registered, and says it checked",
    () =>
      Effect.gen(function* () {
        const { layer: serviceLayer } = harness(null);
        const result = yield* target(serviceLayer, {
          principal: OWNER,
          sshUserGateway: true,
          keyFingerprint: ALICE_KEY,
        });
        expect(Result.isSuccess(result) && result.success.sshKeyFingerprint).toBe(ALICE_KEY);
      }),
  );

  it.effect("refuses once the key is removed, so an open connection opens nothing new", () =>
    Effect.gen(function* () {
      const { keys, layer: serviceLayer } = harness(null);
      keys.delete(ALICE_KEY);
      const result = yield* target(serviceLayer, {
        principal: OWNER,
        sshUserGateway: true,
        keyFingerprint: ALICE_KEY,
      });
      expect(Result.isFailure(result) && result.failure).toBeInstanceOf(
        WorkspaceSshKeyNoLongerRegisteredError,
      );
    }),
  );

  it.effect("refuses a key now registered to someone else", () =>
    Effect.gen(function* () {
      const { keys, layer: serviceLayer } = harness(null);
      keys.set(ALICE_KEY, "usr_bob");
      const result = yield* target(serviceLayer, {
        principal: OWNER,
        sshUserGateway: true,
        keyFingerprint: ALICE_KEY,
      });
      expect(Result.isFailure(result) && result.failure).toBeInstanceOf(
        WorkspaceSshKeyNoLongerRegisteredError,
      );
    }),
  );

  it.effect("echoes no key when the gateway named none (a key from its own allowlist file)", () =>
    Effect.gen(function* () {
      const { layer: serviceLayer } = harness(null);
      const result = yield* target(serviceLayer, { principal: OWNER, sshUserGateway: true });
      expect(Result.isSuccess(result) && result.success.sshKeyFingerprint).toBeUndefined();
    }),
  );
});

describe("DELETE /v1/workspaces/:id/ssh-user", () => {
  const clear = (serviceLayer: ReturnType<typeof harness>["layer"], ownerUserId?: string) =>
    workspacesModule
      .clearWorkspaceSshUser({
        workspaceId: "wks_1",
        query: ownerUserId === undefined ? {} : { ownerUserId },
      })
      .pipe(Effect.result, Effect.provide(serviceLayer));

  it.effect(
    "sets the sessions back to root, the only change after create: no caller names a user",
    () =>
      Effect.gen(function* () {
        const { row, layer: serviceLayer } = harness("40001");
        const cleared = yield* clear(serviceLayer, OWNER);
        expect(Result.isSuccess(cleared) && cleared.success).toEqual({
          workspaceId: "wks_1",
          sshUser: null,
        });
        expect(row.current.sshUser).toBeNull();
      }),
  );

  it.effect("finds nothing for another owner or for a request that names none", () =>
    Effect.gen(function* () {
      for (const ownerUserId of ["usr_bob", undefined]) {
        const { row, layer: serviceLayer } = harness("40001");
        const result = yield* clear(serviceLayer, ownerUserId);
        expect(Result.isFailure(result) && result.failure).toBeInstanceOf(WorkspaceNotFoundError);
        expect(row.current.sshUser).toBe("40001");
      }
    }),
  );
});
