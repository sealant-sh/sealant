import { createPrivateKey, createPublicKey, randomUUID } from "node:crypto";

import { describe, expect, it } from "@effect/vitest";
import {
  CredentialCipher,
  CredentialCipherError,
  CredentialCipherLayer,
} from "@sealant/credentials";
import {
  BoatTunnelRepo,
  SealantDB,
  user,
  workspaceAttempts,
  BoatRunRepoLayer,
  BoatRunCreateRepoLayer,
  BoatRunLaunchRepoLayer,
  BoatRunDeletionRepoLayer,
  BoatRunLaunchRepo,
  BoatTunnelRepoLayer,
  SealantDBLayer,
} from "@sealant/db";
import { corruptBoatRun, seedBoatRun } from "@sealant/db/testing/boat-runs";
import {
  corruptBoatTunnel,
  deleteBoatRunWithTunnel,
  occupyBoatTunnelPorts,
} from "@sealant/db/testing/boat-tunnels";
import { workspaceJobTestDatabase } from "@sealant/db/testing/workspace-publications";
import {
  BOAT_TUNNEL_LEGACY_PORTS,
  BOAT_TUNNEL_PORTS,
  boatTunnelReservationSchema,
  boatWireGuardKeySchema,
  type BoatTunnelBinding,
  type BoatTunnelReservation,
} from "@sealant/validators";
import { Effect, Exit, Fiber, Layer, Redacted, Schema } from "effect";

import * as BoatTunnelCredentialsOwnerLayer from "./tunnel-credentials/layer.js";
import {
  BoatTunnelCredentialsOwner,
  type BoatTunnelCredentials,
} from "./tunnel-credentials/service.js";

const databaseUrl = process.env.SEALANT_TEST_DATABASE_URL;
const publicFor = (key: string) =>
  createPublicKey(
    createPrivateKey({
      key: Buffer.concat([
        Buffer.from("302e020100300506032b656e04220420", "hex"),
        Buffer.from(key, "base64"),
      ]),
      format: "der",
      type: "pkcs8",
    }),
  )
    .export({ format: "der", type: "spki" })
    .subarray(-32)
    .toString("base64");
const rawKeys = (credentials: BoatTunnelCredentials) => ({
  gateway: Redacted.value(credentials.gateway.privateKey),
  guest: Redacted.value(credentials.guest.privateKey),
});
/** A run whose bind exchange finished: its bearer is sealed and nothing is staged. */
const CONTROL = {
  exchangeId: randomUUID(),
  exchangePublicKey: "p".repeat(100),
  sealedExchange: null,
  sealedControl: "test-control",
};
const requireRecord = (record: BoatTunnelReservation | undefined) => {
  if (record === undefined) throw new Error("missing test reservation");
  return record;
};
interface TestContext {
  owner: BoatTunnelCredentialsOwner["Service"];
  repo: BoatTunnelRepo["Service"];
  launches: BoatRunLaunchRepo["Service"];
  cipher: CredentialCipher["Service"];
  db: SealantDB["Service"];
  seed: (host?: string, deployment?: string) => Effect.Effect<BoatTunnelBinding, unknown>;
  /** Hold these ports of a host with reservations written straight to the tables. */
  occupy: (host: string, ports: readonly number[]) => Effect.Effect<void, unknown>;
  reopen: (binding: BoatTunnelBinding) => Effect.Effect<BoatTunnelCredentials, unknown>;
}
const test = <E>(run: (context: TestContext) => Effect.Effect<void, E>) =>
  Effect.gen(function* () {
    if (databaseUrl === undefined) return yield* Effect.die("SEALANT_TEST_DATABASE_URL required");
    const url = yield* workspaceJobTestDatabase(databaseUrl);
    const Infra = Layer.mergeAll(
      SealantDBLayer.layerFromUrl(Redacted.make(url)),
      CredentialCipherLayer.layerFromOptions({ key: Buffer.alloc(32, 17).toString("base64") }),
    );
    const Test = BoatTunnelCredentialsOwnerLayer.layerNoDeps.pipe(
      Layer.provideMerge(BoatTunnelRepoLayer.layer),
      Layer.provideMerge(
        Layer.mergeAll(
          BoatRunRepoLayer.layer,
          BoatRunCreateRepoLayer.layer,
          BoatRunLaunchRepoLayer.layer,
          BoatRunDeletionRepoLayer.layer,
        ),
      ),
      Layer.provideMerge(Infra),
    );
    yield* Effect.gen(function* () {
      const owner = yield* BoatTunnelCredentialsOwner;
      const repo = yield* BoatTunnelRepo;
      const launches = yield* BoatRunLaunchRepo;
      const cipher = yield* CredentialCipher;
      const db = yield* SealantDB;
      const userId = `usr_${randomUUID()}`;
      yield* db
        .insert(user)
        .values({ id: userId, name: "tunnel custody", email: `${userId}@example.invalid` });
      const seed = (host: string = randomUUID(), deployment = "test") =>
        Effect.gen(function* () {
          const runId = randomUUID();
          yield* db.insert(workspaceAttempts).values({ id: runId, ownerUserId: userId });
          // Every seeded run owns a different sandbox within its deployment.
          const alphabet = "23456789abcdefghjkmnpqrstuvwxyz";
          const sandboxId = `bx_${randomUUID()
            .replaceAll("-", "")
            .slice(0, 8)
            .split("")
            .map((c) => alphabet[parseInt(c, 16)])
            .join("")}`;
          const target = yield* seedBoatRun(db, { runId, deploymentId: deployment, sandboxId });
          // Its bearer is sealed: the launch state a tunnel is first reserved in.
          yield* corruptBoatRun(db, runId, CONTROL);
          return { target, gatewayHostId: host };
        });
      const reopen = (binding: BoatTunnelBinding) =>
        Effect.gen(function* () {
          return yield* (yield* BoatTunnelCredentialsOwner).prepare(binding);
        }).pipe(
          Effect.provide(
            BoatTunnelCredentialsOwnerLayer.layer.pipe(Layer.provide(Infra)),
            // Local on purpose: the test's context carries the memo map its services were
            // built with, and a reopen is a freshly built production service.
            { local: true },
          ),
        );
      const occupy = (host: string, ports: readonly number[]) =>
        occupyBoatTunnelPorts(db, { gatewayHostId: host, ownerUserId: userId, ports });
      yield* run({ owner, repo, launches, cipher, db, seed, occupy, reopen });
    }).pipe(Effect.provide(Test));
  });

/** Whether a reservation on this host port parses. */
const reservation = (listenPort: number) =>
  Schema.is(boatTunnelReservationSchema)({
    binding: {
      target: {
        deploymentId: "test",
        workspaceId: "workspace",
        runId: "run",
        runtimeInstanceId: "run",
        launchAttemptId: "attempt",
        sourceId: "publication",
        sandboxId: "bx_23456789",
        diskLineage: "disk",
        bootId: randomUUID(),
        manifestDigest: "b".repeat(64),
      },
      gatewayHostId: randomUUID(),
    },
    reservationId: randomUUID(),
    listenPort,
    material: null,
  });

describe("tunnel port boundary", () => {
  it("accepts a reservation on a port of either range, and on no other", () => {
    for (const port of [40000, 40015, BOAT_TUNNEL_PORTS.first, BOAT_TUNNEL_PORTS.last])
      expect(reservation(port), String(port)).toBe(true);
    for (const port of [39999, 40016, 51820, 60999, BOAT_TUNNEL_PORTS.last + 1, 61000.5])
      expect(reservation(port), String(port)).toBe(false);
    expect(BOAT_TUNNEL_PORTS).toEqual({ first: 61000, last: 61511 });
    expect(BOAT_TUNNEL_LEGACY_PORTS).toEqual({ first: 40000, last: 40015 });
  });
});

describe("WireGuard key boundary", () => {
  it("rejects zero, malformed length and noncanonical padding without accepting a secret as diagnostics", () => {
    for (const value of [
      "A".repeat(43) + "=",
      "A".repeat(42) + "B=",
      "A".repeat(42) + "==",
      "not-a-key",
      "A".repeat(44),
    ])
      expect(Schema.is(boatWireGuardKeySchema)(value)).toBe(false);
    expect(Schema.is(boatWireGuardKeySchema)(Buffer.alloc(32, 1).toString("base64"))).toBe(true);
  });
});

describe.runIf(databaseUrl !== undefined)("durable Boat tunnel custody", () => {
  it.live(
    "freezes setup on legacy reservations and rejects every changed network field without releasing custody",
    () =>
      test(({ seed, owner, repo, launches, db }) =>
        Effect.gen(function* () {
          const binding = yield* seed();
          yield* owner.prepare(binding);
          const before = requireRecord(yield* repo.get(binding.target.runId));
          expect(before.network).toBeUndefined();
          const network = { epoch: 1, operationId: randomUUID(), subnet: "10.98.0.32/27" };
          expect(yield* Effect.flip(repo.configure(before, network))).toMatchObject({
            message: expect.stringContaining("execution-unavailable"),
          });
          yield* launches.stage(binding.target.runId, {
            epoch: network.epoch,
            operationId: network.operationId,
            digest: "a".repeat(64),
            docker: false,
            sealedLaunch: "test-envelope",
          });
          const saved = yield* repo.configure(before, network);
          expect(yield* repo.configure(before, network)).toEqual(saved);
          expect(yield* owner.prepare(binding)).toMatchObject({
            reservationId: before.reservationId,
            listenPort: before.listenPort,
          });
          for (const changed of [
            { epoch: 2 },
            { operationId: randomUUID() },
            { subnet: "10.98.0.64/27" },
          ])
            expect(
              yield* Effect.flip(repo.configure(saved, { ...network, ...changed })),
            ).toMatchObject({ message: expect.stringContaining("binding-conflict") });
          expect(yield* repo.get(binding.target.runId)).toEqual(saved);
          // A reservation frozen before the upgrade may record the address its VM dialled. It still
          // parses, the same intent still matches it, and the record is kept as it was written.
          const dialled = { ...saved, network: { ...network, endpoint: "10.0.0.41" } };
          yield* corruptBoatTunnel(db, binding.target.runId, dialled);
          expect(yield* repo.configure(dialled, network)).toEqual(dialled);
          expect(yield* repo.get(binding.target.runId)).toEqual(dialled);
          for (const changed of [{ epoch: 2 }, { subnet: "10.98.0.64/27" }])
            expect(
              yield* Effect.flip(repo.configure(dialled, { ...network, ...changed })),
            ).toMatchObject({ message: expect.stringContaining("binding-conflict") });
        }),
      ),
  );
  it.live("serializes active host mutations and fences later dispatch on close", () =>
    test(({ seed, owner, repo, launches }) =>
      Effect.gen(function* () {
        const binding = yield* seed();
        yield* owner.prepare(binding);
        const admission = {
          epoch: 1,
          operationId: randomUUID(),
          digest: "a".repeat(64),
          docker: false,
          sealedLaunch: "sealed",
        };
        yield* launches.stage(binding.target.runId, admission);
        const network = {
          epoch: admission.epoch,
          operationId: admission.operationId,
          subnet: "10.98.0.32/27",
        };
        const initial = yield* repo.configure(
          requireRecord(yield* repo.get(binding.target.runId)),
          network,
        );
        const first = randomUUID(),
          second = randomUUID(),
          close = randomUUID();
        expect(yield* repo.beginUpdate(initial, first)).toBe("issued");
        expect(yield* repo.beginUpdate(initial, first)).toBe("observe-only");
        expect(yield* Effect.flip(repo.freeze(initial, close))).toMatchObject({
          message: expect.stringContaining("stale-transition"),
        });
        const entered = Promise.withResolvers<void>(),
          release = Promise.withResolvers<void>();
        const active = yield* Effect.forkChild(
          repo.withHostLock(
            binding,
            Effect.promise(async () => {
              entered.resolve();
              await release.promise;
            }),
          ),
        );
        yield* Effect.promise(() => entered.promise);
        let current = requireRecord(yield* repo.get(binding.target.runId));
        yield* Effect.gen(function* () {
          expect(yield* Effect.flip(repo.freeze(current, close))).toMatchObject({
            message: expect.stringContaining("operation-held"),
          });
          expect(yield* repo.beginUpdate(current, second)).toBe("issued");
          yield* repo.endUpdate(binding, second);
          current = requireRecord(yield* repo.get(binding.target.runId));
          expect(current.updates).toEqual([first]);
          expect(yield* Effect.flip(repo.freeze(current, close))).toMatchObject({
            message: expect.stringContaining("operation-held"),
          });
          expect(
            yield* Effect.flip(repo.endUpdate({ ...binding, gatewayHostId: randomUUID() }, first)),
          ).toMatchObject({ message: expect.stringContaining("binding-conflict") });
          yield* repo.endUpdate(binding, first);
          yield* repo.endUpdate(binding, first);
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              release.resolve();
              yield* Fiber.join(active);
            }).pipe(Effect.orDie),
          ),
        );
        current = requireRecord(yield* repo.get(binding.target.runId));
        const frozen = yield* repo.freeze(current, close);
        expect(yield* repo.freeze(current, close)).toEqual(frozen);
        expect(yield* Effect.flip(repo.beginUpdate(current, randomUUID()))).toMatchObject({
          message: expect.stringContaining("stale-transition"),
        });
        expect(yield* Effect.flip(repo.beginUpdate(frozen, randomUUID()))).toMatchObject({
          message: expect.stringContaining("operation-held"),
        });
        expect(yield* Effect.flip(repo.configure(frozen, network))).toMatchObject({
          message: expect.stringContaining("operation-held"),
        });
        expect(yield* Effect.flip(repo.freeze(frozen, randomUUID()))).toMatchObject({
          message: expect.stringContaining("binding-conflict"),
        });
        expect(requireRecord(yield* repo.get(binding.target.runId)).listenPort).toBe(
          initial.listenPort,
        );
      }),
    ),
  );
  it.live("reopens exact keys and port through a freshly built production service", () =>
    test(({ owner, repo, seed, reopen }) =>
      Effect.gen(function* () {
        const binding = yield* seed();
        const first = yield* owner.prepare(binding);
        const restored = yield* reopen(binding);
        expect(restored).toEqual(first);
        expect(rawKeys(restored)).toEqual(rawKeys(first));
        expect(publicFor(Redacted.value(first.gateway.privateKey))).toBe(first.gateway.publicKey);
        expect(publicFor(Redacted.value(first.guest.privateKey))).toBe(first.guest.publicKey);
        expect(first.gateway.publicKey).not.toBe(first.guest.publicKey);
        const persisted = requireRecord(yield* repo.get(binding.target.runId));
        for (const key of Object.values(rawKeys(first))) {
          expect(JSON.stringify(persisted)).not.toContain(key);
          expect(JSON.stringify(first)).not.toContain(key);
          // oxlint-disable-next-line typescript/no-base-to-string -- checks what String makes of a Redacted, which defines its own toString at runtime though its type does not say so.
          expect(String(first.gateway.privateKey)).not.toContain(key);
        }
      }),
    ),
  );
  it.live("converges concurrent first preparations on one durable port and key pair", () =>
    test(({ seed, reopen, repo }) =>
      Effect.gen(function* () {
        const binding = yield* seed();
        const results = yield* Effect.all(
          Array.from({ length: 8 }, () => reopen(binding)),
          { concurrency: "unbounded" },
        );
        expect(new Set(results.map((value) => value.reservationId)).size).toBe(1);
        expect(new Set(results.map((value) => value.listenPort)).size).toBe(1);
        expect(new Set(results.map((value) => JSON.stringify(rawKeys(value)))).size).toBe(1);
        expect(requireRecord(yield* repo.get(binding.target.runId)).material).not.toBeNull();
      }),
    ),
  );
  it.live(
    "arbitrates ports concurrently across deployments, above the first allocator's sixteen, and isolates other hosts",
    () =>
      test(({ seed, owner }) =>
        Effect.gen(function* () {
          const host = randomUUID();
          // More sessions at once than the first allocator's range could hold on one host.
          const bindings = yield* Effect.all(
            Array.from({ length: 24 }, (_, n) => seed(host, `deployment-${n}`)),
            { concurrency: "unbounded" },
          );
          const credentials = yield* Effect.all(
            bindings.map((binding) => owner.prepare(binding)),
            { concurrency: "unbounded" },
          );
          expect(credentials.map((value) => value.listenPort).toSorted((a, b) => a - b)).toEqual(
            Array.from({ length: 24 }, (_, n) => BOAT_TUNNEL_PORTS.first + n),
          );
          expect(BOAT_TUNNEL_PORTS.first).toBeGreaterThan(BOAT_TUNNEL_LEGACY_PORTS.last);
          expect(BOAT_TUNNEL_PORTS.last - BOAT_TUNNEL_PORTS.first + 1).toBeGreaterThanOrEqual(300);
          // Above Linux's default ephemeral range, where a port may be an outbound socket's source.
          expect(BOAT_TUNNEL_PORTS.first).toBeGreaterThan(60999);
          expect((yield* owner.prepare(yield* seed())).listenPort).toBe(BOAT_TUNNEL_PORTS.first);
          expect((yield* owner.prepare(bindings[0] ?? (yield* seed()))).reservationId).toBe(
            credentials[0]?.reservationId,
          );
        }),
      ),
  );
  it.live(
    "hands out every port of the range, the last one included, and refuses visibly once it is full",
    () =>
      test(({ seed, owner, repo, occupy }) =>
        Effect.gen(function* () {
          const host = randomUUID();
          const range = Array.from(
            { length: BOAT_TUNNEL_PORTS.last - BOAT_TUNNEL_PORTS.first + 1 },
            (_, n) => BOAT_TUNNEL_PORTS.first + n,
          );
          // Every port but two is held, one of the free ones in the middle and one at the very end.
          const middle = BOAT_TUNNEL_PORTS.first + 137;
          yield* occupy(
            host,
            range.filter((port) => port !== middle && port !== BOAT_TUNNEL_PORTS.last),
          );
          expect((yield* owner.prepare(yield* seed(host))).listenPort).toBe(middle);
          expect((yield* owner.prepare(yield* seed(host))).listenPort).toBe(BOAT_TUNNEL_PORTS.last);
          const exhausted = yield* seed(host);
          expect(yield* Effect.flip(owner.prepare(exhausted))).toMatchObject({
            message: expect.stringContaining("ports-exhausted"),
          });
          expect(yield* repo.get(exhausted.target.runId)).toBeUndefined();
          // Another host's range is its own.
          expect((yield* owner.prepare(yield* seed())).listenPort).toBe(BOAT_TUNNEL_PORTS.first);
        }),
      ),
  );
  it.live(
    "keeps a port the first allocator reserved valid until its run ends, and never hands one out again",
    () =>
      test(({ seed, owner, occupy }) =>
        Effect.gen(function* () {
          const host = randomUUID();
          const legacy = Array.from(
            { length: BOAT_TUNNEL_LEGACY_PORTS.last - BOAT_TUNNEL_LEGACY_PORTS.first + 1 },
            (_, n) => BOAT_TUNNEL_LEGACY_PORTS.first + n,
          );
          // Rows as the release before this one wrote them still satisfy the database's check.
          yield* occupy(host, legacy);
          // The old range being full is no exhaustion: the next session gets a port of the new one.
          expect((yield* owner.prepare(yield* seed(host))).listenPort).toBe(
            BOAT_TUNNEL_PORTS.first,
          );
          // And the old range being free is no room: with the new one full, nothing is handed out.
          const other = randomUUID();
          yield* occupy(
            other,
            Array.from(
              { length: BOAT_TUNNEL_PORTS.last - BOAT_TUNNEL_PORTS.first + 1 },
              (_, n) => BOAT_TUNNEL_PORTS.first + n,
            ),
          );
          expect(yield* Effect.flip(owner.prepare(yield* seed(other)))).toMatchObject({
            message: expect.stringContaining("ports-exhausted"),
          });
          // A port outside both ranges is refused by the database itself.
          for (const port of [
            BOAT_TUNNEL_LEGACY_PORTS.last + 1,
            BOAT_TUNNEL_PORTS.first - 1,
            BOAT_TUNNEL_PORTS.last + 1,
          ])
            expect(
              Exit.isFailure(yield* Effect.exit(occupy(randomUUID(), [port]))),
              String(port),
            ).toBe(true);
        }),
      ),
  );
  it.live(
    "refuses a changed host, boot, publication, launch identity or disk without rebinding",
    () =>
      test(({ seed, owner, repo }) =>
        Effect.gen(function* () {
          const binding = yield* seed();
          const first = yield* owner.prepare(binding);
          for (const changed of [
            { ...binding, gatewayHostId: randomUUID() },
            ...[
              { bootId: randomUUID() },
              { sourceId: "other" },
              { launchAttemptId: "other" },
              { diskLineage: "other" },
            ].map((target) => ({ ...binding, target: { ...binding.target, ...target } })),
          ])
            expect(yield* Effect.flip(owner.prepare(changed))).toMatchObject({
              message: expect.stringContaining("binding-conflict"),
            });
          expect(requireRecord(yield* repo.get(binding.target.runId)).reservationId).toBe(
            first.reservationId,
          );
        }),
      ),
  );
  it.live(
    "refuses absent, exchange and held executions while retaining previously installed custody",
    () =>
      test(({ seed, owner, repo, db }) =>
        Effect.gen(function* () {
          const binding = yield* seed();
          expect(
            yield* Effect.flip(
              owner.prepare({
                ...binding,
                target: { ...binding.target, runId: "absent", runtimeInstanceId: "absent" },
              }),
            ),
          ).toMatchObject({ message: expect.stringContaining("execution-unavailable") });
          // Its bind exchange still in flight: no bearer is sealed, so no tunnel is reserved.
          yield* corruptBoatRun(db, binding.target.runId, {
            sealedExchange: "test",
            sealedControl: null,
          });
          expect(yield* Effect.flip(owner.prepare(binding))).toMatchObject({
            message: expect.stringContaining("execution-unavailable"),
          });
          expect(yield* repo.get(binding.target.runId)).toBeUndefined();
          yield* corruptBoatRun(db, binding.target.runId, CONTROL);
          yield* owner.prepare(binding);
          const before = yield* repo.get(binding.target.runId);
          // Fenced after its launch was pushed: held.
          yield* corruptBoatRun(db, binding.target.runId, {
            admissionOperationId: randomUUID(),
            admissionEpoch: 1,
            admissionDigest: "d".repeat(64),
            docker: false,
            launchIssuedAt: new Date(Date.now() - 1_000),
            fencedAt: new Date(Date.now() - 1_000),
          });
          expect(yield* Effect.flip(owner.prepare(binding))).toMatchObject({
            message: expect.stringContaining("execution-unavailable"),
          });
          expect(yield* repo.get(binding.target.runId)).toEqual(before);
        }),
      ),
  );
  it.live("retains a port after failed key sealing and resumes on that original reservation", () =>
    test(({ seed, owner, repo, cipher }) =>
      Effect.gen(function* () {
        const binding = yield* seed();
        const failCipher = Layer.succeed(CredentialCipher, {
          encrypt: () =>
            Effect.fail(
              new CredentialCipherError({
                operation: "encrypt",
                message: "sensitive-fixture-diagnostic",
              }),
            ),
          decrypt: cipher.decrypt,
        });
        const Failed = BoatTunnelCredentialsOwnerLayer.layerNoDeps.pipe(
          Layer.provide(Layer.mergeAll(Layer.succeed(BoatTunnelRepo, repo), failCipher)),
        );
        expect(
          yield* Effect.flip(
            Effect.gen(function* () {
              return yield* (yield* BoatTunnelCredentialsOwner).prepare(binding);
            }).pipe(
              // Local on purpose: the test's context carries the memo map its owner was built with,
              // which would hand back that owner instead of one over the failing cipher.
              Effect.provide(Failed, { local: true }),
            ),
          ),
        ).toMatchObject({ message: expect.stringContaining("keys-unavailable") });
        const pending = requireRecord(yield* repo.get(binding.target.runId));
        expect(pending.material).toBeNull();
        const resumed = yield* owner.prepare(binding);
        expect(resumed.reservationId).toBe(pending.reservationId);
        expect(resumed.listenPort).toBe(pending.listenPort);
      }),
    ),
  );
  it.live(
    "adopts a committed install after a lost reply and refuses changing already installed material",
    () =>
      test(({ seed, owner, repo, cipher }) =>
        Effect.gen(function* () {
          const binding = yield* seed();
          const pending = yield* repo.reserve(binding, randomUUID());
          const value = yield* owner.prepare(binding);
          const saved = requireRecord(yield* repo.get(binding.target.runId));
          if (saved.material === null) throw new Error("missing test material");
          expect(
            yield* repo.install(pending, {
              ...saved.material,
              sealedKeys: (yield* cipher.encrypt("loser")).sealed,
            }),
          ).toEqual(saved);
          expect(yield* Effect.flip(repo.install(saved, saved.material))).toMatchObject({
            message: expect.stringContaining("stale-transition"),
          });
          expect(
            yield* Effect.flip(
              repo.install({ ...pending, reservationId: randomUUID() }, saved.material),
            ),
          ).toMatchObject({ message: expect.stringContaining("stale-transition") });
          expect(rawKeys(yield* owner.prepare(binding))).toEqual(rawKeys(value));
        }),
      ),
  );
  it.live("refuses a reservation identifier collision without claiming another port", () =>
    test(({ seed, repo }) =>
      Effect.gen(function* () {
        const one = yield* seed();
        const first = yield* repo.reserve(one, randomUUID());
        const two = yield* seed(one.gatewayHostId);
        expect(yield* Effect.flip(repo.reserve(two, first.reservationId))).toMatchObject({
          message: expect.stringContaining("binding-conflict"),
        });
        expect(yield* repo.get(two.target.runId)).toBeUndefined();
      }),
    ),
  );
  it.live(
    "canonicalizes UUID spelling before comparing stored host and reservation identities",
    () =>
      test(({ seed, repo, owner }) =>
        Effect.gen(function* () {
          const binding = yield* seed(randomUUID().toUpperCase());
          const id = randomUUID().toUpperCase();
          const reserved = yield* repo.reserve(binding, id);
          expect(reserved.reservationId).toBe(id.toLowerCase());
          expect(reserved.binding.gatewayHostId).toBe(binding.gatewayHostId.toLowerCase());
          const credentials = yield* owner.prepare(binding);
          expect(yield* owner.prepare(reserved.binding)).toEqual(credentials);
        }),
      ),
  );
  it.live("authenticates complete reservation context and both public/private relationships", () =>
    test(({ seed, owner, repo, cipher, db }) =>
      Effect.gen(function* () {
        const one = yield* seed();
        const two = yield* seed(one.gatewayHostId);
        yield* owner.prepare(one);
        yield* owner.prepare(two);
        const first = requireRecord(yield* repo.get(one.target.runId));
        const second = requireRecord(yield* repo.get(two.target.runId));
        if (first.material === null || second.material === null)
          throw new Error("missing test material");
        const opened = Schema.decodeUnknownSync(
          Schema.Struct({
            context: Schema.Record(Schema.String, Schema.Unknown),
            keys: Schema.Struct({ gateway: Schema.String, guest: Schema.String }),
          }),
        )(JSON.parse(yield* cipher.decrypt(first.material.sealedKeys)));
        for (const material of [
          second.material,
          { ...first.material, guestPublicKey: second.material.guestPublicKey },
          {
            ...first.material,
            sealedKeys: (yield* cipher.encrypt(
              JSON.stringify({ ...opened, keys: { ...opened.keys, guest: opened.keys.gateway } }),
            )).sealed,
          },
          {
            ...first.material,
            sealedKeys: (yield* cipher.encrypt(
              JSON.stringify({
                ...opened,
                context: { ...opened.context, listenPort: BOAT_TUNNEL_PORTS.last },
              }),
            )).sealed,
          },
        ]) {
          yield* corruptBoatTunnel(db, one.target.runId, { ...first, material });
          expect(yield* Effect.flip(owner.prepare(one))).toMatchObject({
            message: expect.stringContaining("seal-context-mismatch"),
          });
        }
      }),
    ),
  );
  it.live("refuses malformed stored records and ciphertext with safe errors", () =>
    test(({ seed, owner, repo, db }) =>
      Effect.gen(function* () {
        const binding = yield* seed();
        yield* owner.prepare(binding);
        const saved = requireRecord(yield* repo.get(binding.target.runId));
        if (saved.material === null) throw new Error("missing test material");
        yield* corruptBoatTunnel(db, binding.target.runId, {
          ...saved,
          unexpected: "private-value",
        });
        expect(yield* Effect.flip(owner.prepare(binding))).toMatchObject({
          message: expect.stringContaining("invalid-record"),
        });
        yield* corruptBoatTunnel(db, binding.target.runId, {
          ...saved,
          material: { ...saved.material, sealedKeys: "v1.sensitive-key-id.a.b.c" },
        });
        const failure = yield* owner.prepare(binding).pipe(Effect.flip);
        expect(String(failure)).toContain("keys-unavailable");
        expect(JSON.stringify(failure)).not.toContain("sensitive-key-id");
        expect(failure).not.toHaveProperty("cause");
      }),
    ),
  );
  it.live("protects the outstanding reservation from deletion of its run's row", () =>
    test(({ seed, owner, repo, db }) =>
      Effect.gen(function* () {
        const binding = yield* seed();
        yield* owner.prepare(binding);
        yield* Effect.flip(deleteBoatRunWithTunnel(db, binding.target.runId));
        expect(yield* repo.get(binding.target.runId)).toBeDefined();
      }),
    ),
  );
});
