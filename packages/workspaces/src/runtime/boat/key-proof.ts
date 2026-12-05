/**
 * A full check of a Boat key (SLNT-784): Boat lets no key read all of its own permissions and has
 * no dry run, so sealant proves the key by doing what a session does, once, on the smallest VM:
 * start it, run a command, publish a port, save a snapshot, then delete the snapshot and the VM.
 *
 * Leaving nothing behind is the design, not the happy path:
 * - The ledger row (`boat_key_proofs`) is written before anything is created, and names what may be
 *   created: the VM's idempotency key and `sealant-key-proof` label, the snapshot's name. Each
 *   create is recorded as issued before it is sent.
 * - Whatever was issued is deleted when the check ends, on every path it can see.
 * - A check that stops where it cannot clean up (the process dies, Boat stops answering) leaves
 *   its row unfinished or `cleanup_pending`; the worker's sweep takes it over once its claim has
 *   passed, and deletes the VM (by id, or found by its label) and the snapshot (by name).
 * - The VM is created with Boat's `ttlSeconds` of 15 minutes, which is auto-stop: it bounds what a
 *   VM the sweep cannot reach bills, not that it exists. Nothing but the sweep removes the saved
 *   snapshot, so the account keeps the key that can until the sweep is done (no rotation, no
 *   removal).
 * - One check of an account at a time (a unique index on unfinished rows).
 */
import { randomUUID } from "node:crypto";

import type { BoatKeyProof, BoatKeyProofStep, BoatKeyProofStepName } from "@sealant/api-contracts";
import type { BoatKeyProofRecord, BoatKeyProofRepoService } from "@sealant/db";
import { Effect, Result, Schema } from "effect";

import type { HttpBoatApi } from "./api.js";
import {
  boatSandboxIdSchema,
  boatSnapshotNameSchema,
  type BoatApiError,
  type BoatSandboxId,
  type BoatSnapshotName,
} from "./config.js";

/** The calls a full check makes. */
export type BoatKeyProofClient = Pick<
  HttpBoatApi,
  | "create"
  | "get"
  | "execute"
  | "hostControl"
  | "saveSnapshot"
  | "getSnapshot"
  | "deleteSnapshot"
  | "deleteSandbox"
  | "findKeyProof"
>;

/** How long a check holds its account before the sweep may take it over. */
export const BOAT_KEY_PROOF_CLAIM_MS = 15 * 60_000;
/** The throwaway VM's auto-stop in Boat: bounds what it bills if nothing else reaches it. */
const VM_TTL_SECONDS = 900;
/**
 * How long after the create was issued an empty label search is trusted as "no VM": Boat's list
 * may lag a create, and a refused create's replay proves nothing.
 */
export const BOAT_KEY_PROOF_LISTING_LAG_MS = 10 * 60_000;

export interface BoatKeyProofOptions {
  /** The ledger (`BoatKeyProofRepo`). */
  readonly proofs: BoatKeyProofRepoService;
  /** A stored account's id, or `default` for the install's own key. */
  readonly account: string;
  readonly client: BoatKeyProofClient;
  /**
   * The wallet `client` names on every request (null: none, an organization key's only wallet).
   * The check is recorded in it, and starts only if the account creates in that wallet now.
   */
  readonly wallet: string | null;
  readonly now?: () => Date;
  /** Between two reads while Boat starts the VM, saves the snapshot or deletes the VM. */
  readonly pollMs?: number;
  /** How long each of those waits may take. Default 3 minutes. */
  readonly waitMs?: number;
  /**
   * Runs after each step that creates something (`start-vm`, `save-snapshot`): a test stops the
   * check there for good, as a process that died would.
   */
  readonly afterStep?: (step: BoatKeyProofStepName) => Effect.Effect<void>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * One call of the check's Boat client. The client answers Boat's refusals as results; a call that
 * throws anyway (Boat did not answer) is `undefined`, as every step reads it.
 */
const ask = <A>(call: () => Promise<A>): Effect.Effect<A | undefined> =>
  Effect.promise(() => call().catch(() => undefined));

/** A step Boat refused, or did not answer, with Boat's reason. */
const failedStep = (step: BoatKeyProofStepName, error: BoatApiError): BoatKeyProofStep =>
  error.boat === undefined || error.boat.kind === "no-answer"
    ? {
        step,
        outcome: "no-answer",
        ...(error.boat === undefined ? {} : { boat: error.boat }),
      }
    : { step, outcome: "refused", boat: error.boat };

/** Boat answered the create with a refusal of its own: the first create under its key made no VM. */
const definiteRefusal = (error: BoatApiError) =>
  error.boat !== undefined && error.boat.kind !== "no-answer";

const STARTED = new Set(["ready", "idle", "running"]);
const FAILED = new Set(["error", "cancelled", "archived", "archiving"]);

/** Deletes the snapshot: done once Boat says it is deleted or does not have it. */
const deleteSnapshot = async (client: BoatKeyProofClient, name: BoatSnapshotName) => {
  const deleted = await client.deleteSnapshot(name).catch(() => undefined);
  if (deleted === undefined) return { done: false } as const;
  if (deleted.ok || deleted.error.status === 404) return { done: true } as const;
  return { done: false, error: deleted.error } as const;
};

/**
 * Deletes the VM: done once Boat no longer has it (its `GET` answers 404). Boat withdraws a VM at
 * once on delete; the wait is for a Boat that takes longer.
 */
const deleteVm = async (
  client: BoatKeyProofClient,
  id: BoatSandboxId,
  wait: { readonly pollMs: number; readonly waitMs: number },
) => {
  const deleted = await client.deleteSandbox(id).catch(() => undefined);
  if (deleted !== undefined && !deleted.ok && deleted.error.status !== 404)
    return { done: false, error: deleted.error } as const;
  const until = Date.now() + wait.waitMs;
  for (;;) {
    const read = await client.get(id).catch(() => undefined);
    if (read !== undefined && !read.ok && read.error.status === 404) return { done: true } as const;
    if (Date.now() >= until) return { done: false } as const;
    await sleep(wait.pollMs);
  }
};

/** The check's VM, from its id or its label; `undefined`: none found (not proof of absence). */
const locateVm = async (client: BoatKeyProofClient, record: BoatKeyProofRecord) => {
  if (record.sandboxId !== null) {
    const id = Schema.decodeUnknownResult(boatSandboxIdSchema)(record.sandboxId);
    return Result.isSuccess(id)
      ? { kind: "found" as const, id: id.success }
      : { kind: "unknown" as const };
  }
  const listed = await client.findKeyProof(record.createKey).catch(() => undefined);
  if (listed === undefined || listed.kind === "unknown") return { kind: "unknown" as const };
  const [first] = listed.sandboxes;
  return first === undefined ? { kind: "none" as const } : { kind: "found" as const, id: first.id };
};

/**
 * Runs one full check of an account's key and answers its result, or `running` when a check of
 * the same account is unfinished. Never throws for what Boat answers; a store failure throws, with
 * the ledger as far as it got, for the sweep.
 */
export const proveBoatKey = (options: BoatKeyProofOptions) =>
  Effect.gen(function* () {
    const now = options.now ?? (() => new Date());
    const pollMs = options.pollMs ?? 2_000;
    const waitMs = options.waitMs ?? 180_000;
    const { client } = options;
    const repo = options.proofs;
    const id = randomUUID();
    const createKey = randomUUID();
    // A UUID always makes a valid snapshot name: one that does not is a bug, not a failure.
    const snapshot = yield* Schema.decodeUnknownEffect(boatSnapshotNameSchema)(
      `sealant-key-proof-${id}`,
    ).pipe(Effect.orDie);
    const startedAt = now();
    const started = yield* repo.start({
      id,
      account: options.account,
      createKey,
      snapshotName: snapshot,
      startedAt,
      claimedUntil: new Date(startedAt.getTime() + BOAT_KEY_PROOF_CLAIM_MS),
      wallet: options.wallet,
    });
    if (started === "running") return { kind: "running" } as const;
    if (started === "wallet-changed") return { kind: "wallet-changed" } as const;

    const steps = new Map<BoatKeyProofStepName, BoatKeyProofStep>();
    const set = (step: BoatKeyProofStep) => steps.set(step.step, step);
    let vm: BoatSandboxId | undefined;
    /** Boat may hold a VM of this check: the create was sent and not refused outright. */
    let vmMayExist = false;
    let snapshotMayExist = false;
    let starts = 0;

    const body = Effect.gen(function* () {
      // start-vm
      yield* repo.createIssued(id, now());
      starts = 1;
      vmMayExist = true;
      const created = yield* ask(() =>
        client.create({
          idempotencyKey: createKey,
          lifetime: { kind: "bounded", ttlSeconds: VM_TTL_SECONDS },
          requestVersion: 2,
          marker: createKey,
          purpose: "key-proof",
        }),
      );
      if (created === undefined) {
        set({ step: "start-vm", outcome: "no-answer" });
        return;
      }
      if (!created.ok) {
        set(failedStep("start-vm", created.error));
        if (definiteRefusal(created.error)) vmMayExist = false;
        return;
      }
      vm = created.value.id;
      yield* repo.sandboxSeen(id, created.value.id);
      const until = Date.now() + waitMs;
      for (let state = created.value.state; !STARTED.has(state); ) {
        if (FAILED.has(state) || Date.now() >= until) {
          set({ step: "start-vm", outcome: "refused" });
          return;
        }
        yield* Effect.sleep(pollMs);
        const read = yield* ask(() => client.get(created.value.id));
        if (read !== undefined && !read.ok) {
          set(failedStep("start-vm", read.error));
          return;
        }
        if (read !== undefined) state = read.value.state;
      }
      set({ step: "start-vm", outcome: "passed" });
      if (options.afterStep !== undefined) yield* options.afterStep("start-vm");

      // run-command
      const ran = yield* ask(() =>
        client.execute(created.value.id, "true", { timeoutSeconds: 30 }),
      );
      if (ran === undefined || !ran.ok) {
        set(
          ran === undefined
            ? { step: "run-command", outcome: "no-answer" }
            : failedStep("run-command", ran.error),
        );
        return;
      }
      if (ran.value.exitCode !== 0) {
        set({ step: "run-command", outcome: "refused" });
        return;
      }
      set({ step: "run-command", outcome: "passed" });

      // publish-port
      const hosted = yield* ask(() => client.hostControl(created.value.id));
      if (hosted === undefined || !hosted.ok) {
        set(
          hosted === undefined
            ? { step: "publish-port", outcome: "no-answer" }
            : failedStep("publish-port", hosted.error),
        );
        return;
      }
      set({ step: "publish-port", outcome: "passed" });

      // save-snapshot
      yield* repo.saveIssued(id, now());
      snapshotMayExist = true;
      const saved = yield* ask(() => client.saveSnapshot(created.value.id, snapshot));
      if (saved === undefined) {
        set({ step: "save-snapshot", outcome: "no-answer" });
        return;
      }
      if (!saved.ok) {
        set(failedStep("save-snapshot", saved.error));
        return;
      }
      for (let status = saved.value.status; status !== "ready"; ) {
        if (status === "failed" || Date.now() >= until) {
          set({ step: "save-snapshot", outcome: "refused" });
          return;
        }
        yield* Effect.sleep(pollMs);
        const read = yield* ask(() => client.getSnapshot(snapshot));
        if (read !== undefined && read.ok) status = read.value.status;
      }
      set({ step: "save-snapshot", outcome: "passed" });
      if (options.afterStep !== undefined) yield* options.afterStep("save-snapshot");
    });

    let finished: BoatKeyProof | undefined;
    // The cleanup steps run whatever happened above: they are the proof's last two steps and what
    // keeps nothing behind. A store failure in the body still fails the check, after them.
    const finish = Effect.gen(function* () {
      let snapshotLeft = false;
      if (snapshotMayExist) {
        const removed = yield* Effect.promise(() => deleteSnapshot(client, snapshot));
        if (removed.done) {
          yield* repo.snapshotDeleted(id, now());
          set({ step: "delete-snapshot", outcome: "passed" });
        } else {
          snapshotLeft = true;
          set(
            removed.error === undefined
              ? { step: "delete-snapshot", outcome: "no-answer" }
              : failedStep("delete-snapshot", removed.error),
          );
        }
      }
      let vmLeft: string | null = null;
      if (vmMayExist) {
        const located =
          vm === undefined
            ? yield* Effect.promise(() =>
                locateVm(client, {
                  id,
                  account: options.account,
                  createKey,
                  snapshotName: snapshot,
                  startedAt,
                  claimedUntil: startedAt,
                  wallet: options.wallet,
                  createIssuedAt: startedAt,
                  sandboxId: null,
                  saveIssuedAt: null,
                  vmDeletedAt: null,
                  snapshotDeletedAt: null,
                  finishedAt: null,
                  cleanupPending: true,
                  result: null,
                }),
              )
            : { kind: "found" as const, id: vm };
        if (located.kind === "found") {
          if (vm === undefined) yield* repo.sandboxSeen(id, located.id);
          const removed = yield* Effect.promise(() =>
            deleteVm(client, located.id, { pollMs, waitMs }),
          );
          if (removed.done) {
            yield* repo.vmDeleted(id, now());
            set({ step: "delete-vm", outcome: "passed" });
          } else {
            vmLeft = located.id;
            set(
              removed.error === undefined
                ? { step: "delete-vm", outcome: "no-answer" }
                : failedStep("delete-vm", removed.error),
            );
          }
        } else {
          // Not found yet: Boat may still list it later. The sweep looks again.
          vmLeft = "unknown";
          set({ step: "delete-vm", outcome: "no-answer" });
        }
      }
      const ordered = (
        [
          "start-vm",
          "run-command",
          "publish-port",
          "save-snapshot",
          "delete-snapshot",
          "delete-vm",
        ] as const
      ).map((step): BoatKeyProofStep => steps.get(step) ?? { step, outcome: "not-reached" });
      const passed = ordered.every((step) => step.outcome === "passed");
      const proof: BoatKeyProof = {
        proofId: id,
        startedAt: startedAt.toISOString(),
        finishedAt: now().toISOString(),
        outcome: passed ? "passed" : "refused",
        steps: ordered,
        starts,
        leftBehind: {
          vm: vmLeft === "unknown" ? null : vmLeft,
          snapshot: snapshotLeft ? snapshot : null,
          // A VM whose id Boat never answered counts too: its removal is not confirmed.
          removalConfirmed: !snapshotLeft && vmLeft === null,
        },
      };
      const cleanupPending = snapshotLeft || vmLeft !== null;
      yield* repo.finish(id, { at: now(), result: proof, cleanupPending });
      finished = proof;
    });
    yield* body.pipe(Effect.onExit(() => finish));
    if (finished === undefined)
      return yield* Effect.die(new Error("the key check ended unfinished"));
    return { kind: "proven", proof: finished } as const;
  });

/** One check's sweep outcome. */
export interface BoatKeyProofSweepOutcome {
  readonly proofId: string;
  readonly outcome: "settled" | "pending";
}

/**
 * One pass of the sweep: every check whose claim has passed unfinished (its process stopped), or
 * that finished with something left in Boat, has its snapshot deleted by name and its VM deleted
 * by id or found by its label. A check is settled once Boat holds neither; an interrupted one gets
 * its result then (`interrupted`). `clientFor` opens the account's key; `undefined` when it cannot
 * (the account is gone): the check stays pending.
 */
export const sweepBoatKeyProofs = <E>(options: {
  readonly proofs: BoatKeyProofRepoService;
  /**
   * A client for the account's key that names `wallet` on every request (null: none): the wallet
   * the check was recorded in, never the account's current one. Undefined: the check was made
   * before sealant recorded wallets, and the client finds where its VM and snapshot are, recording
   * them unreachable if Boat has them in none of the key's wallets (`StoredAccountApi`).
   */
  readonly clientFor: (
    account: string,
    wallet: string | null | undefined,
  ) => Effect.Effect<BoatKeyProofClient | undefined, E>;
  readonly now?: () => Date;
  readonly pollMs?: number;
  readonly waitMs?: number;
}) =>
  Effect.gen(function* () {
    const now = options.now ?? (() => new Date());
    const repo = options.proofs;
    const outcomes: BoatKeyProofSweepOutcome[] = [];
    for (const record of yield* repo.toSweep(now())) {
      const settled = yield* Effect.gen(function* () {
        const client = yield* options
          .clientFor(record.account, record.wallet)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (client === undefined) return false;
        let snapshotGone = record.saveIssuedAt === null || record.snapshotDeletedAt !== null;
        if (!snapshotGone) {
          const name = Schema.decodeUnknownResult(boatSnapshotNameSchema)(record.snapshotName);
          if (
            Result.isSuccess(name) &&
            (yield* Effect.promise(() => deleteSnapshot(client, name.success))).done
          ) {
            yield* repo.snapshotDeleted(record.id, now());
            snapshotGone = true;
          }
        }
        let vmGone = record.createIssuedAt === null || record.vmDeletedAt !== null;
        if (!vmGone) {
          const located = yield* Effect.promise(() => locateVm(client, record));
          if (located.kind === "found") {
            if (record.sandboxId === null) yield* repo.sandboxSeen(record.id, located.id);
            const removed = yield* Effect.promise(() =>
              deleteVm(client, located.id, {
                pollMs: options.pollMs ?? 2_000,
                waitMs: options.waitMs ?? 60_000,
              }),
            );
            vmGone = removed.done;
          } else if (
            located.kind === "none" &&
            record.createIssuedAt !== null &&
            now().getTime() - record.createIssuedAt.getTime() >= BOAT_KEY_PROOF_LISTING_LAG_MS
          )
            // Long enough after the create that Boat's list would show it: it was never made.
            vmGone = true;
          if (vmGone) yield* repo.vmDeleted(record.id, now());
        }
        if (!snapshotGone || !vmGone) return false;
        const interrupted: BoatKeyProof = {
          proofId: record.id,
          startedAt: record.startedAt.toISOString(),
          finishedAt: now().toISOString(),
          outcome: "interrupted",
          steps: (
            [
              ["start-vm", record.createIssuedAt !== null],
              ["run-command", false],
              ["publish-port", false],
              ["save-snapshot", record.saveIssuedAt !== null],
              ["delete-snapshot", record.saveIssuedAt !== null],
              ["delete-vm", record.createIssuedAt !== null],
            ] as const
          ).map(
            ([step, reached]): BoatKeyProofStep =>
              !reached
                ? { step, outcome: "not-reached" }
                : step === "delete-snapshot" || step === "delete-vm"
                  ? { step, outcome: "passed" }
                  : { step, outcome: "no-answer" },
          ),
          starts: record.createIssuedAt === null ? 0 : 1,
          leftBehind: { vm: null, snapshot: null, removalConfirmed: true },
        };
        yield* repo.settle(record.id, { at: now(), result: interrupted });
        return true;
      }).pipe(Effect.orElseSucceed(() => false));
      outcomes.push({ proofId: record.id, outcome: settled ? "settled" : "pending" });
    }
    return outcomes;
  });
