/**
 * Resource instances, workspace links and network subnets against real Postgres. Gated on
 * SEALANT_TEST_DATABASE_URL (a disposable, migrated database).
 */
import { randomUUID } from "node:crypto";

import { describe, expect, layer } from "@effect/vitest";
import {
  ResourceInstanceKey,
  ResourceReachAliases,
  ResourceWorktreeKey,
  resourceInstanceSpecSchema,
  type ResourceInstanceSpec,
} from "@sealant/api-contracts";
import {
  parseSubnetPool,
  ResourceDomainRepo,
  ResourceInstanceRepo,
  type ResourceInstanceRepoService,
  schema,
  SealantDB,
  user,
  ResourceInstanceRepoLayer,
  ResourceLinkRepoLayer,
  ResourceNetworkRepoLayer,
  ResourceLinkRepo,
  type ResourceLinkRepoService,
  ResourceNetworkRepo,
  type ResourceNetworkRepoService,
  ResourceDomainRepoLayer,
  SealantDBLayer,
} from "@sealant/db";
import { newWorkspaceSchema } from "@sealant/validators";
import { Effect, Layer, Redacted, Schema } from "effect";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

const spec = (overrides: Partial<Record<keyof ResourceInstanceSpec, unknown>> = {}) =>
  Schema.decodeUnknownSync(resourceInstanceSpecSchema)({
    alias: "db",
    worktreeKey: null,
    image: `postgres:18@sha256:${"a".repeat(64)}`,
    command: null,
    env: { POSTGRES_HOST_AUTH_METHOD: "trust" },
    volumes: [{ name: "data", mountPath: "/var/lib/postgresql" }],
    limits: { cpuMillicores: 1000, memoryBytes: 512 * 1024 * 1024 },
    ready: { kind: "tcp", port: 5432 },
    idleStopAfterSeconds: 1800,
    ...overrides,
  });

/** The spec a create stores: `resources` is its `runtime.resources`, `family` its runtime. */
const storedSpec = (options: { resources?: "none"; family?: "boat" | "docker" } = {}) =>
  Schema.decodeUnknownSync(newWorkspaceSchema)({
    sources: {
      workspace: { kind: "capture", endpoint: "https://mend.example.com/session/s1" },
    },
    harness: { id: "claude-code" },
    ...(options.resources === undefined ? {} : { runtime: { resources: options.resources } }),
    ...(options.family === undefined
      ? {}
      : { target: { runtime: { family: options.family, mode: "require" } } }),
  });

const key = (value: string) => ResourceInstanceKey.make(value);
const worktree = (value: string) => ResourceWorktreeKey.make(value);
type Instances = ResourceInstanceRepoService & ResourceLinkRepoService & ResourceNetworkRepoService;

const run = <A, E>(
  use: (repo: Instances, domains: typeof ResourceDomainRepo.Service) => Effect.Effect<A, E>,
) =>
  Effect.flatMap(
    Effect.all([ResourceInstanceRepo, ResourceLinkRepo, ResourceNetworkRepo, ResourceDomainRepo]),
    ([instances, links, network, domains]) => use({ ...instances, ...links, ...network }, domains),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        ResourceInstanceRepoLayer.layer,
        ResourceLinkRepoLayer.layer,
        ResourceNetworkRepoLayer.layer,
        ResourceDomainRepoLayer.layer,
      ),
    ),
  );

describe.skipIf(DATABASE_URL === undefined)("resource instances (Postgres)", () => {
  const person = `user_instances_${randomUUID()}`;
  const Fixture = Layer.effectDiscard(
    Effect.gen(function* () {
      const db = yield* SealantDB;
      yield* db
        .insert(user)
        .values({ id: person, name: "instances", email: `${person}@example.test` });
    }),
  ).pipe(Layer.provideMerge(SealantDBLayer.layerFromUrl(Redacted.make(DATABASE_URL ?? ""))));

  layer(Fixture, { excludeTestServices: true })((it) => {
    /** The three resource instance repositories as one handle, for tests that drive every step. */

    const newDomain = () =>
      run((_, domains) =>
        Effect.map(domains.ensure(`test:${randomUUID()}`), (ensured) => ensured.domain.id),
      );

    /** A workspace with one run whose Docker executor is `executor`, in `status`. */
    const workspaceWithExecutor = (executor: string, status: "pending" | "ready" | "stopped") =>
      Effect.gen(function* () {
        const db = yield* SealantDB;
        const workspaceId = `ws_${randomUUID()}`;
        const runId = `run_${randomUUID()}`;
        yield* db.insert(schema.workspaceAttempts).values({ id: runId, ownerUserId: person });
        yield* db.insert(schema.workspaces).values({ id: workspaceId, ownerUserId: person });
        yield* db.insert(schema.workspaceRunLinks).values({ workspaceId, runId });
        yield* db.insert(schema.workspaceRuntimeInstances).values({
          runId,
          adapter: "docker",
          status,
          reference: executor,
          ...(status === "stopped" ? { finishedAt: new Date() } : {}),
        });
        return { workspaceId, runId };
      });

    /**
     * A workspace as a create leaves it: its latest run, that run's stored spec and, once it has
     * one, its executor's runtime row (`adapter` null: not launched yet).
     */
    const createdWorkspace = (
      adapter: "boat" | "docker" | "k8s" | null,
      stored: ReturnType<typeof storedSpec>,
    ) =>
      Effect.gen(function* () {
        const db = yield* SealantDB;
        const workspaceId = `ws_${randomUUID()}`;
        const launch = () =>
          Effect.gen(function* () {
            const runId = `run_${randomUUID()}`;
            yield* db.insert(schema.workspaceAttempts).values({ id: runId, ownerUserId: person });
            yield* db.insert(schema.workspaceAttemptSnapshots).values({
              runId,
              userSpecPayload: stored,
              resolvedSpecPayload: stored,
              blueprintPayload: stored,
            });
            return runId;
          });
        const runId = yield* launch();
        yield* db
          .insert(schema.workspaces)
          .values({ id: workspaceId, ownerUserId: person, latestRunId: runId });
        yield* db.insert(schema.workspaceRunLinks).values({ workspaceId, runId });
        if (adapter !== null)
          yield* db.insert(schema.workspaceRuntimeInstances).values({
            runId,
            adapter,
            status: "ready",
            reference: adapter === "boat" ? "boat:bx_23456789" : `sealant-${randomUUID()}`,
          });
        return { workspaceId, runId };
      });
    const linkTo = (domain: string, workspaceId: string) =>
      run((repo) =>
        repo.link({
          workspaceId,
          resourceDomainId: domain,
          worktreeKey: worktree("w1"),
          aliases: null,
        }),
      );

    it.effect(
      "refuses to link a Boat workspace created without resources, and writes nothing",
      () =>
        Effect.gen(function* () {
          const domain = yield* newDomain();
          const without = storedSpec({ resources: "none" });
          const boat = yield* createdWorkspace("boat", without);
          expect(yield* linkTo(domain, boat.workspaceId)).toEqual({
            kind: "workspace-without-resources",
          });
          // Not yet launched, and it requires Boat: refused the same, before any executor exists.
          const queued = yield* createdWorkspace(
            null,
            storedSpec({ resources: "none", family: "boat" }),
          );
          expect(yield* linkTo(domain, queued.workspaceId)).toEqual({
            kind: "workspace-without-resources",
          });
          expect(yield* run((repo) => repo.links(domain))).toEqual([]);
          expect(yield* run((repo) => repo.linkOfRun(boat.runId))).toBeUndefined();
          // The domain's own refusals still come first: nothing about the workspace is read.
          yield* run((repo) => repo.setDomainState(domain, "fenced"));
          expect(yield* linkTo(domain, boat.workspaceId)).toEqual({
            kind: "domain-not-active",
            state: "fenced",
          });
        }),
    );

    it.effect(
      "links a workspace created without resources on the runtimes that attach to a running workspace, and any Boat workspace created without the option",
      () =>
        Effect.gen(function* () {
          const domain = yield* newDomain();
          const without = storedSpec({ resources: "none" });
          // Docker and Kubernetes attach resources to a running executor: the option is not enforced.
          for (const adapter of ["docker", "k8s"] as const) {
            const { workspaceId } = yield* createdWorkspace(adapter, without);
            expect((yield* linkTo(domain, workspaceId)).kind, adapter).toBe("linked");
          }
          // A Boat workspace that may be linked (no option) is linked as before.
          const linkable = yield* createdWorkspace("boat", storedSpec());
          expect((yield* linkTo(domain, linkable.workspaceId)).kind).toBe("linked");
          expect((yield* run((repo) => repo.linkOfRun(linkable.runId)))?.workspaceId).toBe(
            linkable.workspaceId,
          );
          // Not launched and naming no runtime: nothing says it is Boat's, so it links as before.
          const unknown = yield* createdWorkspace(null, without);
          expect((yield* linkTo(domain, unknown.workspaceId)).kind).toBe("linked");
          expect(yield* run((repo) => repo.links(domain))).toHaveLength(4);
        }),
    );

    it.effect(
      "answers one instance to the same spec twice, and updates its digest when the spec changes",
      () =>
        Effect.gen(function* () {
          const domain = yield* newDomain();
          const [first, second, changed] = yield* run((repo) =>
            Effect.all([
              repo.up({ resourceDomainId: domain, key: key("db"), spec: spec(), cause: "use" }),
              repo.up({ resourceDomainId: domain, key: key("db"), spec: spec(), cause: "use" }),
              repo.up({
                resourceDomainId: domain,
                key: key("db"),
                spec: spec({ env: {} }),
                cause: "use",
              }),
            ]),
          );
          expect(first.kind).toBe("upserted");
          if (
            first.kind !== "upserted" ||
            second.kind !== "upserted" ||
            changed.kind !== "upserted"
          ) {
            throw new Error("every up should write");
          }
          expect(second.instance.id).toBe(first.instance.id);
          expect(second.instance.specDigest).toBe(first.instance.specDigest);
          expect(changed.instance.id).toBe(first.instance.id);
          expect(changed.instance.specDigest).not.toBe(first.instance.specDigest);
          expect(changed.instance.desired).toBe("running");
          expect(yield* run((repo) => repo.list(domain, { archived: false }))).toHaveLength(1);
        }),
    );

    it.effect("keeps a person's stop against use, and a person's start clears it", () =>
      Effect.gen(function* () {
        const domain = yield* newDomain();
        const outcome = yield* run((repo) =>
          repo.up({ resourceDomainId: domain, key: key("db"), spec: spec(), cause: "use" }),
        );
        if (outcome.kind !== "upserted") throw new Error("up should write");
        const id = outcome.instance.id;
        yield* run((repo) =>
          repo.setDesired(id, { kind: "stop", reason: { kind: "person", by: "Maria" } }),
        );
        const used = yield* run((repo) =>
          repo.up({ resourceDomainId: domain, key: key("db"), spec: spec(), cause: "use" }),
        );
        expect(used.kind === "upserted" && used.instance.desired).toBe("stopped");
        expect(used.kind === "upserted" && used.instance.stopReason).toEqual({
          kind: "person",
          by: "Maria",
        });
        const started = yield* run((repo) =>
          repo.up({ resourceDomainId: domain, key: key("db"), spec: spec(), cause: "person" }),
        );
        expect(started.kind === "upserted" && started.instance.desired).toBe("running");
        expect(started.kind === "upserted" && started.instance.stopReason).toBeNull();
      }),
    );

    it.effect("starts an idle-stopped instance on use", () =>
      Effect.gen(function* () {
        const domain = yield* newDomain();
        const outcome = yield* run((repo) =>
          repo.up({ resourceDomainId: domain, key: key("db"), spec: spec(), cause: "use" }),
        );
        if (outcome.kind !== "upserted") throw new Error("up should write");
        yield* run((repo) =>
          repo.setDesired(outcome.instance.id, { kind: "stop", reason: { kind: "idle" } }),
        );
        const used = yield* run((repo) =>
          repo.up({ resourceDomainId: domain, key: key("db"), spec: spec(), cause: "use" }),
        );
        expect(used.kind === "upserted" && used.instance.desired).toBe("running");
      }),
    );

    it.effect("leaves an archived instance archived, and frees its alias", () =>
      Effect.gen(function* () {
        const domain = yield* newDomain();
        const outcome = yield* run((repo) =>
          repo.up({ resourceDomainId: domain, key: key("db"), spec: spec(), cause: "use" }),
        );
        if (outcome.kind !== "upserted") throw new Error("up should write");
        yield* run((repo) => repo.setDesired(outcome.instance.id, { kind: "archive" }));
        const again = yield* run((repo) =>
          repo.up({ resourceDomainId: domain, key: key("db"), spec: spec(), cause: "person" }),
        );
        expect(again.kind).toBe("archived");
        const restarted = yield* run((repo) =>
          repo.setDesired(outcome.instance.id, { kind: "run" }),
        );
        expect(restarted?.desired).toBe("archived");
        const other = yield* run((repo) =>
          repo.up({ resourceDomainId: domain, key: key("db-2"), spec: spec(), cause: "use" }),
        );
        expect(other.kind).toBe("upserted");
        expect(yield* run((repo) => repo.list(domain, { archived: true }))).toHaveLength(1);
      }),
    );

    it.effect("refuses a second live instance with the same alias for the same worktree key", () =>
      Effect.gen(function* () {
        const domain = yield* newDomain();
        const outcomes = yield* run((repo) =>
          Effect.all([
            repo.up({ resourceDomainId: domain, key: key("db"), spec: spec(), cause: "use" }),
            repo.up({ resourceDomainId: domain, key: key("db-copy"), spec: spec(), cause: "use" }),
            repo.up({
              resourceDomainId: domain,
              key: key("db@w1"),
              spec: spec({ worktreeKey: "w1" }),
              cause: "use",
            }),
          ]),
        );
        expect(outcomes.map((outcome) => outcome.kind)).toEqual([
          "upserted",
          "alias-taken",
          "upserted",
        ]);
      }),
    );

    it.effect("refuses up on a domain that is not active", () =>
      Effect.gen(function* () {
        const domain = yield* newDomain();
        yield* run((repo) => repo.setDomainState(domain, "fenced"));
        const outcome = yield* run((repo) =>
          repo.up({ resourceDomainId: domain, key: key("db"), spec: spec(), cause: "use" }),
        );
        expect(outcome).toEqual({ kind: "domain-not-active", state: "fenced" });
      }),
    );

    it.effect(
      "links a workspace once, moves its worktree key and map, and refuses a second domain",
      () =>
        Effect.gen(function* () {
          const domain = yield* newDomain();
          const otherDomain = yield* newDomain();
          const { workspaceId } = yield* workspaceWithExecutor(`sealant-${randomUUID()}`, "ready");
          const aliases = Schema.decodeUnknownSync(ResourceReachAliases)({ mail: "worktree" });
          const [first, again, moved, mapped, cleared, other, missing] = yield* run((repo) =>
            Effect.all([
              repo.link({
                workspaceId,
                resourceDomainId: domain,
                worktreeKey: worktree("w1"),
                aliases: null,
              }),
              repo.link({
                workspaceId,
                resourceDomainId: domain,
                worktreeKey: worktree("w1"),
                aliases: null,
              }),
              repo.link({
                workspaceId,
                resourceDomainId: domain,
                worktreeKey: worktree("w2"),
                aliases: null,
              }),
              repo.link({
                workspaceId,
                resourceDomainId: domain,
                worktreeKey: worktree("w2"),
                aliases,
              }),
              repo.link({
                workspaceId,
                resourceDomainId: domain,
                worktreeKey: worktree("w2"),
                aliases: null,
              }),
              repo.link({
                workspaceId,
                resourceDomainId: otherDomain,
                worktreeKey: worktree("w1"),
                aliases: null,
              }),
              repo.link({
                workspaceId: `ws_${randomUUID()}`,
                resourceDomainId: domain,
                worktreeKey: worktree("w1"),
                aliases: null,
              }),
            ]),
          );
          expect(first).toEqual({
            kind: "linked",
            link: { workspaceId, resourceDomainId: domain, worktreeKey: "w1", aliases: null },
          });
          expect(again).toEqual(first);
          expect(moved.kind === "linked" && moved.link.worktreeKey).toBe("w2");
          expect(mapped.kind === "linked" && mapped.link.aliases).toEqual({ mail: "worktree" });
          expect(cleared.kind === "linked" && cleared.link.aliases).toBeNull();
          expect(other).toEqual({ kind: "other-domain", resourceDomainId: domain });
          expect(missing).toEqual({ kind: "no-such-workspace" });
          expect(yield* run((repo) => repo.links(domain))).toHaveLength(1);
        }),
    );

    it.effect("names the live Docker executors of linked workspaces, and the link of a run", () =>
      Effect.gen(function* () {
        const domain = yield* newDomain();
        const ready = `sealant-${randomUUID()}`;
        const launching = `sealant-${randomUUID()}`;
        const ended = `sealant-${randomUUID()}`;
        const linked = yield* Effect.all(
          [
            workspaceWithExecutor(ready, "ready"),
            workspaceWithExecutor(launching, "pending"),
            workspaceWithExecutor(ended, "stopped"),
          ],
          { concurrency: "unbounded" },
        );
        const unlinked = yield* workspaceWithExecutor(`sealant-${randomUUID()}`, "ready");
        yield* run((repo) =>
          Effect.all(
            linked.map(({ workspaceId }, index) =>
              repo.link({
                workspaceId,
                resourceDomainId: domain,
                worktreeKey: worktree(`w${String(index)}`),
                aliases: null,
              }),
            ),
          ),
        );
        const executors = yield* run((repo) => repo.linkedExecutors(domain));
        expect(executors.map((executor) => executor.executor).toSorted()).toEqual(
          [ready, launching].toSorted(),
        );
        const everyDomain = yield* run((repo) => repo.linkedExecutors());
        expect(everyDomain.map((executor) => executor.executor)).toEqual(
          expect.arrayContaining([ready, launching]),
        );
        expect(yield* run((repo) => repo.linkOfRun(linked[0]?.runId ?? ""))).toEqual({
          workspaceId: linked[0]?.workspaceId,
          resourceDomainId: domain,
          worktreeKey: "w0",
          aliases: null,
        });
        expect(yield* run((repo) => repo.linkOfRun(unlinked.runId))).toBeUndefined();
        yield* run((repo) => repo.unlink(linked[0]?.workspaceId ?? ""));
        expect(
          (yield* run((repo) => repo.linkedExecutors(domain))).map((executor) => executor.executor),
        ).toEqual([launching]);
      }),
    );

    it.effect(
      "gives concurrent allocations distinct subnets, answers a network its own, and frees on release",
      () =>
        Effect.gen(function* () {
          const octet = 100 + Math.floor(Math.random() * 100);
          const pool = parseSubnetPool(
            `10.${String(octet)}.${String(Math.floor(Math.random() * 250))}.0/24`,
            27,
          );
          const names = Array.from({ length: 8 }, () => `test-${randomUUID()}-reach`);
          const allocations = yield* run((repo) =>
            Effect.all(
              names.map((name) => repo.allocateNetwork({ name, kind: "reach", owner: name, pool })),
              { concurrency: "unbounded" },
            ),
          );
          const subnets = allocations.map((allocation) =>
            allocation.kind === "allocated" ? allocation.subnet : "exhausted",
          );
          expect(new Set(subnets).size).toBe(8);
          expect(subnets).not.toContain("exhausted");
          const [firstName] = names;
          if (firstName === undefined) throw new Error("names should not be empty");
          const again = yield* run((repo) =>
            repo.allocateNetwork({ name: firstName, kind: "reach", owner: firstName, pool }),
          );
          expect(again).toEqual(allocations[0]);
          const extra = `test-${randomUUID()}-reach`;
          expect(
            yield* run((repo) =>
              repo.allocateNetwork({ name: extra, kind: "reach", owner: extra, pool }),
            ),
          ).toEqual({ kind: "pool-exhausted" });
          yield* run((repo) => repo.releaseNetwork(firstName));
          expect(
            yield* run((repo) =>
              repo.allocateNetwork({ name: extra, kind: "reach", owner: extra, pool }),
            ),
          ).toEqual(allocations[0]);
          yield* run((repo) =>
            Effect.all([...names, extra].map((name) => repo.releaseNetwork(name))),
          );
        }),
    );

    it.effect("records what was observed, and the volumes a start mounted", () =>
      Effect.gen(function* () {
        const domain = yield* newDomain();
        const outcome = yield* run((repo) =>
          repo.up({ resourceDomainId: domain, key: key("db"), spec: spec(), cause: "use" }),
        );
        if (outcome.kind !== "upserted") throw new Error("up should write");
        const startedAt = new Date();
        yield* run((repo) =>
          repo.recordObserved(
            outcome.instance.id,
            { kind: "running", since: startedAt.toISOString() },
            {
              startedAt,
              volumes: [
                { name: "data", mountPath: "/var/lib/postgresql" },
                { name: "img-1a2b3c4d", mountPath: "/var/run/extra" },
              ],
            },
          ),
        );
        yield* run((repo) => repo.touchReached([outcome.instance.id], startedAt));
        const read = yield* run((repo) => repo.get(domain, key("db")));
        expect(read?.observed).toEqual({ kind: "running", since: startedAt.toISOString() });
        expect(read?.startedAt?.toISOString()).toBe(startedAt.toISOString());
        expect(read?.lastReachedAt?.toISOString()).toBe(startedAt.toISOString());
        expect(read?.volumes).toHaveLength(2);
      }),
    );
  });
});
