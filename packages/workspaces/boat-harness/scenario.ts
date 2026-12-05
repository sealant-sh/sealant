/**
 * Scenario vocabulary for the local Boat harness: a project with a `db` resource, a launch driven
 * through `@sealant/sdk` exactly as Mend drives it, observation of sealant's durable rows, and the
 * four checks every scenario ends with.
 */
import { randomBytes } from "node:crypto";
import { stripVTControlCharacters } from "node:util";

import { codex, Sealant, type Workspace, type WorkspaceStatus } from "@sealant/sdk";
import { boatExecutionTargetSchema } from "@sealant/validators";
import { Result, Schema } from "effect";
import { expect } from "vitest";

import { boatTunnelName } from "../src/resources/boat-tunnel.js";
import { describeFailure } from "./failure.js";
import type { FakeBoatEvent, FakeSandbox } from "./fake-boat.js";
import { QueryError, type CaptureSession, type CaptureState, type HarnessStack } from "./stack.js";

export const POSTGRES_IMAGE =
  "postgres:17-alpine@sha256:eee6c6e1b0894fa4fe0075eb054af9fd1cf39a35321c2d4110626cfe506411fb";

export interface Project {
  readonly client: Sealant;
  readonly scope: ReturnType<Sealant["scopes"]["actAs"]>;
}

export const openProject = async (stack: HarnessStack): Promise<Project> => {
  const client = new Sealant({
    baseUrl: stack.apiUrl,
    apiKey: stack.serviceKey,
    ownerUserId: stack.ownerId,
  });
  const scopeId = (await client.scopes.ensure({ key: `mend:harness:project:${stack.runId}` })).id;
  const scope = client.scopes.actAs(scopeId);
  await startDatabase({ client, scope });
  return { client, scope };
};

export const startDatabase = (project: Project) =>
  project.scope.instances.up(
    "db",
    {
      alias: "db",
      worktreeKey: null,
      image: POSTGRES_IMAGE,
      command: null,
      env: { POSTGRES_HOST_AUTH_METHOD: "trust" },
      volumes: [{ name: "data", mountPath: "/var/lib/postgresql/data" }],
      limits: { cpuMillicores: 1000, memoryBytes: 512 * 1024 * 1024 },
      ready: { kind: "exec", argv: ["pg_isready"], user: "postgres" },
      idleStopAfterSeconds: 1800,
    },
    { cause: "person" },
  );

export interface Launch {
  readonly workspace: Workspace;
  readonly capture: CaptureSession;
  readonly runId: string;
  readonly worktreeKey: string;
  readonly startedAt: number;
}

/**
 * The owner's person (Mend ADR 0016): a uid in Mend's range whose passwd entry sealantd makes from
 * the capture owner map, so `workspace.exec(argv, { user })` runs as them and not as root.
 */
export const PERSON = {
  id: "harness-person",
  uid: 40001,
  home: "/home/harness-person",
} as const;
export const MEND_GID = 40000;

export interface LaunchOptions {
  /** Resume an earlier session: the daemon restores its worktree's captures before anything runs. */
  readonly resume?: CaptureSession;
  /** The workspace's own Docker (`tooling.services.docker.enabled`): the image carries the engine. */
  readonly docker?: boolean;
  /** Give the owner's person a passwd entry in the workspace (the capture owner map). */
  readonly person?: boolean;
  /**
   * `"none"`: created never to be linked to project resources (SDK `resources: "none"`). On Boat
   * such a run gets no gateway, tunnel or in-VM resolver. It is not linked to the project.
   */
  readonly resources?: "none";
  /** `false`: create without linking it to the project (link it later, as a scenario needs). */
  readonly link?: boolean;
}

/**
 * Creates a capture-sourced Boat workspace and links it to the project, as a Mend session does
 * (unless it is created without resources, which refuses a link).
 */
export const launch = async (
  stack: HarnessStack,
  project: Project,
  options: LaunchOptions = {},
): Promise<Launch> => {
  const startedAt = Date.now();
  const capture =
    options.resume ?? (await stack.openCapture(`wt_${randomBytes(6).toString("hex")}`));
  if (options.person === true) await project.client.users.bindPerson(stack.ownerId, PERSON);
  const workspace = await project.client.workspaces.create({
    runtime: "boat",
    os: "ubuntu",
    harness: codex(),
    name: `harness-${stack.runId}-${randomBytes(3).toString("hex")}`,
    wait: false,
    ...(options.docker === true ? { services: { docker: true } } : {}),
    ...(options.resources === "none" ? { resources: "none" } : {}),
    source: {
      kind: "capture",
      endpoint: capture.endpoint,
      token: capture.token,
      worktreeId: capture.worktreeId,
      transport: { plaintext: true },
      ...(options.person === true
        ? {
            ownerMap: {
              gid: MEND_GID,
              worktreeUid: PERSON.uid,
              people: [{ id: PERSON.id, uid: PERSON.uid }],
            },
          }
        : {}),
    },
  });
  const worktreeKey = `w-${randomBytes(3).toString("hex")}`;
  if (options.resources !== "none" && options.link !== false)
    await project.scope.workspaces.link(workspace.id, { worktreeKey });
  const runId = await until(
    "the workspace's attempt",
    async () => {
      const [row] = await stack.query(
        `select latest_run_id as run from workspaces where id = '${sqlText(workspace.id)}'`,
      );
      const parsed = Schema.decodeUnknownResult(Schema.Struct({ run: Schema.String }))(row);
      return Result.isSuccess(parsed) ? parsed.success.run : undefined;
    },
    30_000,
  );
  const run = { workspace, capture, runId, worktreeKey, startedAt };
  launched.push(run);
  return run;
};

/**
 * Rows that say where sealant thinks a launch is. Every field is nullable: absent rows read as
 * null.
 */
export const runtimeSchema = Schema.Struct({
  status: Schema.NullOr(Schema.String),
  error_code: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  stop_reason: Schema.NullOr(Schema.String),
  removed: Schema.NullOr(Schema.Boolean),
  allocation: Schema.NullOr(Schema.String),
  sandbox: Schema.NullOr(Schema.String),
  execution: Schema.NullOr(Schema.String),
  tunnel_released: Schema.NullOr(Schema.Boolean),
  has_tunnel: Schema.Boolean,
  pin: Schema.NullOr(Schema.String),
  drain: Schema.NullOr(Schema.String),
  retained: Schema.NullOr(Schema.Boolean),
  /** The owner asked to discard the run's unsaved captures. */
  discard_requested: Schema.optional(Schema.NullOr(Schema.Boolean)),
});
export type RuntimeView = typeof runtimeSchema.Type;

export const sqlText = (value: string) => value.replaceAll("'", "''");

/**
 * How far a run's VM is, read from its `boat_runs` row `b`, in the words these scenarios assert:
 * `deleted` once Boat's own answer that it holds no VM is committed, `deleting` while the first
 * DELETE is claimed or Boat's deletion operation is on record, then held, reserved, issued,
 * allocated and bound. The same reading as `boatRunVmPhase`.
 */
const VM_PHASE = `case
    when b.run_id is null then null
    when b.absent_at is not null then 'deleted'
    when b.deletion_claimed_at is not null or b.deletion_operation_id is not null then 'deleting'
    when b.held_reason is not null then 'held'
    when b.sandbox_id is null then case when b.create_issued_at is null then 'reserved' else 'issued' end
    when b.target is null then 'allocated'
    else 'bound' end`;
/** How far the run's launch is, from the same row: the same reading as `boatRunLaunchPhase`. */
const LAUNCH_PHASE = `case
    when b.run_id is null or (b.exchange_id is null and b.fenced_at is null) then null
    when b.fenced_at is not null then case when b.launch_issued_at is not null then 'held' else 'aborted' end
    when b.launch_accepted_at is not null then 'running'
    when b.launch_issued_at is not null then 'issued'
    when b.admission_operation_id is not null then 'installed'
    when b.sealed_control is not null then 'control'
    else 'exchange' end`;

export const runtimeView = async (
  stack: Pick<HarnessStack, "query">,
  runId: string,
): Promise<RuntimeView> => {
  const id = sqlText(runId);
  const [row] = await stack.query(`
    select r.status, r.error_code, left(r.error_message, 2000) as error, r.stop_reason,
           r.removed_at is not null as removed,
           ${VM_PHASE} as allocation, b.sandbox_id as sandbox,
           ${LAUNCH_PHASE} as execution,
           t.released_at is not null as tunnel_released, t.runtime_instance_id is not null as has_tunnel,
           c.state as pin,
           d.state as drain, d.retained_at is not null as retained,
           d.discard_requested_at is not null as discard_requested
      from (select '${id}'::text as run_id) k
      left join workspace_runtime_instances r on r.run_id = k.run_id
      left join boat_runs b on b.run_id = k.run_id
      left join boat_tunnels t on t.runtime_instance_id = k.run_id
      left join native_publication_consumers c on c.run_id = k.run_id
      left join workspace_capture_drains d on d.run_id = k.run_id`);
  return Schema.decodeUnknownSync(runtimeSchema)(row);
};

export const until = async <T>(
  what: string,
  probe: () => Promise<T | undefined>,
  timeoutMs: number,
  intervalMs = 1000,
): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      if (error instanceof QueryError) throw error;
      last = error;
    }
    if (Date.now() > deadline)
      throw new Error(
        `timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${what}` +
          (last === undefined ? "" : `; last error: ${describeFailure(last)}`),
      );
    await new Promise((done) => setTimeout(done, intervalMs));
  }
};

const LIVE_STATUSES: ReadonlySet<WorkspaceStatus> = new Set(["queued", "running", "ready"]);

/**
 * Waits for a launch to stop moving: ready, or sealant has recorded a terminal runtime or attempt.
 * Returns which, with the runtime view at that moment.
 */
export const awaitOutcome = async (
  stack: HarnessStack,
  run: Launch,
  timeoutMs: number,
): Promise<{
  readonly status: WorkspaceStatus;
  readonly view: RuntimeView;
  readonly at: number;
}> =>
  until(
    "a ready or terminal launch",
    async () => {
      const status = await run.workspace.status();
      const view = await runtimeView(stack, run.runId);
      const terminal =
        view.status === "failed" ||
        view.status === "stopped" ||
        view.error_code !== null ||
        !LIVE_STATUSES.has(status);
      return status === "ready" || terminal ? { status, view, at: Date.now() } : undefined;
    },
    timeoutMs,
    2000,
  );

export interface SettleExpectation {
  /** The cause sealant must record on the runtime row (error code or message). */
  readonly cause?: RegExp;
  /** The public statuses that count as terminal for this scenario. */
  readonly terminal?: readonly WorkspaceStatus[];
}

export interface Settled {
  readonly status: WorkspaceStatus;
  readonly view: RuntimeView;
}

/**
 * The checks a scenario's own step makes, which a known defect's marker may excuse:
 * 1. the runtime row carries the exact cause;
 * 2. Mend sees a terminal workspace within 60 s of `since`.
 * Leaks are never excusable: `assertReleased` checks them after every scenario, marker or not.
 */
export const assertSettled = async (
  stack: HarnessStack,
  run: Launch,
  since: number,
  expectation: SettleExpectation = {},
): Promise<Settled> => {
  const terminal = new Set(expectation.terminal ?? ["stopped", "failed"]);
  const remaining = () => Math.max(1000, since + 60_000 - Date.now());
  const evidence = async () =>
    `runtime ${JSON.stringify(await runtimeView(stack, run.runId))}; guest: ${await guestEvidence(stack, run.runId)}; proxy: ${proxyEvidence(stack, run.runId)}`;
  // The cause first: it names the earliest defect, before anything downstream of it.
  const view = await runtimeView(stack, run.runId);
  if (
    expectation.cause !== undefined &&
    !expectation.cause.test(`${view.error_code} ${view.error}`)
  )
    throw new Error(
      `runtime cause ${JSON.stringify(view.error_code)} ${JSON.stringify(view.error)} does not match ${expectation.cause}; ${await evidence()}`,
    );
  const status = await until(
    "Mend to see a terminal workspace (stopped or failed, never retained) within 60 s",
    async () => {
      const value = await run.workspace.status();
      return terminal.has(value) ? value : undefined;
    },
    remaining(),
    500,
  ).catch(async (error: unknown) => {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}; public status ${await run.workspace.status()}; ${await evidence()}`,
    );
  });
  const asked = stopsAskedAt.get(run.runId);
  if (asked !== undefined)
    process.stderr.write(
      `[boat-harness] stop latency · ${expect.getState().currentTestName ?? "?"} · run ${run.runId}: ${status} ${((Date.now() - asked) / 1000).toFixed(1)} s after the Stop\n`,
    );
  return { status, view };
};

/** Every launch a scenario made, so the release checks can follow it whatever the scenario did. */
const launched: Launch[] = [];

/** The launches made since the last call. */
export const takeLaunched = (): Launch[] => launched.splice(0);

const TERMINAL: ReadonlySet<WorkspaceStatus> = new Set(["stopped", "failed"]);

/**
 * Nothing is left behind, eventually: the workspace is terminal, and the tunnel slot, publication pin,
 * VM and gateway are released. A launch sealant keeps (`retained`) gets the owner's discard after a
 * minute, as Mend would give it, and must then release too. No marker excuses a failure here.
 */
/** What the release checks read of the stack: its database, Docker objects and the fake Boat. */
export type ReleaseStack = Pick<HarnessStack, "query" | "ownedObjects"> & {
  readonly boat: {
    readonly sandboxes: ReadonlyMap<string, Pick<FakeSandbox, "id" | "labels">>;
    readonly events: readonly FakeBoatEvent[];
    readonly liveSandboxes: () => ReadonlyArray<Pick<FakeSandbox, "id" | "labels" | "state">>;
  };
};

/** What the release checks read of a launch. */
export type ReleaseRun = Pick<Launch, "runId" | "startedAt"> & {
  readonly workspace: {
    readonly status: () => Promise<WorkspaceStatus>;
    readonly stop: (options?: { readonly discardUnsaved?: boolean }) => Promise<unknown>;
  };
  readonly capture: { readonly state: () => Promise<Pick<CaptureState, "registers">> };
};

export const assertReleased = async (
  stack: ReleaseStack,
  run: ReleaseRun,
  options: {
    /** Give the owner's discard after a minute; false for a scenario's own release step. */
    readonly discard?: boolean;
    /** The scenario body already failed: a discard is cleanup for the next scenario. */
    readonly bodyFailed?: boolean;
  } = {},
): Promise<void> => {
  const started = Date.now();
  let discarded: { readonly status: string; readonly problems: readonly string[] } | undefined;
  let last = { status: "", problems: [""] };
  for (;;) {
    const status = await run.workspace.status();
    const problems = await leftovers(stack, run, await runtimeView(stack, run.runId));
    last = { status, problems };
    if (TERMINAL.has(status) && problems.length === 0) {
      const checked = await assertInvariants(stack, run, { discarded: discarded !== undefined });
      if (cleanStops.has(run.runId) && checked.final === "skipped")
        throw new Error(
          `invariant not checked (no marker excuses this): run ${run.runId} was stopped cleanly by its scenario, but its FINAL check was skipped: ${checked.reason}`,
        );
      // A passing scenario whose launch needed the owner's discard to release left it behind.
      if (discarded !== undefined && options.bodyFailed !== true)
        throw new Error(
          `left behind (no marker excuses this): run ${run.runId} released only after the owner's discard; 60 s after the scenario it was ${discarded.status} with ${discarded.problems.join("; ") || "nothing else"}`,
        );
      return;
    }
    if (options.discard !== false && discarded === undefined && Date.now() - started > 60_000) {
      discarded = { status, problems };
      process.stderr.write(
        `[boat-harness] owner discard for run ${run.runId}: ${status}; ${problems.join("; ") || "nothing else"}${options.bodyFailed === true ? " (the scenario already failed)" : ""}\n`,
      );
      await run.workspace.stop({ discardUnsaved: true }).catch(() => undefined);
    }
    if (Date.now() - started > 5 * 60_000)
      throw new Error(
        `left behind (no marker excuses this): public status ${last.status}${discarded === undefined ? "" : " after an owner discard"}; ${last.problems.join("; ") || "nothing else"}; runtime ${JSON.stringify(await runtimeView(stack, run.runId))}`,
      );
    await new Promise((done) => setTimeout(done, 3000));
  }
};

/** Whether the FINAL invariant ran for a launch, or why it did not apply. */
export type FinalCheck =
  | { readonly final: "checked" }
  | { readonly final: "skipped"; readonly reason: string };

/** Launches a scenario stopped itself after they were ready: their FINAL check must run. */
const cleanStops = new Set<string>();

/**
 * The owner's Stop of a ready launch. `assertReleased` then fails if the FINAL invariant did not
 * run for it, so a change to who writes the stop columns cannot make the check skip silently.
 */
export const cleanStop = async (
  run: Pick<Launch, "runId"> & { readonly workspace: Pick<ReleaseRun["workspace"], "stop"> },
): Promise<void> => {
  requireFinal(run.runId);
  stopsAskedAt.set(run.runId, Date.now());
  await run.workspace.stop();
};

/**
 * A run whose FINAL the invariant must check, like a clean Stop's, though it was stopped some
 * other way (a stop kept it, and a later pass is to complete its FINAL).
 */
export const requireFinal = (runId: string): void => {
  cleanStops.add(runId);
};

/** When each clean Stop was asked for, by run: `assertSettled` reports the Stop's latency from it. */
const stopsAskedAt = new Map<string, number>();

/** What the invariants read of the stack: its database and the fake Boat's VMs and events. */
type InvariantStack = Pick<HarnessStack, "query"> & {
  readonly boat: {
    readonly sandboxes: ReadonlyMap<string, Pick<FakeSandbox, "id" | "labels">>;
    readonly events: readonly FakeBoatEvent[];
  };
};

/** What the invariants read of a launch. */
type InvariantRun = Pick<Launch, "runId" | "startedAt"> & {
  readonly capture: { readonly state: () => Promise<Pick<CaptureState, "registers">> };
};

/**
 * What no Boat change may break, checked for every launch after every scenario (no marker excuses
 * them):
 * 1. never two VMs for one run, whatever failed or was retried;
 * 2. a Stop that ended cleanly (the owner's Stop, no error, no discard) captured its FINAL before
 *    the fake Boat was asked to delete the VM: sealant recorded the FINAL drain complete before the
 *    delete, and the capture channel answered that FINAL's head (if it names one) before it too.
 */
export const assertInvariants = async (
  stack: InvariantStack,
  run: InvariantRun,
  options: { readonly discarded: boolean },
): Promise<FinalCheck> => {
  const vms = [...stack.boat.sandboxes.values()].filter(
    (sandbox) => sandbox.labels["sealant-run"] === run.runId,
  );
  if (vms.length > 1)
    throw new Error(
      `invariant broken (no marker excuses this): run ${run.runId} had ${vms.length} VMs (${vms.map((vm) => vm.id).join(", ")}); a run has at most one`,
    );
  const view = await runtimeView(stack, run.runId);
  if (options.discarded) return { final: "skipped", reason: "released by the owner's discard" };
  // The owner asked to discard the run's unsaved work: it need not have a FINAL. One it has, captured
  // before the delete (the discard came after a complete FINAL), is still checked.
  if (view.discard_requested === true || view.drain === "discarded") {
    const final = await assertFinalBeforeDelete(stack, run, "was discarded").catch(
      () => "no-final",
    );
    return final === "checked"
      ? { final: "checked" }
      : { final: "skipped", reason: "the owner discarded its unsaved work" };
  }
  if (view.stop_reason !== "user")
    return { final: "skipped", reason: `stop_reason ${JSON.stringify(view.stop_reason)}` };
  if (view.error_code !== null)
    return { final: "skipped", reason: `error_code ${JSON.stringify(view.error_code)}` };
  const checked = await assertFinalBeforeDelete(stack, run, "was stopped cleanly");
  return checked === "checked"
    ? { final: "checked" }
    : { final: "skipped", reason: "Boat was never asked to delete its VM" };
};

/**
 * A run's FINAL was captured before the fake Boat was first asked to delete one of its VMs: sealant
 * recorded the FINAL drain complete before the delete, and the capture channel answered that
 * FINAL's head (if it names one) before it too. `no-delete` if Boat was never asked; throws, naming
 * `how` the run ended, otherwise.
 */
export const assertFinalBeforeDelete = async (
  stack: InvariantStack,
  run: InvariantRun,
  how: string,
): Promise<"checked" | "no-delete"> => {
  const ids = new Set(
    [...stack.boat.sandboxes.values()]
      .filter((sandbox) => sandbox.labels["sealant-run"] === run.runId)
      .map((vm) => vm.id),
  );
  const deletedAt = stack.boat.events.find(
    (event) => event.kind === "delete" && ids.has(event.sandboxId ?? ""),
  )?.at;
  if (deletedAt === undefined) return "no-delete";
  // sealant recorded the FINAL drain complete before it asked Boat to delete; when that FINAL names
  // a head, the channel answered that register before the delete too. Heads only grow on a session,
  // so the number also covers a head a resumed run restored and left unchanged (no new register).
  // The harness channel names no executor, so the daemon sends no `final_seal` to match instead.
  const [drain] = await stack.query(
    `select last_status->>'complete' as complete, (last_status->>'headN')::int as head_n, last_status_at from workspace_capture_drains where run_id = '${sqlText(run.runId)}'`,
  );
  const status = Schema.decodeUnknownSync(
    Schema.optional(
      Schema.Struct({
        complete: Schema.NullOr(Schema.String),
        head_n: Schema.NullOr(Schema.Finite),
        last_status_at: Schema.NullOr(Schema.String),
      }),
    ),
  )(drain);
  const registers = (await run.capture.state()).registers;
  const completeBeforeDelete =
    status?.complete === "true" &&
    status.last_status_at !== null &&
    Date.parse(status.last_status_at) <= deletedAt;
  const headBeforeDelete =
    status?.head_n === null ||
    registers.some((register) => register.n === status?.head_n && register.at <= deletedAt);
  if (!completeBeforeDelete || !headBeforeDelete)
    throw new Error(
      `invariant broken (no marker excuses this): run ${run.runId} ${how}, but no FINAL was captured before Boat was asked to delete ${[...ids].join(", ")} at ${new Date(deletedAt).toISOString()}; sealant's drain ${JSON.stringify(status ?? null)}; registers ${JSON.stringify(registers.filter((register) => register.at >= run.startedAt))}`,
    );
  return "checked";
};

/** The guest's answers through the hosted proxy for a run's VMs, newest last. */
export const proxyEvidence = (stack: HarnessStack, runId: string): string => {
  const vms = new Set(
    [...stack.boat.sandboxes.values()]
      .filter((sandbox) => sandbox.labels["sealant-run"] === runId)
      .map((sandbox) => sandbox.id),
  );
  const answers = stack.boat.events
    .filter((event) => event.kind === "proxy" && vms.has(event.sandboxId ?? ""))
    .map((event) => event.detail ?? "");
  const notable = answers.filter((answer) => !answer.endsWith(" 200"));
  return notable.length === 0
    ? `${answers.length} answers, all 200`
    : [...new Set(notable)].slice(-6).join(" | ");
};

/** sealant's name for a run's gateway container and networks, once the run has a bound target. */
/** The name sealant gives a run's gateway container (and the prefix of its networks). */
export const gatewayName = async (
  stack: Pick<HarnessStack, "query">,
  runId: string,
): Promise<string | undefined> => {
  const [row] = await stack.query(
    `select target from boat_runs where run_id = '${sqlText(runId)}'`,
  );
  const target = Schema.decodeUnknownResult(boatExecutionTargetSchema)(
    Result.getOrUndefined(
      Schema.decodeUnknownResult(Schema.Struct({ target: Schema.Unknown }))(row),
    )?.target,
  );
  return Result.isSuccess(target) ? boatTunnelName(target.success) : undefined;
};

export const leftovers = async (
  stack: ReleaseStack,
  run: Pick<Launch, "runId">,
  view: RuntimeView,
): Promise<string[]> => {
  const problems: string[] = [];
  if (view.has_tunnel && view.tunnel_released !== true) problems.push("tunnel slot still reserved");
  if (view.pin !== null && view.pin !== "released") problems.push(`publication pin ${view.pin}`);
  const vms = stack.boat
    .liveSandboxes()
    .filter((sandbox) => sandbox.labels["sealant-run"] === run.runId);
  if (vms.length > 0) problems.push(`live VM ${vms.map((vm) => `${vm.id}:${vm.state}`).join(",")}`);
  // Only this run's gateway: another launch sealant rightly retains keeps its own.
  const gateway = await gatewayName(stack, run.runId);
  if (gateway !== undefined) {
    const owned = await stack.ownedObjects();
    const objects = [...owned.containers, ...owned.networks].filter((name) =>
      name.startsWith(gateway),
    );
    if (objects.length > 0) problems.push(`gateway objects ${objects.join(",")}`);
  }
  return problems;
};

/** Guest log lines that name a cause sealant's runtime row may have erased. */
const GUEST_SIGNALS =
  /plan\.get failed|boot preparation failed|Refusal|refused|not closed|exited|failed|bind-[a-z-]+|recover-[a-z-]+|docker policy|Traceback|ERROR|error/;

/** Distinct guest journal lines for a run's live VM that look like a cause. */
export const guestEvidence = async (stack: HarnessStack, runId: string): Promise<string> => {
  const vm = stack.boat.liveSandboxes().find((sandbox) => sandbox.labels["sealant-run"] === runId);
  if (vm === undefined) return "no live VM";
  // The agent's unit, and sealantd's own output inside it (the agent logs what it starts).
  const journal = await stack.boat
    .guestRoot(vm.id, "journalctl --no-pager -o cat -u 'sealant*'")
    .catch((error: unknown) => String(error));
  const lines = [
    ...new Set(
      journal
        .split("\n")
        // sealantd colours its log lines; drop the escapes and the timestamp so lines dedupe.
        .map((line) => stripVTControlCharacters(line).replace(/^\S+Z\s+/, ""))
        .filter((line) => GUEST_SIGNALS.test(line))
        .map((line) => line.slice(0, 300)),
    ),
  ];
  return lines.length === 0 ? "no guest error lines" : lines.slice(-6).join(" | ");
};
