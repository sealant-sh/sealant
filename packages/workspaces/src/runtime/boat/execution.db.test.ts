import { randomUUID } from "node:crypto";

import { describe, expect, it } from "@effect/vitest";
import { CredentialCipher, CredentialCipherLayer } from "@sealant/credentials";
import {
  BoatRunRepo,
  SealantDB,
  user,
  workspaceAttempts,
  BoatRunRepoLayer,
  BoatRunCreateRepoLayer,
  BoatRunLaunchRepoLayer,
  BoatRunDeletionRepoLayer,
  SealantDBLayer,
} from "@sealant/db";
import { corruptBoatRun, seedBoatRun } from "@sealant/db/testing/boat-runs";
import { workspaceJobTestDatabase } from "@sealant/db/testing/workspace-publications";
import {
  boatExecutionTargetSchema,
  boatRunLaunchPhase,
  type BoatExecutionTarget,
} from "@sealant/validators";
import { Effect, Layer, Redacted, Result, Schema } from "effect";
import * as TestClock from "effect/testing/TestClock";

import type { SealantTarget } from "../../sealantd/runtime/service.js";
import { GuestFixture } from "./allocation.fixture.js";
import { BoatSecret } from "./config.js";
import {
  boatGuestLayerNoDeps,
  boatGuestPieces,
  type BoatGuestPieces,
} from "./execution/pieces.fixture.js";
import {
  BoatExecutionError,
  boatExecutionRetryable,
  HOSTED_ACCESS_REUSE_MS,
  type BoatLaunchMaterial,
} from "./execution/shared.js";
import { BoatGuestTransportService } from "./execution/transport.js";
import { boatLaunchDiagnostic, boatLaunchSummary } from "./launch-diagnostics.js";

const databaseUrl = process.env.SEALANT_TEST_DATABASE_URL;
/** What the recovery sweep hands a recovery: the capture token the launch carried. */
const recoveryEnv = Redacted.make({ SEALANT_CAPTURE_TOKEN: "capture-version-one" });
const material = (version = "version-one"): Redacted.Redacted<BoatLaunchMaterial> =>
  Redacted.make({
    bootEnv: { SEALANT_WORKSPACE_SOURCE: "capture", TOKEN_VERSION: version },
    secretEnv: { SEALANT_CAPTURE_TOKEN: `capture-${version}` },
    pins: { credentialVersions: [{ id: "credential", version }], dotfiles: [] },
    docker: false,
  });
const secret = (value: string) => {
  const result = BoatSecret.parse(value);
  if (!result.ok) throw result.error;
  return result.value;
};
/** The hosted cookie a Boat control target presents on its upgrade. */
const cookie = (control: Redacted.Redacted<SealantTarget>) => {
  const connect = Redacted.value(control);
  if (connect.kind !== "websocket" || connect.prepare === undefined)
    throw new Error("not a Boat control target");
  return Effect.runPromise(connect.prepare).then((prepared) => prepared.headers?.["Cookie"]);
};
const receipts = { resourceReceipt: "e".repeat(64), tunnelReceipt: "f".repeat(64) };
/** The context each test runs in: a fresh migrated database, its Boat run seeded, a fake guest. */
interface ExecutionContext {
  readonly executor: BoatGuestPieces;
  readonly repo: BoatRunRepo["Service"];
  readonly cipher: CredentialCipher["Service"];
  readonly db: SealantDB["Service"];
  readonly target: BoatExecutionTarget;
  readonly guest: GuestFixture;
}
const test = <E>(run: (context: ExecutionContext) => Effect.Effect<void, E>) =>
  Effect.gen(function* () {
    if (databaseUrl === undefined) return yield* Effect.die("SEALANT_TEST_DATABASE_URL required");
    const url = yield* workspaceJobTestDatabase(databaseUrl);
    const guest = new GuestFixture();
    const Infra = Layer.mergeAll(
      SealantDBLayer.layerFromUrl(Redacted.make(url)),
      CredentialCipherLayer.layerFromOptions({ key: Buffer.alloc(32, 7).toString("base64") }),
      Layer.succeed(BoatGuestTransportService, guest),
    );
    const Test = boatGuestLayerNoDeps.pipe(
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
      const executor = yield* boatGuestPieces;
      const repo = yield* BoatRunRepo;
      const cipher = yield* CredentialCipher;
      const db = yield* SealantDB;
      const runId = randomUUID();
      const owner = `usr_${randomUUID()}`;
      yield* db
        .insert(user)
        .values({ id: owner, name: "boat test", email: `${owner}@example.invalid` });
      yield* db.insert(workspaceAttempts).values({ id: runId, ownerUserId: owner });
      // The run's row with its VM bound, as the VM owner leaves it for the launch owner.
      const target = yield* seedBoatRun(db, { runId });
      yield* run({ executor, repo, cipher, db, target, guest });
    }).pipe(Effect.provide(Test));
  });
/** How far the run's launch is, as its row says. */
const launchPhase = (repo: BoatRunRepo["Service"], runId: string) =>
  Effect.gen(function* () {
    const run = yield* repo.get(runId);
    return run === undefined ? undefined : boatRunLaunchPhase(run);
  });
/** The agent's health, or the tunnel's status, as a readiness observation answers it. */
const health = (body: unknown) => (route: string) =>
  route === "health" ? { status: 503, body } : undefined;
const tunnel = (body: unknown) => (route: string) =>
  route === "network-status" ? { status: 200, body } : undefined;
const refusalReason = (effect: Effect.Effect<unknown, unknown>) =>
  Effect.gen(function* () {
    const failure = yield* Effect.flip(effect);
    expect(failure).toBeInstanceOf(BoatExecutionError);
    const diagnostic = boatLaunchDiagnostic(failure, "readiness");
    expect(diagnostic.code).toBe("agent-refused");
    return diagnostic.agent?.reason;
  });

describe.runIf(databaseUrl !== undefined)("durable Boat worker ownership", () => {
  it.live(
    "pushes the sealed launch once as the agent contract names it, and adopts a lost reply",
    () =>
      test((context) =>
        Effect.gen(function* () {
          const { executor, repo, target, guest } = context;
          yield* executor.binding.exchange(target);
          yield* executor.launch.stage(target.runId, material());
          // No isolation receipts yet: nothing is pushed.
          expect(yield* Effect.flip(executor.launch.launch(target.runId))).toMatchObject({
            message: expect.stringContaining("invocation-held"),
          });
          expect(yield* launchPhase(repo, target.runId)).toBe("installed");
          yield* executor.launch.recordIsolation(target, receipts);
          guest.lostLaunchReply = true;
          expect(yield* Effect.flip(executor.launch.launch(target.runId))).toMatchObject({
            message: expect.stringContaining("transport-unavailable"),
          });
          expect(yield* launchPhase(repo, target.runId)).toBe("issued");
          // The agent accepted the first push (its launch record is durable): the retry adopts it.
          expect(yield* executor.launch.launch(target.runId)).toBe("running");
          expect(guest.starts).toBe(1);
          expect(guest.launches).toHaveLength(1);
          expect(guest.launches[0]).toEqual({
            version: 1,
            runId: target.runId,
            controlToken: "a".repeat(64),
            bootEnv: { SEALANT_WORKSPACE_SOURCE: "capture", TOKEN_VERSION: "version-one" },
            secretEnvJson: JSON.stringify({ SEALANT_CAPTURE_TOKEN: "capture-version-one" }),
          });
          const settled = yield* repo.get(target.runId);
          expect(yield* launchPhase(repo, target.runId)).toBe("running");
          // Acknowledged: the push is never issued again. The sealed launch stays, for redaction,
          // until Boat no longer has the VM.
          expect(settled?.launchIssuedAt).toBeInstanceOf(Date);
          expect(settled?.launchAcceptedAt).toBeInstanceOf(Date);
          expect(settled?.sealedLaunch).not.toBeNull();
          // Running: nothing is pushed again.
          expect(yield* executor.launch.launch(target.runId)).toBe("running");
          expect(guest.actions.filter((action) => action === "launch")).toHaveLength(2);
        }),
      ),
  );
  it.live(
    "reuses a run's hosted access for its control connections for a minute, and any fresh one after",
    () =>
      test(({ executor, target, guest }) =>
        Effect.gen(function* () {
          yield* executor.binding.exchange(target);
          yield* executor.launch.stage(target.runId, material());
          yield* executor.launch.recordIsolation(target, receipts);
          expect(yield* executor.launch.launch(target.runId)).toBe("running");
          // Each hosted answer is told apart by its cookie, and counted.
          let hosts = 0;
          const hostAnswer = async () => ({
            origin: "https://fixture-8080.on.boat.dev",
            cookie: secret(`test-cookie-answer-${++hosts}`),
          });
          guest.host = hostAnswer;
          yield* Effect.gen(function* () {
            // Well past what the launch asked: its answer is not reused.
            yield* TestClock.setTime(Date.now() + 10 * 60_000);
            const first = yield* executor.control.control(target);
            expect(hosts).toBe(1);
            // Every daemon call opens a connection: within the minute none asks Boat again.
            yield* TestClock.adjust(HOSTED_ACCESS_REUSE_MS - 1);
            const second = yield* executor.control.control(target);
            expect(hosts).toBe(1);
            expect(yield* Effect.promise(() => cookie(second))).toBe(
              yield* Effect.promise(() => cookie(first)),
            );
            // Past it, Boat checks the VM's labels and answers the hosted cookie again.
            yield* TestClock.adjust(1);
            const third = yield* executor.control.control(target);
            expect(hosts).toBe(2);
            expect(yield* Effect.promise(() => cookie(third))).toBe(
              "_port_auth=test-cookie-answer-2",
            );
            // A fresh answer any other caller gets (here the tunnel's) is what control reuses next.
            yield* executor.network.tunnel(target);
            expect(hosts).toBe(3);
            const fourth = yield* executor.control.control(target);
            expect(hosts).toBe(3);
            expect(yield* Effect.promise(() => cookie(fourth))).toBe(
              "_port_auth=test-cookie-answer-3",
            );
            // A fresh ask Boat refuses (the VM's labels, Boat's failure) leaves nothing to reuse:
            // the next control connection asks Boat itself.
            guest.host = async () => {
              hosts++;
              throw new Error("Boat refused the host");
            };
            yield* Effect.flip(executor.network.tunnel(target));
            expect(hosts).toBe(4);
            guest.host = hostAnswer;
            const fifth = yield* executor.control.control(target);
            expect(hosts).toBe(5);
            expect(yield* Effect.promise(() => cookie(fifth))).toBe(
              "_port_auth=test-cookie-answer-5",
            );
          }).pipe(Effect.provide(TestClock.layer()));
        }),
      ),
  );
  it.live("asks for the Docker service only when the sealed material does", () =>
    test(({ executor, target, guest }) =>
      Effect.gen(function* () {
        yield* executor.binding.exchange(target);
        yield* executor.launch.stage(
          target.runId,
          Redacted.make({ ...Redacted.value(material()), docker: true }),
        );
        yield* executor.launch.recordIsolation(target, receipts);
        yield* executor.launch.launch(target.runId);
        expect(guest.launches[0]).toMatchObject({ version: 2, services: { docker: "required" } });
        // Today's agent says nothing of a containers' network policy: a Docker image is ready on
        // its health and its tunnel alone.
        expect(guest.networkStatus).not.toHaveProperty("docker_policy");
        expect(yield* executor.launch.readiness(target)).toMatchObject({
          handshake: "verified",
        });
        // An agent built before the policy was removed (a session started before the upgrade) still
        // reports one. Its status parses, and whatever it says is neither waited for nor a failure.
        const current = guest.networkStatus;
        for (const policy of ["absent", "pending", "applied", "failed"]) {
          guest.networkStatus = { ...current, docker_policy: policy };
          expect(yield* executor.launch.readiness(target), policy).toMatchObject({
            handshake: "verified",
            dns: "udp-and-tcp",
          });
        }
        guest.networkStatus = current;
        const original = guest.request.bind(guest);
        // The engine answered but could not run a container (VM 131 run 7): what it is made of and
        // the run's error come with the diagnostic, redacted, so the failure says why.
        guest.request = async (...args) =>
          args[2] === "health"
            ? {
                status: 503,
                body: {
                  version: 2,
                  booted: true,
                  controlSocket: true,
                  services: {
                    docker: {
                      status: "failed",
                      reason: "container-probe-failed",
                      code: null,
                      signal: null,
                      output:
                        "containerd: /usr/local/bin/containerd containerd v2.1.4 on /run/sealant/docker-exec/containerd/containerd.sock\nsystem containerd socket: present\ncontainer probe: docker run failed:\nfailed to create TTRPC connection: unsupported protocol: Yunix",
                    },
                  },
                },
              }
            : original(...args);
        const probe = yield* Effect.flip(executor.launch.readiness(target));
        expect(boatLaunchDiagnostic(probe, "readiness")).toMatchObject({
          code: "guest-failed",
          check: "docker",
          guest: {
            service: "docker",
            reason: "container-probe-failed",
            outputTail: expect.stringContaining("unsupported protocol: Yunix"),
          },
        });
        expect(boatLaunchDiagnostic(probe, "readiness").guest?.outputTail).toContain(
          "system containerd socket: present",
        );
        expect(boatExecutionRetryable(probe)).toBe(false);
      }),
    ),
  );
  it.live("observes readiness from the agent's health, the tunnel's handshake and the daemon", () =>
    test((context) =>
      Effect.gen(function* () {
        const { executor, repo, target, guest } = context;
        yield* context.executor.binding.exchange(target);
        yield* executor.launch.stage(target.runId, material());
        yield* executor.launch.recordIsolation(target, receipts);
        expect(yield* Effect.flip(executor.launch.readiness(target))).toMatchObject({
          message: expect.stringContaining("invocation-held"),
        });
        yield* executor.launch.launch(target.runId);
        const record = yield* repo.get(target.runId);
        expect(yield* executor.launch.readiness(target)).toEqual({
          runtimeId: "rt_fixture",
          bootId: target.bootId,
          isolationReceipt: expect.stringMatching(/^[a-f0-9]{64}$/),
          handshake: "verified",
          dns: "udp-and-tcp",
          admission: "held",
        });
        expect(guest.actions.slice(-2)).toEqual(["health", "network-status"]);
        // A daemon exit reported by the agent fails the launch for good; a tunnel without its
        // handshake is not ready yet.
        const original = guest.request.bind(guest);
        guest.request = async (...args) =>
          args[2] === "health"
            ? {
                status: 503,
                body: {
                  booted: true,
                  controlSocket: false,
                  daemonExit: {
                    code: 1,
                    signal: null,
                    // An older agent's output is not redacted: sealant removes the launch's secrets
                    // too.
                    output: "sealantd boot: capture token capture-version-one refused\nexiting",
                  },
                },
              }
            : original(...args);
        const exited = yield* Effect.flip(executor.launch.readiness(target));
        expect(exited).toBeInstanceOf(BoatExecutionError);
        expect(boatLaunchDiagnostic(exited, "readiness")).toMatchObject({
          code: "guest-failed",
          guest: {
            service: "sealantd",
            exitCode: 1,
            outputTail: "sealantd boot: capture token [REDACTED] refused\nexiting",
          },
        });
        // Each not-ready answer names the check that did not pass, in the order they run: the
        // agent's health first (what is booted, its control socket), then the tunnel.
        const notReady = (
          reply: (route: string) => { status: number; body: unknown } | undefined,
          check: string,
        ) =>
          Effect.gen(function* () {
            guest.request = async (...args) => reply(args[2]) ?? original(...args);
            const failure = yield* Effect.flip(executor.launch.readiness(target));
            expect(boatLaunchDiagnostic(failure, "readiness")).toMatchObject({
              code: "agent-not-ready",
              check,
            });
            expect(boatExecutionRetryable(failure)).toBe(true);
          });
        yield* notReady(health({ booted: false, controlSocket: false }), "booted");
        yield* notReady(health({ booted: true, controlSocket: false }), "control-socket");
        yield* notReady(
          tunnel({
            configured: false,
            handshake: "unverified",
            dns: "unavailable",
          }),
          "network",
        );
        yield* notReady(
          tunnel({
            configured: true,
            handshake: "unverified",
            dns: "unavailable",
          }),
          "handshake",
        );
        // The tunnel's counters come with a handshake that never came: sent and never answered is
        // the gateway's side (nothing reaches it). An older agent sends none, and still decodes.
        guest.request = async (...args) =>
          tunnel({
            configured: true,
            handshake: "unverified",
            dns: "unavailable",
            transfer: { sent: 444, received: 0 },
          })(args[2]) ?? original(...args);
        const silent = boatLaunchDiagnostic(
          yield* Effect.flip(executor.launch.readiness(target)),
          "readiness",
        );
        expect(silent).toMatchObject({
          code: "agent-not-ready",
          check: "handshake",
          tunnel: { sentBytes: 444, receivedBytes: 0 },
        });
        expect(boatLaunchSummary(silent)).toContain('"tunnel":{"sentBytes":444,"receivedBytes":0}');
        // The diagnostic also says whether sealant's end of the carrier was attached.
        guest.request = async (...args) =>
          tunnel({
            configured: true,
            handshake: "unverified",
            dns: "unavailable",
            carriers: ["websocket"],
            carrier_attached: false,
          })(args[2]) ?? original(...args);
        expect(
          boatLaunchDiagnostic(yield* Effect.flip(executor.launch.readiness(target)), "readiness"),
        ).toMatchObject({ check: "handshake", tunnel: { carrierAttached: false } });
        guest.request = async (...args) =>
          tunnel({
            configured: true,
            handshake: "unverified",
            dns: "unavailable",
          })(args[2]) ?? original(...args);
        expect(
          boatLaunchDiagnostic(yield* Effect.flip(executor.launch.readiness(target)), "readiness"),
        ).not.toHaveProperty("tunnel");
        yield* notReady(
          tunnel({
            configured: true,
            handshake: "verified",
            dns: "unavailable",
          }),
          "dns",
        );
        // An older agent's word on a containers' policy changes nothing, on an image without Docker
        // either: with the handshake and DNS it is ready.
        for (const policy of ["absent", "pending", "applied", "failed"]) {
          guest.request = async (...args) =>
            tunnel({
              configured: true,
              handshake: "verified",
              dns: "udp-and-tcp",
              docker_policy: policy,
            })(args[2]) ?? original(...args);
          expect(yield* executor.launch.readiness(target), policy).toMatchObject({
            runtimeId: "rt_fixture",
          });
        }
        // The hosted proxy's own 503 on the health route (its VM not ready) is no check's answer.
        guest.request = async (...args) =>
          args[2] === "health"
            ? { status: 503, body: { error: "port 8080 is not open" } }
            : original(...args);
        const proxied = yield* Effect.flip(executor.launch.readiness(target));
        expect(boatLaunchDiagnostic(proxied, "readiness")).toMatchObject({
          code: "agent-not-ready",
          agent: { pathClass: "/sealant/health" },
        });
        expect(boatLaunchDiagnostic(proxied, "readiness").check).toBeUndefined();
        expect(boatExecutionRetryable(proxied)).toBe(true);
        guest.request = original;
        // The daemon's own health decides, as on a MicroVM: no capability list is asked of it.
        expect(yield* guest.probe()).toEqual({
          runtimeId: "rt_fixture",
          healthy: true,
        });
        expect(yield* executor.launch.readiness(target)).toMatchObject({
          runtimeId: "rt_fixture",
        });
        guest.probe = () => Effect.succeed({ runtimeId: "rt_fixture", healthy: false });
        expect(yield* Effect.flip(executor.launch.readiness(target))).toMatchObject({
          message: expect.stringContaining("invalid-reply"),
        });
        expect(yield* repo.get(target.runId)).toEqual(record);
        expect(
          yield* Effect.flip(executor.launch.readiness({ ...target, bootId: randomUUID() })),
        ).toMatchObject({ message: expect.stringContaining("target-mismatch") });
      }),
    ),
  );
  it.live(
    "maps every recovery answer: running, restarted, nothing-to-save and the typed refusals",
    () =>
      test((context) =>
        Effect.gen(function* () {
          const { executor, repo, target, guest, db } = context;
          yield* executor.binding.exchange(target);
          expect(yield* Effect.flip(executor.control.recover(target, recoveryEnv))).toMatchObject({
            message: expect.stringContaining("invocation-held"),
          });
          yield* executor.launch.stage(target.runId, material());
          yield* executor.launch.recordIsolation(target, receipts);
          yield* executor.launch.launch(target.runId);
          expect(yield* Effect.flip(executor.control.recover(target, recoveryEnv))).toMatchObject({
            message: expect.stringContaining("invocation-held"),
          });
          yield* executor.launch.hold(target);
          const held = yield* repo.get(target.runId);
          expect(yield* executor.control.recover(target, recoveryEnv)).toBe("running");
          guest.recovery = "restarted";
          expect(yield* executor.control.recover(target, recoveryEnv)).toBe("restarted");
          guest.recovery = "nothing-to-save";
          expect(yield* executor.control.recover(target, recoveryEnv)).toEqual({
            outcome: "nothing-to-save",
            basis: "daemon",
            detail: "sealant boot: nothing to save: never materialized (/workspace/repo)",
          });
          for (const reason of [
            "recover-new-boot",
            "recover-binding-conflict",
            "recover-state-unknown",
          ] as const) {
            guest.recovery = reason;
            expect(yield* refusalReason(executor.control.recover(target, recoveryEnv))).toBe(
              reason,
            );
          }
          guest.recovery = "running";
          guest.malformedRecovery = true;
          expect(yield* Effect.flip(executor.control.recover(target, recoveryEnv))).toMatchObject({
            message: expect.stringContaining("invalid-reply"),
          });
          guest.malformedRecovery = false;
          expect(
            yield* Effect.flip(
              executor.control.recover({ ...target, bootId: randomUUID() }, recoveryEnv),
            ),
          ).toMatchObject({ message: expect.stringContaining("target-mismatch") });
          expect(yield* repo.get(target.runId)).toEqual(held);
          // A held execution is fenced: the launch is never pushed again.
          expect(yield* Effect.flip(executor.launch.launch(target.runId))).toMatchObject({
            message: expect.stringContaining("invocation-held"),
          });
          expect(guest.starts).toBe(1);
          // The capture token is the caller's to hand over: without it nothing is asked of the agent.
          const asked = guest.actions.length;
          expect(
            yield* Effect.flip(executor.control.recover(target, Redacted.make({}))),
          ).toMatchObject({ message: expect.stringContaining("invalid-input") });
          expect(guest.actions).toHaveLength(asked);
          // It does not come from the sealed launch: one erased (Boat reported the VM absent)
          // changes nothing, and what the caller hands over is what the agent is sent.
          if (held?.sealedLaunch == null) throw new Error("held launch");
          yield* corruptBoatRun(db, target.runId, { sealedLaunch: null });
          expect(yield* executor.control.recover(target, recoveryEnv)).toBe("running");
        }),
      ),
  );
  it.live(
    "delivers the same authenticated network intent after reply loss and refuses stale epochs, boots and replies",
    () =>
      test(({ executor, repo, target, guest }) =>
        Effect.gen(function* () {
          yield* executor.binding.exchange(target);
          const operationId: string = randomUUID();
          const input = {
            network: { epoch: 1, operationId, subnet: "10.98.0.32/27" },
            privateKey: Redacted.make(Buffer.alloc(32, 4).toString("base64")),
            publicKey: Buffer.alloc(32, 5).toString("base64"),
            gatewayKey: Buffer.alloc(32, 6).toString("base64"),
          };
          expect(yield* Effect.flip(executor.network.isolate(target, input))).toMatchObject({
            message: expect.stringContaining("invocation-held"),
          });
          yield* executor.launch.stage(target.runId, material());
          const installed = yield* repo.get(target.runId);
          if (installed?.admissionOperationId == null) throw new Error("no admission");
          input.network.operationId = installed.admissionOperationId;
          guest.lostIsolation = true;
          expect(yield* Effect.flip(executor.network.isolate(target, input))).toMatchObject({
            message: expect.stringContaining("transport-unavailable"),
          });
          expect(yield* executor.network.isolate(target, input)).toEqual({
            receipt: "e".repeat(64),
            handshake: "unverified",
            admission: "held",
          });
          expect(new Set(guest.networkBodies).size).toBe(1);
          expect(yield* repo.get(target.runId)).toEqual(installed);
          for (const changed of [{ epoch: 2 }, { operationId: randomUUID() }])
            expect(
              yield* Effect.flip(
                executor.network.isolate(target, {
                  ...input,
                  network: { ...input.network, ...changed },
                }),
              ),
            ).toMatchObject({ message: expect.stringContaining("target-mismatch") });
          expect(
            yield* Effect.flip(
              executor.network.isolate({ ...target, bootId: randomUUID() }, input),
            ),
          ).toMatchObject({ message: expect.stringContaining("target-mismatch") });
          const original = guest.request.bind(guest);
          guest.request = async (...args) => {
            const reply = await original(...args);
            return args[2] === "network"
              ? {
                  status: 200,
                  body: {
                    ...Schema.decodeUnknownSync(
                      Schema.StructWithRest(Schema.Struct({}), [
                        Schema.Record(Schema.String, Schema.Unknown),
                      ]),
                    )(reply.body),
                    binding: {},
                  },
                }
              : reply;
          };
          expect(yield* Effect.flip(executor.network.isolate(target, input))).toMatchObject({
            message: expect.stringContaining("invalid-reply"),
          });
          expect(guest.starts).toBe(0);
          expect(JSON.stringify(installed)).not.toContain(Redacted.value(input.privateKey));
        }),
      ),
  );
  it.live(
    "carries the tunnel over the agent's WebSocket, and refuses by name an agent that cannot",
    () =>
      test(({ executor, repo, target, guest }) =>
        Effect.gen(function* () {
          yield* executor.binding.exchange(target);
          yield* executor.launch.stage(target.runId, material());
          const installed = yield* repo.get(target.runId);
          if (installed?.admissionOperationId == null) throw new Error("no admission");
          const input = {
            network: {
              epoch: 1,
              operationId: installed.admissionOperationId,
              subnet: "10.98.0.32/27",
            },
            privateKey: Redacted.make(Buffer.alloc(32, 4).toString("base64")),
            publicKey: Buffer.alloc(32, 5).toString("base64"),
            gatewayKey: Buffer.alloc(32, 6).toString("base64"),
          };
          const bodies = () =>
            guest.networkBodies.map((raw) =>
              Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(
                JSON.parse(raw),
              ),
            );
          // The one body there is: the keys, the subnet and the carrier. No address or port to dial.
          yield* executor.network.isolate(target, input);
          expect(Object.keys(bodies()[0] ?? {}).toSorted()).toEqual([
            "binding",
            "carrier",
            "format",
            "gateway_key",
            "private_key",
            "public_key",
            "subnet",
          ]);
          expect(bodies()[0]).toMatchObject({ carrier: "websocket", subnet: "10.98.0.32/27" });
          // An agent from when a VM could also dial the gateway lists both: it is carried all the same.
          const current = guest.networkStatus;
          guest.networkStatus = {
            ...current,
            carriers: ["udp", "websocket"],
            docker_policy: "absent",
          };
          yield* executor.network.isolate(target, input);
          expect(bodies()[1]).toEqual(bodies()[0]);
          // An agent that cannot carry the tunnel (it lists no carrier, or only the dialled one) is
          // refused by name, and nothing is sent to it: there is no other transport to fall back to.
          for (const carriers of [undefined, [], ["udp"]]) {
            const { carriers: _listed, ...older } = current;
            guest.networkStatus = carriers === undefined ? older : { ...older, carriers };
            const before = guest.networkBodies.length;
            const refused = yield* Effect.flip(executor.network.isolate(target, input));
            expect(refused).toBeInstanceOf(BoatExecutionError);
            expect(boatLaunchDiagnostic(refused, "readiness")).toMatchObject({
              code: "carrier-unavailable",
              resourceOperation: "isolate-guest",
            });
            expect(boatExecutionRetryable(refused)).toBe(false);
            expect(guest.networkBodies).toHaveLength(before);
          }
          guest.networkStatus = current;
          // sealant's end connects to the agent's carrier route with the control token and hosted
          // cookie.
          const connection = Redacted.value(yield* executor.network.tunnel(target));
          expect(connection.url).toMatch(/^wss:\/\/.+\/sealant\/tunnel$/);
          expect(connection.headers["Authorization"]).toMatch(/^Bearer [a-f0-9]{64}$/);
          expect(connection.headers["Cookie"]).toMatch(/^_port_auth=/);
        }),
      ),
  );
  it.live(
    "refuses another run claiming either the owned sandbox or disk before provider delivery",
    () =>
      test(({ executor, target, db, guest }) =>
        Effect.gen(function* () {
          yield* executor.binding.exchange(target);
          for (const changed of [
            { sandboxId: "bx_3456789a", diskLineage: target.diskLineage },
            { sandboxId: target.sandboxId, diskLineage: randomUUID() },
          ]) {
            const runId = randomUUID();
            const owner = `usr_${randomUUID()}`;
            yield* db
              .insert(user)
              .values({ id: owner, name: "collision", email: `${owner}@example.invalid` });
            yield* db.insert(workspaceAttempts).values({ id: runId, ownerUserId: owner });
            // The table gives a deployment one run per VM and a disk lineage one run: the second
            // run gets no row, so nothing can be exchanged for it.
            yield* Effect.flip(seedBoatRun(db, { runId, ...changed }));
            const next = Schema.decodeUnknownSync(boatExecutionTargetSchema)({
              ...target,
              ...changed,
              runId,
              runtimeInstanceId: runId,
            });
            expect(yield* Effect.flip(executor.binding.exchange(next))).toMatchObject({
              message: expect.stringContaining("invalid-input"),
            });
          }
          expect(guest.targets).toHaveLength(1);
        }),
      ),
  );
  it.live("refuses duplicate pins before sealing anything", () =>
    test(({ executor, repo, target, guest }) =>
      Effect.gen(function* () {
        yield* executor.binding.exchange(target);
        const original = Redacted.value(material());
        expect(
          yield* Effect.flip(
            executor.launch.stage(
              target.runId,
              Redacted.make({
                ...original,
                pins: {
                  ...original.pins,
                  dotfiles: [
                    { name: "dotfiles", sha256: "f".repeat(64) },
                    { name: "dotfiles", sha256: "e".repeat(64) },
                  ],
                },
              }),
            ),
          ),
        ).toMatchObject({ message: expect.stringContaining("invalid-input") });
        expect(guest.actions).toEqual(["health"]);
        expect(yield* launchPhase(repo, target.runId)).toBe("control");
      }),
    ),
  );
  it.live(
    "seals before delivery, replays the same public exchange after reply loss, then erases its key",
    () =>
      test(({ executor, repo, target, guest, cipher }) =>
        Effect.gen(function* () {
          const requests: string[] = [];
          const originalBind = guest.bind.bind(guest);
          let lost = true;
          // The fake guest's bind is a Promise callback: it reads the row as the worker left it.
          guest.bind = async (bindTarget, raw) => {
            const record = await Effect.runPromise(repo.get(target.runId));
            expect(record?.sealedExchange).not.toBeNull();
            expect(record?.sealedControl).toBeNull();
            requests.push(JSON.stringify(raw));
            const reply = await originalBind(bindTarget, raw);
            if (lost) {
              lost = false;
              throw new Error("lost");
            }
            return reply;
          };
          expect(yield* Effect.flip(executor.binding.exchange(target))).toMatchObject({
            message: expect.stringContaining("transport-unavailable"),
          });
          const receipt = yield* executor.binding.exchange(target);
          expect(receipt).toMatch(/^[a-f0-9]{64}$/);
          // The exchange is proven with the bearer before it is sealed: health answered it.
          expect(guest.actions).toEqual(["health"]);
          const record = yield* repo.get(target.runId);
          expect(yield* launchPhase(repo, target.runId)).toBe("control");
          expect(record?.sealedExchange).toBeNull();
          expect(requests).toHaveLength(2);
          expect(requests[0]).toBe(requests[1]);
          expect(JSON.stringify(record)).not.toContain("a".repeat(64));
          expect(requests.join("")).not.toContain("a".repeat(64));
          if (!record?.sealedControl) throw new Error("missing control");
          const opened = yield* cipher.decrypt(record.sealedControl);
          expect(opened).toContain("a".repeat(64));
          // A replay after the commit is a no-op that answers the same binding receipt.
          expect(yield* executor.binding.exchange(target)).toBe(receipt);
          expect(requests).toHaveLength(2);
        }),
      ),
  );
  it.live(
    "retries the bind proof while the hosted proxy answers for an agent not listening yet",
    () =>
      test(({ executor, repo, target, guest }) =>
        Effect.gen(function* () {
          // A fresh VM: the agent's unit starts after the network is online, so the proxy answers
          // its first health requests with a 503 of its own (never the agent's health body).
          const original = guest.request.bind(guest);
          let proxied = 2;
          guest.request = async (...args) => {
            if (args[2] === "health" && proxied > 0) {
              proxied -= 1;
              guest.actions.push("health");
              return { status: 503, body: { error: "port 8080 is not open" } };
            }
            return original(...args);
          };
          const receipt = yield* executor.binding.exchange(target);
          expect(receipt).toMatch(/^[a-f0-9]{64}$/);
          expect(guest.actions).toEqual(["health", "health", "health"]);
          expect(yield* launchPhase(repo, target.runId)).toBe("control");
        }),
      ),
  );
  it.live(
    "refuses a mismatched bind reply, and a bind refusal is typed, before committing control",
    () =>
      test(({ executor, repo, target, guest }) =>
        Effect.gen(function* () {
          const originalBind = guest.bind.bind(guest);
          guest.bind = async (bindTarget, raw) => {
            const reply = await originalBind(bindTarget, raw);
            return {
              ...reply,
              identity: {
                ...Schema.decodeUnknownSync(
                  Schema.StructWithRest(Schema.Struct({}), [
                    Schema.Record(Schema.String, Schema.Unknown),
                  ]),
                )(reply.identity),
                instance_id: "bx_other",
              },
            };
          };
          expect(yield* Effect.flip(executor.binding.exchange(target))).toMatchObject({
            message: expect.stringContaining("invalid-reply"),
          });
          expect(yield* launchPhase(repo, target.runId)).toBe("exchange");
          guest.bind = async () => {
            throw new BoatExecutionError({
              code: "agent-refused",
              diagnostic: {
                step: "bind-exchange",
                errorClass: "BoatExecutionError",
                code: "agent-refused",
                command: { exitCode: 1, timedOut: false, stderrTail: "bind-manifest-mismatch" },
              },
            });
          };
          expect(yield* Effect.flip(executor.binding.exchange(target))).toMatchObject({
            message: expect.stringContaining("agent-refused"),
          });
          expect(yield* launchPhase(repo, target.runId)).toBe("exchange");
        }),
      ),
  );
  it.live(
    "freezes the first sealed material; later callers with newer material change nothing",
    () =>
      test(({ executor, repo, target, guest }) =>
        Effect.gen(function* () {
          yield* executor.binding.exchange(target);
          const results = yield* Effect.all(
            [material("one"), material("two")].map((sealed) =>
              Effect.result(executor.launch.stage(target.runId, sealed)),
            ),
            { concurrency: "unbounded" },
          );
          expect(results.some(Result.isSuccess)).toBe(true);
          for (const result of results)
            if (Result.isFailure(result))
              expect(String(result.failure)).toContain("stale-transition");
          const installed = yield* repo.get(target.runId);
          expect(yield* launchPhase(repo, target.runId)).toBe("installed");
          expect(JSON.stringify(installed)).not.toContain("version-");
          yield* executor.launch.stage(target.runId, material("three"));
          expect(yield* repo.get(target.runId)).toEqual(installed);
          yield* executor.launch.recordIsolation(target, receipts);
          yield* executor.launch.launch(target.runId);
          // What the agent received is the first sealed material, whichever caller won.
          expect(["one", "two"]).toContain(guest.launches[0]?.bootEnv["TOKEN_VERSION"]);
        }),
      ),
  );
  it.live("freezes isolation receipts once and refuses a changed set", () =>
    test(({ executor, repo, target }) =>
      Effect.gen(function* () {
        yield* executor.binding.exchange(target);
        yield* executor.launch.stage(target.runId, material());
        yield* executor.launch.recordIsolation(target, receipts);
        expect((yield* repo.get(target.runId))?.isolation).toEqual(receipts);
        yield* executor.launch.recordIsolation(target, receipts);
        expect(
          yield* Effect.flip(
            executor.launch.recordIsolation(target, { ...receipts, tunnelReceipt: "a".repeat(64) }),
          ),
        ).toMatchObject({ message: expect.stringContaining("stale-transition") });
      }),
    ),
  );
  it.live(
    "never adopts a refused launch as accepted, and refuses fresh target identities on the same disk",
    () =>
      test((context) =>
        Effect.gen(function* () {
          const { executor, repo, target, guest } = context;
          yield* executor.binding.exchange(target);
          yield* executor.launch.stage(target.runId, material());
          yield* executor.launch.recordIsolation(target, receipts);
          // "Already booted" (a `message`) is the only 409 that adopts a launch. A `{reason}`, which
          // an agent from before the park route was removed could answer, is no acceptance.
          guest.request = async () => ({ status: 409, body: { reason: "parked" } });
          expect(yield* Effect.flip(executor.launch.launch(target.runId))).toMatchObject({
            message: expect.stringContaining("invalid-reply"),
          });
          expect(yield* launchPhase(repo, target.runId)).toBe("issued");
          expect(guest.starts).toBe(0);
          for (const changed of [
            { bootId: randomUUID() },
            { diskLineage: randomUUID() },
            { launchAttemptId: "fresh" },
          ])
            expect(
              yield* Effect.flip(executor.binding.exchange({ ...target, ...changed })),
            ).toMatchObject({ message: expect.stringContaining("target-mismatch") });
          yield* executor.launch.hold(target);
          expect(yield* Effect.flip(executor.launch.launch(target.runId))).toMatchObject({
            message: expect.stringContaining("invocation-held"),
          });
        }),
      ),
  );
  it.live("rejects swapped encrypted purposes and malformed persisted state", () =>
    test(({ executor, repo, target, db }) =>
      Effect.gen(function* () {
        yield* executor.binding.exchange(target);
        yield* executor.launch.stage(target.runId, material());
        const record = yield* repo.get(target.runId);
        if (record?.sealedControl == null || record.target === null) throw new Error("no bearer");
        // The bearer's ciphertext where the launch's is read: sealed for another purpose.
        yield* corruptBoatRun(db, target.runId, { sealedLaunch: record.sealedControl });
        yield* executor.launch.recordIsolation(target, receipts);
        expect(yield* Effect.flip(executor.launch.launch(target.runId))).toMatchObject({
          message: expect.stringContaining("seal-context-mismatch"),
        });
        yield* corruptBoatRun(db, target.runId, {
          target: { ...record.target, bootId: "nonsense" },
        });
        expect(yield* Effect.flip(repo.get(target.runId))).toMatchObject({
          message: expect.stringContaining("invalid-record"),
        });
      }),
    ),
  );
});
