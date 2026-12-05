import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CredentialCipherService } from "@sealant/credentials";
import { type DB } from "@sealant/db";
import { makeSealantDBs } from "@sealant/db/testing/handles";
import { newWorkspaceSchema } from "@sealant/validators";
import { parseWorkerEnv } from "@sealant/validators/env";
import {
  BoatApiError,
  selectRuntimeAdapter,
  type BoatNativeCatalogOptions,
  runtimeCallError,
} from "@sealant/workspaces";
import { Effect, Schema } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { assembleBoatFor, settled, type AssembledBoatPieces } from "./boat-assembly.fixture.js";
import type { BoatResourceDockerHost } from "./boat/shared.js";

/** Every database handle this file opens, closed once its tests are done. */
const databases = makeSealantDBs();
afterAll(() => databases.close());

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

const cipher: CredentialCipherService = {
  encrypt: (plaintext) => Effect.succeed({ sealed: `sealed:${plaintext}`, keyId: "k-test" }),
  decrypt: (sealed) => Effect.succeed(sealed.slice("sealed:".length)),
};

/** Nothing here builds an image: the builder is only handed to the catalog. */
const unused = async (): Promise<never> => {
  throw new Error("the Boat builder is not used by this test");
};
/** The shared stop Boat's sweep nudges: with no Boat run on record it is never called. */
/** A shared stop that fails, as one the sweep must not call would: the sweep reports it. */
const neverStops = () =>
  Effect.fail(runtimeCallError("the shared stop", new Error("no Boat run exists to stop")));
const snapshotBuilder = async (): Promise<BoatNativeCatalogOptions["builder"]> => ({
  plan: unused,
  build: unused,
  findPublished: unused,
  remove: unused,
  cleanup: unused,
  journals: unused,
  reconcileBuild: unused,
});

/** A Docker resource host that is never asked for anything by these tests. */
const dockerHost: BoatResourceDockerHost = {
  subnets: { allocate: unused, release: unused },
  runtime: { attachExecutor: unused, detachExecutor: unused },
};

const provider = {
  SEALANT_BOAT_API_KEY: "test-key-for-local-only",
  SEALANT_BOAT_DEPLOYMENT_ID: "boat-assembly-test",
  SEALANT_CREDENTIALS_KEY: Buffer.alloc(32, 7).toString("base64"),
};
const gateway = {
  SEALANT_BOAT_GATEWAY_HOST_ID: "11111111-2222-4333-8444-555555555555",
  SEALANT_BOAT_GATEWAY_RELAY_HOST: "127.0.0.1",
  SEALANT_BOAT_GATEWAY_IMAGE: `sha256:${"a".repeat(64)}`,
};

/** A Boat workspace as a create stores it: `resources` is `runtime.resources` of its spec. */
const boatWorkspace = (resources?: "none") =>
  Schema.decodeUnknownSync(newWorkspaceSchema)({
    sources: {
      workspace: { kind: "capture", endpoint: "https://mend.example.com/session/s1" },
    },
    harness: { id: "claude-code" },
    target: {
      os: { family: "ubuntu", mode: "require" },
      runtime: { family: "boat", mode: "require" },
    },
    ...(resources === undefined ? {} : { runtime: { resources } }),
  });

/** A client factory Boat never answers: every call is refused. */
const refused = () =>
  ({
    ok: false,
    error: new BoatApiError({ operation: "credential", status: 401, code: "unauthorized" }),
  }) as const;

describe.skipIf(DATABASE_URL === undefined)("the worker's Boat assembly (Postgres)", () => {
  let db: DB;
  let state: string;
  const closes: (() => Promise<void>)[] = [];

  beforeAll(async () => {
    db = await databases.open(DATABASE_URL ?? "");
    state = await mkdtemp(join(tmpdir(), "boat-assembly-"));
  });
  afterAll(async () => {
    for (const close of closes) await close();
    await rm(state, { recursive: true, force: true });
  });

  const assemble = async (
    settings: Record<string, string>,
    docker: BoatResourceDockerHost | undefined,
  ): Promise<AssembledBoatPieces | undefined> => {
    // The same parse the worker's start runs: a refused environment never reaches the assembly.
    const env = parseWorkerEnv(settings);
    // No Boat answers here: every client is refused, so nothing reaches Boat's real API (the
    // worker checks the install's own key at start to find its wallet).
    const { boat, close } = await assembleBoatFor(db, cipher, {
      env,
      docker,
      snapshotBuilder,
      clientFor: refused,
      keyClientFor: refused,
    });
    closes.push(close);
    return boat;
  };
  const builder = () => ({
    SEALANT_BOAT_BUILDER_OWNER: "11111111-2222-4333-8444-555555555555",
    SEALANT_BOAT_STATE_DIRECTORY: state,
  });

  it("does nothing for Boat without a Boat key", async () => {
    expect(await assemble({}, undefined)).toBeUndefined();
  });

  it("registers Boat from its provider and builder settings alone: no gateway, no Docker host", async () => {
    const boat = await assemble(
      // No Docker runtime at all, and another default runtime: neither is Boat's to require.
      { ...provider, ...builder(), DOCKER_RUNTIME_ENABLED: "false" },
      undefined,
    );
    const registration = boat?.launching.registration;
    if (boat === undefined || registration === undefined) throw new Error("Boat not registered");
    expect(registration.kind).toBe("boat-native");
    expect(registration.adapter.id).toBe("boat");
    // It serves a workspace created never to be linked to resources.
    expect(registration.adapter.supports({ blueprint: boatWorkspace("none") })).toEqual({
      supported: true,
    });
    expect(
      selectRuntimeAdapter({
        blueprint: boatWorkspace("none"),
        adapters: [registration.adapter],
        defaultAdapterId: "docker",
      }).adapterId,
    ).toBe("boat");
    // Any other Boat workspace is refused before its build, with the typed reason.
    expect(registration.adapter.supports({ blueprint: boatWorkspace() })).toMatchObject({
      supported: false,
      reason: "gateway-unavailable",
    });
    expect(() =>
      selectRuntimeAdapter({
        blueprint: boatWorkspace(),
        adapters: [registration.adapter],
        defaultAdapterId: "docker",
      }),
    ).toThrow(expect.objectContaining({ code: "gateway-unavailable" }));
    // No gateway means no resource reach to account for, and its sweeps run with nothing to do.
    expect(boat.runs.reach).toBeUndefined();
    // The sweeps visit the default account first.
    const [only] = await settled(boat.runs.sweptStacks());
    if (only === undefined) throw new Error("the default account is not swept");
    expect(only.accountId).toBeNull();
    expect(await settled(only.reconcileConvergence?.({ limit: 20, stop: neverStops }))).toEqual({
      entries: [],
    });
    expect(await settled(only.reconcileResources?.({ limit: 20 }))).toEqual({ entries: [] });
    // The shared stop, exit and recovery paths hold the one adapter the launches use.
    expect(boat.launching.lifecycle).toBe(registration.adapter);
    // A tick with its page of live runs, and a link job, find nothing to configure here.
    expect(await settled(only.reconcileResources?.({ limit: 20, live: { limit: 20 } }))).toEqual({
      entries: [],
      live: { entries: [] },
    });
    expect(await settled(boat.runs.applyLink?.("run_unknown"))).toBe("pending");
    expect(boat.launching.control).toBeDefined();
    // The adapter's stop and inspect find a VM by its id in this assembly: one it holds no
    // allocation for is refused before Boat is asked anything, and nothing is said of it.
    // The adapter's failure carries Boat's refusal as its cause.
    await expect(
      settled(registration.adapter.stop({ resourceId: "bx_23456789" })),
    ).rejects.toMatchObject({ cause: { code: "target-mismatch", removalRefused: true } });
    expect(await settled(registration.adapter.inspect({ resourceId: "bx_23456789" }))).toEqual({
      state: "running",
    });
    // The worker's drains and its exec jobs each have their own way to a Boat daemon.
    for (const open of [
      boat.launching.control?.connectMaterial,
      boat.launching.control?.drainMaterial,
    ]) {
      if (open === undefined) throw new Error("Boat control is not assembled");
      expect(
        await Effect.runPromise(Effect.flip(open("run_unknown", "bx_23456789"))),
      ).toMatchObject({ reason: "refused" });
    }
  });

  it("registers Boat with its resource gateway as before: every Boat workspace is served", async () => {
    const boat = await assemble({ ...provider, ...builder(), ...gateway }, dockerHost);
    const registration = boat?.launching.registration;
    if (boat === undefined || registration === undefined) throw new Error("Boat not registered");
    expect(registration.adapter.supports({ blueprint: boatWorkspace() })).toEqual({
      supported: true,
    });
    expect(registration.adapter.supports({ blueprint: boatWorkspace("none") })).toEqual({
      supported: true,
    });
    expect(await settled(boat.runs.reach?.())).toEqual([]);
    const [only] = await settled(boat.runs.sweptStacks());
    expect(await settled(only?.reconcileResources?.({ limit: 20 }))).toEqual({ entries: [] });
    expect(await settled(only?.reconcileResources?.({ limit: 20, live: { limit: 20 } }))).toEqual({
      entries: [],
      live: { entries: [] },
    });
    // A link job for a run this deployment never had changes nothing.
    expect(await settled(boat.runs.applyLink?.("run_unknown"))).toBe("pending");
  });

  it("refuses the gateway settings without the Docker resource host they run on", async () => {
    await expect(assemble({ ...provider, ...builder(), ...gateway }, undefined)).rejects.toThrow(
      "Boat resource reconciliation configuration is incomplete.",
    );
  });

  it("launches nothing without the builder: allocations alone, or its gateway's sweeps", async () => {
    const keyOnly = await assemble(provider, undefined);
    expect(keyOnly?.launching).toMatchObject({
      registration: undefined,
      control: undefined,
      lifecycle: undefined,
    });
    const [keyOnlyStack] = (await settled(keyOnly?.runs.sweptStacks())) ?? [];
    expect(keyOnlyStack?.reconcileConvergence).toBeUndefined();
    expect(await settled(keyOnlyStack?.reconcileAllocations({ limit: 20 }))).toEqual({
      entries: [],
    });
    // No resource owner here: this worker takes no link jobs.
    expect(keyOnly?.runs.applyLink).toBeUndefined();
    const sweeps = await assemble({ ...provider, ...gateway }, dockerHost);
    expect(sweeps?.launching.registration).toBeUndefined();
    const [sweepsStack] = (await settled(sweeps?.runs.sweptStacks())) ?? [];
    expect(
      await settled(sweepsStack?.reconcileConvergence?.({ limit: 20, stop: neverStops })),
    ).toEqual({
      entries: [],
    });
    // It launches nothing and still ends Boat sessions: only it can release their tunnels, so
    // the shared stop, exit and recovery paths are given its adapter.
    expect(sweeps?.launching.lifecycle?.id).toBe("boat");
    expect(sweeps?.launching.lifecycle?.supports({ blueprint: boatWorkspace() })).toEqual({
      supported: true,
    });
  });
});
