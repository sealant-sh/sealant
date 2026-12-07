import { createHash, randomUUID } from "node:crypto";

/**
 * A scope's `instances`, `workspaces` and `archive` through the SDK, against the API booted in this
 * process: the real contract, transport gate, handlers, raw exec route and repositories on
 * Postgres, with a runtime that records what it was asked instead of driving Docker (the Docker
 * side is `@sealant/workspaces`' e2e). The link route's message to the worker goes into the real
 * job queue (pg-boss, in the same database). Gated on SEALANT_TEST_DATABASE_URL.
 */
import { CredentialCipherLayer } from "@sealant/credentials";
import {
  type DB,
  type ResourceInstanceRecord,
  schema,
  SealantDB,
  user,
  ResourceInstanceRepoLayer,
  ResourceLinkRepoLayer,
  ResourceNetworkRepoLayer,
  ResourceDomainRepoLayer,
} from "@sealant/db";
import { makeSealantDBs } from "@sealant/db/testing/handles";
import { JobQueue, JobQueuePublishError } from "@sealant/jobs";
import { JobQueueBoss, layerTestWith as jobQueueLayerTestWith } from "@sealant/jobs/testing";
import { Sealant, SealantApiError, type ScopeInstanceSpec } from "@sealant/sdk";
import { newWorkspaceSchema } from "@sealant/validators";
import {
  boatResourceLinkQueue,
  PairedNodeResourceTunnelError,
  PairedNodeResourceTunnelManager,
  publishBoatResourceLinkChanged,
  type ReachAttachment,
  type ResourceExecCommand,
  type ResourceRuntime,
} from "@sealant/workspaces";
import { Context, Effect, Exit, Layer, Redacted, Schema, Scope, Tracer } from "effect";
import { HttpRouter } from "effect/http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { BoatResourceLinkPublisherService } from "../../services/control-plane-capabilities/service.js";
import {
  ResourceRuntimeHost,
  type ResourceRuntimeHostShape,
} from "../../services/resource-runtime/service.js";
import { controlPlaneRoutes, gateControlPlane } from "../control-plane.fixture.js";
import { ResourceDomainsHandlers } from "./resource-domains.http-api.js";
import { ResourceInstanceExecRoute } from "./resource-instances.exec.js";
import { ResourceInstancesHandlers } from "./resource-instances.http-api.js";

/** Every database handle this file opens, closed once its tests are done. */
const databases = makeSealantDBs();
afterAll(() => databases.close());

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;
const TESTED_GROUPS: ReadonlyArray<"resourceDomains" | "resourceInstances"> = [
  "resourceDomains",
  "resourceInstances",
];
const SERVICE_KEY = `slt_instances_${randomUUID()}`;

const postgres: ScopeInstanceSpec = {
  alias: "db",
  worktreeKey: null,
  image: `postgres:18@sha256:${"a".repeat(64)}`,
  command: null,
  env: { POSTGRES_HOST_AUTH_METHOD: "trust" },
  volumes: [{ name: "data", mountPath: "/var/lib/postgresql" }],
  limits: { cpuMillicores: 1000, memoryBytes: 512 * 1024 * 1024 },
  ready: { kind: "exec", argv: ["pg_isready"], user: "postgres" },
  idleStopAfterSeconds: 1800,
};

/** A runtime that answers as Docker would and records what it was asked. */
const recordingRuntime = () => {
  const calls = {
    up: [] as Array<{ readonly key: string; readonly attachments: ReadonlyArray<ReachAttachment> }>,
    stop: [] as Array<string>,
    archive: [] as Array<string>,
    exec: [] as Array<ResourceExecCommand>,
    attach: [] as Array<{ readonly executor: string; readonly aliases: ReadonlyArray<string> }>,
    detach: [] as Array<string>,
    purge: [] as Array<string>,
  };
  const runtime: ResourceRuntime = {
    checkPurge: async () => undefined,
    purge: async (instance) => {
      calls.purge.push(instance.id);
    },
    up: async (instance, attachments) => {
      calls.up.push({ key: instance.key, attachments });
      const startedAt = new Date();
      return {
        state: { kind: "running", since: startedAt.toISOString() },
        volumes: instance.spec.volumes,
        startedAt,
      };
    },
    stop: async (instance) => {
      calls.stop.push(instance.key);
    },
    archive: async (instance: ResourceInstanceRecord) => {
      calls.archive.push(instance.key);
      return instance.volumes.map((volume) => ({
        name: volume.name,
        dockerName: `sealres-test-${volume.name}`,
        bytes: 4096,
      }));
    },
    exec: async (_instance, command, stdin) => {
      calls.exec.push(command);
      const hash = createHash("sha256");
      let bytes = 0;
      for await (const chunk of stdin ?? []) {
        hash.update(chunk);
        bytes += chunk.length;
      }
      return {
        exitCode: 0,
        stdout: `${String(bytes)} ${hash.digest("hex")}`,
        stderr: "",
        truncated: false,
        timedOut: false,
      };
    },
    attachExecutor: async (executor, attachments) => {
      calls.attach.push({
        executor,
        aliases: attachments
          .filter((attachment) => attachment.executor === executor)
          .map((attachment) => attachment.alias),
      });
    },
    detachExecutor: async (executor) => {
      calls.detach.push(executor);
    },
    converge: async () => undefined,
    observe: async () => new Map(),
  };
  return { runtime, calls };
};

describe.skipIf(DATABASE_URL === undefined)("a scope's instances through the SDK", () => {
  let db: DB;
  const recorded = recordingRuntime();
  const apis: Array<Awaited<ReturnType<typeof gateControlPlane>>> = [];
  const clients: Array<Sealant> = [];
  let sealant: Sealant;
  let kubernetes: Sealant;
  const person = `user_instances_sdk_${randomUUID()}`;
  /** What the link route told the worker, in order; each is also sent to the real queue. */
  const told: Array<{
    readonly workspaceId: string;
    readonly runId: string;
    readonly trace?: { readonly traceparent: string } | undefined;
  }> = [];
  /** `told`, by the run each message names. */
  const toldRuns = () => told.map(({ workspaceId, runId }) => ({ workspaceId, runId }));
  let queueDown = false;
  /** The real queue every message is also sent to, released after the suite. */
  const queueScope = Effect.runSync(Scope.make());
  const queueContext = Effect.runPromise(
    Layer.buildWithScope(
      jobQueueLayerTestWith({ databaseUrl: Redacted.make(DATABASE_URL ?? "") }),
      queueScope,
    ),
  );
  const queue = queueContext.then((context) => Context.get(context, JobQueue));
  const bossOf = async () => Effect.runPromise(Context.get(await queueContext, JobQueueBoss));
  const publisher = Layer.succeed(BoatResourceLinkPublisherService, {
    publishLinkChanged: (input) =>
      queueDown
        ? Effect.fail(
            new JobQueuePublishError({
              queue: boatResourceLinkQueue.name,
              message: "the job queue is down",
              cause: new Error("the job queue is down"),
            }),
          )
        : Effect.promise(() => queue).pipe(
            Effect.flatMap((jobs) => {
              told.push(input);
              return publishBoatResourceLinkChanged(input).pipe(
                Effect.provideService(JobQueue, jobs),
              );
            }),
          ),
  });
  /** The messages waiting in the queue for one run. */
  const waiting = async (runId: string) => {
    const boss = await bossOf();
    return (await boss.findJobs<{ readonly runId: string }>(boatResourceLinkQueue.name))
      .filter((job) => job.state === "created" && job.data.runId === runId)
      .map((job) => job.data);
  };

  const boot = async (host: ResourceRuntimeHostShape) => {
    const tunnelManager = Layer.succeed(PairedNodeResourceTunnelManager, {
      prepare: () =>
        Effect.fail(
          new PairedNodeResourceTunnelError({ code: "gateway-failed", message: "unused" }),
        ),
      rotateKeys: () =>
        Effect.fail(
          new PairedNodeResourceTunnelError({ code: "gateway-failed", message: "unused" }),
        ),
      get: () =>
        Effect.fail(new PairedNodeResourceTunnelError({ code: "not-found", message: "unused" })),
      listForNode: () => Effect.succeed([]),
      close: () => Effect.succeed({ closed: false, pending: false }),
      revokeNode: () => Effect.succeed(0),
      refreshWorkspaceLinks: () => Effect.succeed(0),
      reconcile: () => Effect.void,
    });
    const provides = Layer.mergeAll(
      publisher,
      tunnelManager,
      CredentialCipherLayer.layerFromOptions({ key: Buffer.alloc(32, 17).toString("base64") }),
      ResourceDomainRepoLayer.layer,
      ResourceInstanceRepoLayer.layer,
      ResourceLinkRepoLayer.layer,
      ResourceNetworkRepoLayer.layer,
      Layer.succeed(ResourceRuntimeHost, host),
    ).pipe(Layer.provide(Layer.succeed(SealantDB, db)));
    const api = await gateControlPlane(
      Layer.mergeAll(
        controlPlaneRoutes<(typeof TESTED_GROUPS)[number], Layer.Success<typeof provides>>({
          handlers: Layer.mergeAll(ResourceDomainsHandlers, ResourceInstancesHandlers),
          provides,
          groups: TESTED_GROUPS,
        }),
        ResourceInstanceExecRoute.pipe(HttpRouter.provideRequest(provides)),
      ),
      SERVICE_KEY,
      // A tracer that exports, as the API has with telemetry on: only an exported span's trace
      // is carried to a job.
      Tracer.make({ span: (options) => new Tracer.NativeSpan(options) }),
    );
    apis.push(api);
    const client = new Sealant({ baseUrl: api.baseUrl, apiKey: SERVICE_KEY });
    clients.push(client);
    return client;
  };

  beforeAll(async () => {
    db = await databases.open(DATABASE_URL ?? "");
    await Effect.runPromise(
      db.insert(user).values({ id: person, name: "instances", email: `${person}@example.test` }),
    );
    sealant = await boot({ kind: "docker", runtime: recorded.runtime });
    kubernetes = await boot({ kind: "unsupported", runtime: "kubernetes" });
  });

  afterAll(async () => {
    for (const client of clients) await client.close();
    for (const api of apis) await api.close();
    await Effect.runPromise(Scope.close(queueScope, Exit.void));
  });

  const newScope = async () =>
    sealant.scopes.actAs(
      (await sealant.scopes.ensure({ key: `mend:test:project:${randomUUID()}` })).id,
    );

  /** A workspace whose run's Docker executor is ready under `executor`. */
  const workspaceWithExecutor = async (executor: string) => {
    const workspaceId = `ws_${randomUUID()}`;
    const runId = `run_${randomUUID()}`;
    await Effect.runPromise(
      db.insert(schema.workspaceAttempts).values({ id: runId, ownerUserId: person }),
    );
    await Effect.runPromise(
      db.insert(schema.workspaces).values({ id: workspaceId, ownerUserId: person }),
    );
    await Effect.runPromise(db.insert(schema.workspaceRunLinks).values({ workspaceId, runId }));
    await Effect.runPromise(
      db
        .insert(schema.workspaceRuntimeInstances)
        .values({ runId, adapter: "docker", status: "ready", reference: executor }),
    );
    return workspaceId;
  };

  /**
   * A workspace created with `resources: "none"`, launched on `adapter`: its latest run stores
   * the spec the SDK's create sent.
   */
  const workspaceWithoutResources = async (adapter: "boat" | "docker", executor: string) => {
    const workspaceId = `ws_${randomUUID()}`;
    const runId = `run_${randomUUID()}`;
    const stored = Schema.decodeUnknownSync(newWorkspaceSchema)({
      sources: {
        workspace: { kind: "capture", endpoint: "https://mend.example.com/session/s1" },
      },
      harness: { id: "claude-code" },
      runtime: { resources: "none" },
    });
    await Effect.runPromise(
      db.insert(schema.workspaceAttempts).values({ id: runId, ownerUserId: person }),
    );
    await Effect.runPromise(
      db.insert(schema.workspaceAttemptSnapshots).values({
        runId,
        userSpecPayload: stored,
        resolvedSpecPayload: stored,
        blueprintPayload: stored,
      }),
    );
    await Effect.runPromise(
      db
        .insert(schema.workspaces)
        .values({ id: workspaceId, ownerUserId: person, latestRunId: runId }),
    );
    await Effect.runPromise(db.insert(schema.workspaceRunLinks).values({ workspaceId, runId }));
    await Effect.runPromise(
      db
        .insert(schema.workspaceRuntimeInstances)
        .values({ runId, adapter, status: "ready", reference: executor }),
    );
    return workspaceId;
  };

  /** A workspace whose one run is on Boat, live unless a stop was requested for it. */
  const boatWorkspace = async (stopped: boolean) => {
    const workspaceId = `ws_${randomUUID()}`;
    const runId = `run_${randomUUID()}`;
    await Effect.runPromise(
      db.insert(schema.workspaceAttempts).values({ id: runId, ownerUserId: person }),
    );
    await Effect.runPromise(
      db.insert(schema.workspaces).values({ id: workspaceId, ownerUserId: person }),
    );
    await Effect.runPromise(db.insert(schema.workspaceRunLinks).values({ workspaceId, runId }));
    await Effect.runPromise(
      db.insert(schema.workspaceRuntimeInstances).values({
        runId,
        adapter: "boat",
        status: "ready",
        reference: "boat:bx_23456789",
        ...(stopped ? { stopReason: "user" } : {}),
      }),
    );
    return { workspaceId, runId };
  };

  it("tells the worker when the link of a workspace with a live Boat run is written, changed or removed, and a burst leaves one message", async () => {
    const scope = await newScope();
    const { workspaceId, runId } = await boatWorkspace(false);
    const message = { kind: "boat.resource-link.changed", workspaceId, runId };
    told.length = 0;
    // Boat has no executor for the API's runtime to attach: the answer says none, as before.
    expect(await scope.workspaces.link(workspaceId, { worktreeKey: "w1" })).toEqual({
      worktreeKey: "w1",
      aliases: null,
      attachedExecutors: 0,
    });
    expect(toldRuns()).toEqual([{ workspaceId, runId }]);
    // The link request's trace goes with the message, so the worker's handling continues it.
    expect(told[0]?.trace?.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);
    expect(await waiting(runId)).toEqual([expect.objectContaining(message)]);
    // Mend re-links a running session when its project's bindings change: every change is
    // told, and the queue keeps one message for the run until a worker takes it.
    await scope.workspaces.link(workspaceId, { worktreeKey: "w1", aliases: { mail: "worktree" } });
    await scope.workspaces.link(workspaceId, { worktreeKey: "w2" });
    expect(told).toHaveLength(3);
    expect(await waiting(runId)).toEqual([expect.objectContaining(message)]);
    // The queue being down fails no link: the worker's sweep applies it.
    queueDown = true;
    try {
      expect(await scope.workspaces.link(workspaceId, { worktreeKey: "w3" })).toEqual({
        worktreeKey: "w3",
        aliases: null,
        attachedExecutors: 0,
      });
    } finally {
      queueDown = false;
    }
    expect(told).toHaveLength(3);
    // Archiving the scope removes the link: the run's gateway is told to drop what it served.
    await scope.archive();
    expect(told).toHaveLength(4);
    expect(toldRuns().at(-1)).toEqual({ workspaceId, runId });
    expect(await waiting(runId)).toEqual([expect.objectContaining(message)]);
    const boss = await bossOf();
    for (const job of await boss.findJobs<{ readonly runId: string }>(boatResourceLinkQueue.name))
      if (job.data.runId === runId) await boss.deleteJob(boatResourceLinkQueue.name, job.id);
  });

  it("tells the worker nothing for a workspace on Docker or one whose Boat run is stopping, and answers them as before", async () => {
    const scope = await newScope();
    await scope.instances.up("db", postgres, { cause: "use" });
    told.length = 0;
    const executor = `sealant-${randomUUID()}`;
    const docker = await workspaceWithExecutor(executor);
    expect(await scope.workspaces.link(docker, { worktreeKey: "w1" })).toEqual({
      worktreeKey: "w1",
      aliases: null,
      attachedExecutors: 1,
    });
    expect(recorded.calls.attach.at(-1)).toEqual({ executor, aliases: ["db"] });
    const stopping = await boatWorkspace(true);
    expect(await scope.workspaces.link(stopping.workspaceId, { worktreeKey: "w1" })).toEqual({
      worktreeKey: "w1",
      aliases: null,
      attachedExecutors: 0,
    });
    await scope.archive();
    expect(told).toEqual([]);
    expect(await waiting(stopping.runId)).toEqual([]);
  });

  it("refuses to link a Boat workspace created without resources with a typed error, and links the same workspace on Docker", async () => {
    const scope = await newScope();
    await scope.instances.up("db", postgres, { cause: "use" });
    const attached = recorded.calls.attach.length;
    const boat = await workspaceWithoutResources("boat", "boat:bx_23456789");
    const refusal = await scope.workspaces.link(boat, { worktreeKey: "w1" }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(SealantApiError);
    expect(refusal).toMatchObject({
      code: "ResourceWorkspaceWithoutResourcesError",
      reason: "workspace-without-resources",
      message: expect.stringContaining("from its next start"),
    });
    // Nothing was linked and no executor was touched.
    expect(recorded.calls.attach).toHaveLength(attached);
    expect(
      (await Effect.runPromise(db.select().from(schema.resourceWorkspaceLinks))).filter(
        (link) => link.workspaceId === boat,
      ),
    ).toEqual([]);
    // Docker attaches resources to a running workspace: the option is not enforced there.
    const executor = `sealant-${randomUUID()}`;
    const docker = await workspaceWithoutResources("docker", executor);
    expect(await scope.workspaces.link(docker, { worktreeKey: "w1" })).toEqual({
      worktreeKey: "w1",
      aliases: null,
      attachedExecutors: 1,
    });
    expect(recorded.calls.attach.at(-1)).toEqual({ executor, aliases: ["db"] });
  });

  it("starts an instance and answers it running, once for the same spec twice", async () => {
    const scope = await newScope();
    const first = await scope.instances.up("db", postgres, { cause: "use" });
    expect(first).toMatchObject({ key: "db", alias: "db", desired: "running", stopReason: null });
    expect(first.id).toMatch(/^rin:/);
    expect(first.state.kind).toBe("running");
    expect(first.state.kind === "running" && first.state.since).toBeInstanceOf(Date);
    expect(first.volumes).toEqual([
      { name: "data", dockerName: expect.stringMatching(/^sealres-[0-9a-f]{12}-data$/) },
    ]);
    const second = await scope.instances.up("db", postgres, { cause: "use" });
    expect(second.id).toBe(first.id);
    expect(await scope.instances.get("db")).toEqual(second);
    expect((await scope.instances.list()).map((instance) => instance.key)).toEqual(["db"]);
    await expect(scope.instances.get("nothing")).rejects.toMatchObject({
      code: "ResourceInstanceNotFoundError",
    });
  });

  it("refuses a spec that asks for what an instance may never have, by name", async () => {
    const scope = await newScope();
    const smuggled = { ...postgres, privileged: true, devices: ["/dev/kvm"] };
    const refused = scope.instances.up("db", smuggled, { cause: "use" });
    await expect(refused).rejects.toMatchObject({
      code: "ResourceInstanceSpecRefusedError",
    });
    await expect(refused).rejects.toThrow(
      "Sealant never runs an instance privileged; an instance gets no device",
    );
    expect(await scope.instances.list()).toEqual([]);
  });

  it("keeps a person's stop against use, and a person's start clears it", async () => {
    const scope = await newScope();
    await scope.instances.up("db", postgres, { cause: "use" });
    const stopped = await scope.instances.stop("db", { kind: "person", by: "Maria" });
    expect(stopped).toMatchObject({
      desired: "stopped",
      stopReason: { kind: "person", by: "Maria" },
      state: { kind: "stopped", reason: { kind: "person", by: "Maria" } },
    });
    const starts = recorded.calls.up.length;
    const used = await scope.instances.up("db", postgres, { cause: "use" });
    expect(used.desired).toBe("stopped");
    expect(recorded.calls.up.length).toBe(starts);
    const started = await scope.instances.up("db", postgres, { cause: "person" });
    expect(started).toMatchObject({
      desired: "running",
      stopReason: null,
      state: { kind: "running" },
    });
  });

  it("streams stdin into an exec, and refuses one on an instance that is not running", async () => {
    const scope = await newScope();
    await scope.instances.up("db", postgres, { cause: "use" });
    const payload = Buffer.alloc(8 * 1024 * 1024, 7);
    const chunks = async function* () {
      for (let offset = 0; offset < payload.length; offset += 64 * 1024) {
        yield payload.subarray(offset, offset + 64 * 1024);
      }
    };
    const result = await scope.instances.exec("db", {
      argv: ["pg_restore", "--dbname", "app"],
      user: "postgres",
      stdin: chunks(),
    });
    expect(result).toEqual({
      exitCode: 0,
      stdout: `${String(payload.length)} ${createHash("sha256").update(payload).digest("hex")}`,
      stderr: "",
      truncated: false,
      timedOut: false,
    });
    expect(recorded.calls.exec.at(-1)).toEqual({
      argv: ["pg_restore", "--dbname", "app"],
      user: "postgres",
      timeoutMs: 600_000,
    });
    expect((await scope.instances.get("db")).lastReachedAt).toBeInstanceOf(Date);
    await scope.instances.stop("db", { kind: "person", by: "Maria" });
    await expect(scope.instances.exec("db", { argv: ["true"] })).rejects.toMatchObject({
      code: "ResourceInstanceNotRunningError",
    });
  });

  it("links a workspace and attaches its running executor to what it reaches", async () => {
    const scope = await newScope();
    await scope.instances.up("db", postgres, { cause: "use" });
    await scope.instances.up(
      "mail@w1",
      { ...postgres, alias: "mail", worktreeKey: "w1" },
      { cause: "use" },
    );
    await scope.instances.up(
      "mail@w2",
      { ...postgres, alias: "mail", worktreeKey: "w2" },
      { cause: "use" },
    );
    const executor = `sealant-${randomUUID()}`;
    const workspaceId = await workspaceWithExecutor(executor);
    expect(await scope.workspaces.link(workspaceId, { worktreeKey: "w1" })).toEqual({
      worktreeKey: "w1",
      aliases: null,
      attachedExecutors: 1,
    });
    expect(recorded.calls.attach.at(-1)).toEqual({ executor, aliases: ["db", "mail"] });
    expect(
      await scope.workspaces.link(workspaceId, {
        worktreeKey: "w1",
        aliases: { mail: "worktree" },
      }),
    ).toEqual({ worktreeKey: "w1", aliases: { mail: "worktree" }, attachedExecutors: 1 });
    expect(recorded.calls.attach.at(-1)).toEqual({ executor, aliases: ["mail"] });
    await scope.workspaces.link(workspaceId, { worktreeKey: "w1" });
    const other = await newScope();
    await expect(other.workspaces.link(workspaceId, { worktreeKey: "w1" })).rejects.toMatchObject({
      code: "ResourceWorkspaceLinkedElsewhereError",
    });
    const upAfterLink = await scope.instances.up(
      "cache",
      { ...postgres, alias: "cache" },
      { cause: "use" },
    );
    expect(upAfterLink.state.kind).toBe("running");
    expect(recorded.calls.up.at(-1)?.attachments.map((attachment) => attachment.executor)).toEqual([
      executor,
    ]);
  });

  it("archives an instance and the scope, keeping and listing every volume", async () => {
    const scope = await newScope();
    await scope.instances.up("db", postgres, { cause: "use" });
    await scope.instances.up("cache", { ...postgres, alias: "cache" }, { cause: "use" });
    const executor = `sealant-${randomUUID()}`;
    await scope.workspaces.link(await workspaceWithExecutor(executor), { worktreeKey: "w1" });
    const archived = await scope.instances.archive("cache");
    expect(archived.instance).toMatchObject({ desired: "archived", state: { kind: "archived" } });
    expect(archived.volumes).toEqual([
      { instanceKey: "cache", name: "data", dockerName: "sealres-test-data", bytes: 4096 },
    ]);
    await expect(scope.instances.up("cache", postgres, { cause: "person" })).rejects.toMatchObject({
      code: "ResourceInstanceArchivedError",
    });
    const all = await scope.archive();
    expect(all.volumes.map((volume) => volume.instanceKey)).toEqual(["db"]);
    expect(recorded.calls.detach).toContain(executor);
    expect(
      (await scope.instances.list({ archived: true })).map((instance) => instance.key),
    ).toEqual(["cache", "db"]);
    await expect(scope.instances.up("db2", postgres, { cause: "use" })).rejects.toMatchObject({
      code: "ResourceDomainNotActiveError",
    });
    expect(await scope.archive()).toEqual({ volumes: [] });
  });

  it("Kubernetes refuses legacy workspace mutations without changing desired state or calling the provider", async () => {
    const scope = await newScope();
    await scope.instances.up("db", postgres, { cause: "person" });
    const k8s = await boot({ kind: "kubernetes", runtime: recorded.runtime });
    const legacy = k8s.scopes.actAs(scope.id);
    const before = {
      stop: recorded.calls.stop.length,
      archive: recorded.calls.archive.length,
      attach: recorded.calls.attach.length,
    };
    for (const refused of [
      () => legacy.instances.up("db", postgres, { cause: "person" }),
      () => legacy.instances.stop("db", { kind: "person", by: "provider change" }),
      () => legacy.instances.archive("db"),
      () => legacy.instances.exec("db", { argv: ["true"] }),
      () => legacy.workspaces.link("missing", { worktreeKey: "tree" }),
      () => legacy.archive(),
    ])
      await expect(refused()).rejects.toMatchObject({ code: "ResourceRuntimeUnsupportedError" });
    expect((await scope.instances.get("db")).desired).toBe("running");
    expect(recorded.calls.stop).toHaveLength(before.stop);
    expect(recorded.calls.archive).toHaveLength(before.archive);
    expect(recorded.calls.attach).toHaveLength(before.attach);
  });

  it("refuses an unsupported runtime by its name", async () => {
    const scope = kubernetes.scopes.actAs(
      (await kubernetes.scopes.ensure({ key: `mend:test:project:${randomUUID()}` })).id,
    );
    const refused = scope.instances.up("db", postgres, { cause: "use" });
    await expect(refused).rejects.toMatchObject({
      code: "ResourceRuntimeUnsupportedError",
    });
    await expect(refused).rejects.toThrow(
      "Resource instances require Docker or Kubernetes; this Sealant runs kubernetes.",
    );
    await expect(scope.instances.exec("db", { argv: ["true"] })).rejects.toThrow(
      "Resource instances require Docker or Kubernetes; this Sealant runs kubernetes.",
    );
  });

  it("keeps project-owned scopes outside the irreversible purge contract", async () => {
    const scope = await newScope();
    const instance = await scope.instances.up("db", postgres, { cause: "person" });
    await scope.instances.stop("db", { kind: "person", by: "test" });
    await expect(
      scope.instances.purge("db", { expectedInstanceId: instance.id }),
    ).rejects.toMatchObject({
      code: "ResourceInstancePurgeRefusedError",
    });
    expect((await scope.instances.get("db")).id).toBe(instance.id);
  });

  it.each(["organization", "instance"] as const)(
    "purges %s scopes and commits budget release with row deletion",
    async (ownerKind) => {
      const scope = sealant.scopes.actAs(
        (
          await sealant.scopes.ensure({
            key: `coresvc:purge:${randomUUID()}`,
            ownerKind,
            budget: { cpuMillicores: 1000, memoryBytes: 512 * 1024 * 1024, storageBytes: 4096 },
          })
        ).id,
      );
      const spec: ScopeInstanceSpec = {
        ...postgres,
        idleStopAfterSeconds: null,
        reach: { kind: "caller", caller: "mend", port: 4400, callbackPort: 4401 },
        volumes: [{ name: "data", mountPath: "/app/data", storageBytes: 4096 }],
      };
      const instance = await scope.instances.up("executor", spec, {
        cause: "person",
        secretEnv: { TOKEN: "synthetic-purge-token" },
      });
      await expect(
        scope.instances.purge("executor", { expectedInstanceId: instance.id }),
      ).rejects.toMatchObject({ code: "ResourceInstancePurgeRefusedError" });
      await scope.instances.stop("executor", { kind: "person", by: "remove org" });
      const name = `coresvc_purge_${randomUUID().replaceAll("-", "")}`;
      const sql = (statement: string) => Effect.runPromise(db.$client.unsafe(statement));
      await sql(
        `create function ${name}() returns trigger language plpgsql as $$ begin raise exception 'synthetic purge delete failure'; end $$`,
      );
      try {
        await sql(
          `create trigger ${name} before delete on resource_instances for each row when (old.id = '${instance.id}') execute function ${name}()`,
        );
        try {
          await expect(
            scope.instances.purge("executor", { expectedInstanceId: instance.id }),
          ).rejects.toMatchObject({ code: "ResourceDomainInternalServerError" });
          expect((await scope.budget.get()).storageBytes.used).toBe(4096);
          const rows = await sql(
            `select secret_env_sealed, secret_revision, desired from resource_instances where id = '${instance.id}'`,
          );
          expect(rows).toEqual([
            { secret_env_sealed: null, secret_revision: null, desired: "archived" },
          ]);
          await expect(
            scope.instances.up("executor", spec, { cause: "person" }),
          ).rejects.toMatchObject({ code: "ResourceInstanceArchivedError" });
        } finally {
          await sql(`drop trigger ${name} on resource_instances`);
        }
        expect(
          await scope.instances.purge("executor", { expectedInstanceId: instance.id }),
        ).toEqual({ kind: "purged" });
        expect(
          await scope.instances.purge("executor", { expectedInstanceId: instance.id }),
        ).toEqual({ kind: "already-purged" });
        expect((await scope.budget.get()).storageBytes.used).toBe(0);
        expect((await scope.budget.get()).memoryBytes.used).toBe(0);
        expect(await sql(`select id from resource_instances where id = '${instance.id}'`)).toEqual(
          [],
        );
        expect(recorded.calls.purge.filter((id) => id === instance.id)).toHaveLength(2);
      } finally {
        await sql(`drop function ${name}()`);
      }
    },
  );
});
