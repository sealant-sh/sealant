import type { RunExecDispatchInput } from "@sealant/db";
import {
  createJobQueueService,
  defineJobQueue,
  getJobQueueSingleton,
  jobQueueSchemaName,
  type JobQueueConsumerMessage,
} from "@sealant/jobs";
/**
 * The workspace RUN-EXEC pipeline: executing a harness, exec or dotfiles run server-side. The API
 * creates the run with its dispatch (`run_exec_dispatches`, @sealant/db) in one transaction, then
 * wakes a worker on the dispatch queue with the run's id alone. The worker claims the dispatch,
 * which starts the run, execs in the workspace, ingests telemetry and marks the run terminal. A
 * lost wake-up loses nothing: the worker's reaper wakes an unclaimed dispatch again.
 *
 * The two older queues (`workspace-run-exec`, `-as-user`) carried the whole command. Nothing
 * publishes to them now; a worker still drains what an older API published there during a rolling
 * deploy.
 */
import type { TraceCarrier } from "@sealant/observability";

import { processUserProblem } from "../runtime/process-user.js";

export const runExecQueueName = "workspace-run-exec";
export const runExecDeadLetterQueueName = "workspace-run-exec.dlq";

export const runExecRequestedMessageKind = "workspace.run-exec.requested";

/**
 * An exec run whose commands run as a person's Linux user travels on its OWN queue, with its own
 * kind, never on `workspace-run-exec`: a worker from before `user` neither consumes this queue nor
 * parses this kind (its parser refuses any other kind), so during a rolling upgrade an old worker
 * can never take the run and start the person's commands as root. The run waits for a worker that
 * knows it. The legacy queue's parser refuses a message that names a user.
 */
export const runExecAsUserQueueName = "workspace-run-exec-as-user";
export const runExecAsUserDeadLetterQueueName = "workspace-run-exec-as-user.dlq";
export const runExecAsUserRequestedMessageKind = "workspace.run-exec-as-user.requested";

/** The queue that wakes a worker for a dispatched run; its message is the run's id alone. */
export const runExecDispatchQueueName = "workspace-run-exec-dispatch";
export const runExecDispatchMessageKind = "workspace.run-exec.dispatch";

/** The dispatch kinds this worker reads: a dispatch of any other kind is left for one that does. */
export const runExecDispatchKinds: readonly string[] = [
  runExecRequestedMessageKind,
  runExecAsUserRequestedMessageKind,
];

/**
 * One invocation the worker execs in the workspace. Its arguments live in the run's dispatch only
 * until the worker claims it, and the run record keeps their count and lengths, never the
 * arguments themselves (`withholdProcessArgs` in @sealant/telemetry).
 */
export interface RunExecCommand {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd?: string;
}

/**
 * A person's dotfiles applied as their user (`dotfiles.apply`). The archives are already staged in
 * the executor by the API (`archiveDir`, root's only): no file's bytes ride the job, and a
 * repository is cloned with no credential.
 */
export interface RunDotfilesApply {
  /** The Linux user (a login name or a decimal uid); never root. */
  readonly user: string;
  /** The user's passwd home, as the API checked it. */
  readonly home: string;
  readonly archiveDir?: string;
  readonly repository?: {
    readonly url: string;
    readonly reference?: string;
    readonly manager?: "auto" | "chezmoi" | "stow" | "copy";
    readonly bootstrap: boolean;
    readonly bootstrapCommand?: string;
  };
}

/**
 * Exactly one of the three framings is set:
 *
 * - `command` — HARNESS framing: one invocation; a nonzero exit marks the run failed.
 * - `commands` — EXEC (check-run) framing: an ordered list; every command executes regardless of
 *   exit codes (exit codes are check DATA), and the run completes iff all of them executed and were
 *   recorded. See `execWorkspaceRequestSchema` in @sealant/api-contracts for the full semantics.
 * - `dotfiles` — DOTFILES framing: `dotfiles.apply` as the user, then the bootstrap's process
 *   recorded to its exit; the run completes iff the files were applied and the bootstrap (if any)
 *   ended, with its exit code. See `applyWorkspaceDotfilesRequestSchema`.
 */
export interface RunExecRequestedMessage {
  readonly kind: typeof runExecRequestedMessageKind | typeof runExecAsUserRequestedMessageKind;
  readonly runId: string;
  readonly command?: RunExecCommand;
  readonly commands?: readonly RunExecCommand[];
  readonly dotfiles?: RunDotfilesApply;
  /**
   * EXEC framing on the as-user queue only: every command runs as this Linux user (a login name or
   * a decimal uid), which the API checked against the executor (`exec.user`, Mend's uid range)
   * before it queued the run.
   */
  readonly user?: string;
  /** With `user`: the executor (its launch run id) the API checked the user against. */
  readonly checkedExecutorRunId?: string;
}

/**
 * A harness run is one long-lived exec (an agent session can run for hours), so the active window
 * is a day; the run row itself is what a lost delivery is reconciled against.
 */
export const runExecQueue = defineJobQueue(runExecQueueName, {
  activeTimeoutSeconds: 24 * 60 * 60,
});

/** The as-user queue: the same window (see `runExecAsUserQueueName`). */
export const runExecAsUserQueue = defineJobQueue(runExecAsUserQueueName, {
  activeTimeoutSeconds: 24 * 60 * 60,
});

/**
 * The dispatch queue: a delivery executes its run, so the same window. One wake-up per run waits at
 * a time (`collapseWaiting`, keyed by the run): the reaper's wake-up of a dispatch whose first one
 * still waits in a backlog is dropped.
 */
export const runExecDispatchQueue = defineJobQueue(runExecDispatchQueueName, {
  activeTimeoutSeconds: 24 * 60 * 60,
  collapseWaiting: true,
});

/** A wake-up: the dispatched run to claim. */
export interface RunExecWakeUpMessage {
  readonly kind: typeof runExecDispatchMessageKind;
  readonly runId: string;
}

export const parseRunExecWakeUpMessage = (input: unknown): RunExecWakeUpMessage => {
  if (!isRecord(input) || input["kind"] !== runExecDispatchMessageKind) {
    throw new Error("Invalid run-exec wake-up: unexpected kind.");
  }
  const runId = optionalString(input["runId"], "runId");
  if (runId === undefined) throw new Error("Invalid run-exec wake-up: missing runId.");
  return { kind: runExecDispatchMessageKind, runId };
};

const parseCommand = (command: unknown, label: string): RunExecCommand => {
  if (
    !isRecord(command) ||
    typeof command.executable !== "string" ||
    command.executable.length === 0 ||
    !Array.isArray(command.args)
  ) {
    throw new Error(`Invalid run-exec message: missing/invalid ${label}.`);
  }
  return {
    executable: command.executable,
    args: command.args.map((arg) => String(arg)),
    ...(typeof command.cwd === "string" ? { cwd: command.cwd } : {}),
  };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Secret env never rides a queue: a process that needs it runs in its request (`executeExecRun` in
 * @sealant/telemetry). A message naming `secretEnv`, on itself or any command and even empty, is
 * refused before it is published and again when a worker takes it, naming where, never a value.
 */
const refuseSecretEnv = (input: Record<string, unknown>, label: string) => {
  const commands: unknown[] = Array.isArray(input["commands"]) ? input["commands"] : [];
  const places: Array<readonly [string, unknown]> = [
    ["it", input],
    ["its command", input["command"]],
    ...commands.map((command, index) => [`commands[${index}]`, command] as const),
  ];
  for (const [where, value] of places) {
    if (isRecord(value) && Object.hasOwn(value, "secretEnv")) {
      throw new Error(`${label}: ${where} names secretEnv, which is never queued.`);
    }
  }
};

const optionalString = (value: unknown, label: string): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Invalid run-exec message: ${label} must be a non-empty string.`);
  }
  return value;
};

const MANAGERS = ["auto", "chezmoi", "stow", "copy"] as const;

/** A process user as the queue carries it: never root, and never anything but a name or a uid. */
const parseProcessUser = (value: unknown): string | undefined => {
  const user = optionalString(value, "user");
  if (user === undefined) return undefined;
  const problem = processUserProblem(user);
  if (problem !== undefined) {
    throw new Error(`Invalid run-exec message: user '${user}' is refused (${problem.detail}).`);
  }
  return user;
};

const parseDotfiles = (input: unknown): RunDotfilesApply => {
  if (!isRecord(input)) {
    throw new Error("Invalid run-exec message: dotfiles must be an object.");
  }
  const user = optionalString(input["user"], "dotfiles.user");
  const home = optionalString(input["home"], "dotfiles.home");
  if (user === undefined || home === undefined) {
    throw new Error("Invalid run-exec message: dotfiles names a user and a home.");
  }
  const archiveDir = optionalString(input["archiveDir"], "dotfiles.archiveDir");
  const repository = input["repository"];
  let parsedRepository: RunDotfilesApply["repository"];
  if (repository !== undefined) {
    if (!isRecord(repository)) {
      throw new Error("Invalid run-exec message: dotfiles.repository must be an object.");
    }
    const url = optionalString(repository["url"], "dotfiles.repository.url");
    if (url === undefined) {
      throw new Error("Invalid run-exec message: dotfiles.repository names a url.");
    }
    const manager = repository["manager"];
    const known = MANAGERS.find((candidate) => candidate === manager);
    if (manager !== undefined && known === undefined) {
      throw new Error("Invalid run-exec message: dotfiles.repository.manager is unknown.");
    }
    const reference = optionalString(repository["reference"], "dotfiles.repository.reference");
    const bootstrapCommand = optionalString(
      repository["bootstrapCommand"],
      "dotfiles.repository.bootstrapCommand",
    );
    parsedRepository = {
      url,
      ...(reference === undefined ? {} : { reference }),
      ...(known === undefined ? {} : { manager: known }),
      bootstrap: repository["bootstrap"] !== false,
      ...(bootstrapCommand === undefined ? {} : { bootstrapCommand }),
    };
  }
  if (archiveDir === undefined && parsedRepository === undefined) {
    throw new Error(
      "Invalid run-exec message: dotfiles names a repository or an archive directory.",
    );
  }
  return {
    user,
    home,
    ...(archiveDir === undefined ? {} : { archiveDir }),
    ...(parsedRepository === undefined ? {} : { repository: parsedRepository }),
  };
};

export const parseRunExecRequestedMessage = (input: unknown): RunExecRequestedMessage => {
  if (!isRecord(input)) {
    throw new Error("Invalid run-exec message: not an object.");
  }
  const obj = input;
  refuseSecretEnv(obj, "Invalid run-exec message");
  if (obj.kind !== runExecRequestedMessageKind) {
    throw new Error(`Invalid run-exec message: unexpected kind ${String(obj.kind)}.`);
  }
  if (typeof obj.runId !== "string" || obj.runId.length === 0) {
    throw new Error("Invalid run-exec message: missing runId.");
  }
  // A person's run never rides this queue: refused, never run as the workspace's own user.
  if (obj.user !== undefined || obj.checkedExecutorRunId !== undefined) {
    throw new Error(
      `Invalid run-exec message: a run as a user travels on ${runExecAsUserQueueName}, never here.`,
    );
  }
  if (obj.dotfiles !== undefined) {
    return {
      kind: runExecRequestedMessageKind,
      runId: obj.runId,
      dotfiles: parseDotfiles(obj.dotfiles),
    };
  }
  if (obj.commands !== undefined) {
    if (!Array.isArray(obj.commands) || obj.commands.length === 0) {
      throw new Error("Invalid run-exec message: commands must be a non-empty array.");
    }
    return {
      kind: runExecRequestedMessageKind,
      runId: obj.runId,
      commands: obj.commands.map((entry, index) => parseCommand(entry, `commands[${index}]`)),
    };
  }
  return {
    kind: runExecRequestedMessageKind,
    runId: obj.runId,
    command: parseCommand(obj.command, "command"),
  };
};

/**
 * Parses an as-user exec message (`runExecAsUserQueue`): the exec framing, a user that is a name or
 * a uid in Mend's range and never root, and the executor the API checked it against.
 */
export const parseRunExecAsUserRequestedMessage = (input: unknown): RunExecRequestedMessage => {
  if (!isRecord(input)) {
    throw new Error("Invalid run-exec-as-user message: not an object.");
  }
  refuseSecretEnv(input, "Invalid run-exec-as-user message");
  if (input["kind"] !== runExecAsUserRequestedMessageKind) {
    throw new Error(`Invalid run-exec-as-user message: unexpected kind ${String(input["kind"])}.`);
  }
  const runId = optionalString(input["runId"], "runId");
  const user = parseProcessUser(input["user"]);
  const checkedExecutorRunId = optionalString(
    input["checkedExecutorRunId"],
    "checkedExecutorRunId",
  );
  const commands = input["commands"];
  if (runId === undefined || user === undefined || checkedExecutorRunId === undefined) {
    throw new Error(
      "Invalid run-exec-as-user message: it names a runId, a user and the executor checked.",
    );
  }
  if (!Array.isArray(commands) || commands.length === 0) {
    throw new Error("Invalid run-exec-as-user message: commands must be a non-empty array.");
  }
  if (input["command"] !== undefined || input["dotfiles"] !== undefined) {
    throw new Error("Invalid run-exec-as-user message: only the exec framing runs as a user.");
  }
  return {
    kind: runExecAsUserRequestedMessageKind,
    runId,
    commands: commands.map((entry, index) => parseCommand(entry, `commands[${index}]`)),
    user,
    checkedExecutorRunId,
  };
};

/** What a run-exec request publishes: one framing; with `user`, the exec framing. */
export interface RunExecRequestInput {
  readonly runId: string;
  readonly command?: RunExecCommand;
  readonly commands?: readonly RunExecCommand[];
  readonly dotfiles?: RunDotfilesApply;
  /** EXEC framing only: the Linux user every command runs as (on the as-user queue). */
  readonly user?: string;
  /** With `user`: the executor the API checked the user against. */
  readonly checkedExecutorRunId?: string;
}

/**
 * The queue a request goes on and its message: a run as a user on the as-user queue with its own
 * kind, every other run on the legacy queue, as before.
 */
export const runExecRequestEnvelope = (
  input: RunExecRequestInput,
): { readonly queue: typeof runExecQueue; readonly message: RunExecRequestedMessage } => {
  refuseSecretEnv({ ...input }, "A run-exec request");
  if (input.user !== undefined) {
    if (input.commands === undefined || input.checkedExecutorRunId === undefined) {
      throw new Error("Only the exec framing (`commands`) runs as a user, on a checked executor.");
    }
    return {
      queue: runExecAsUserQueue,
      message: {
        kind: runExecAsUserRequestedMessageKind,
        runId: input.runId,
        commands: input.commands,
        user: input.user,
        checkedExecutorRunId: input.checkedExecutorRunId,
      },
    };
  }
  const framings = [input.command, input.commands, input.dotfiles].filter(
    (framing) => framing !== undefined,
  );
  if (framings.length !== 1) {
    throw new Error(
      "A run-exec request carries exactly one of `command`, `commands` or `dotfiles`.",
    );
  }
  return {
    queue: runExecQueue,
    message: {
      kind: runExecRequestedMessageKind,
      runId: input.runId,
      ...(input.command === undefined ? {} : { command: input.command }),
      ...(input.commands === undefined ? {} : { commands: input.commands }),
      ...(input.dotfiles === undefined ? {} : { dotfiles: input.dotfiles }),
    },
  };
};

/**
 * A run's dispatch, as `RunRepo.createRun` writes it with the run: the message a worker parses at
 * its claim, checked as a queued message was (one framing, no secret env).
 */
export const runExecDispatchOf = (
  input: RunExecRequestInput,
  /** The creating request's trace, which the run's execution continues. */
  trace?: TraceCarrier,
): RunExecDispatchInput => {
  const { message } = runExecRequestEnvelope(input);
  return {
    kind: message.kind,
    payload: message,
    ...(trace === undefined ? {} : { trace }),
  };
};

/** A claimed dispatch's payload, parsed by its kind as a queued message of that kind is. */
export const parseRunExecDispatchPayload = (
  kind: string,
  payload: unknown,
): RunExecRequestedMessage =>
  kind === runExecAsUserRequestedMessageKind
    ? parseRunExecAsUserRequestedMessage(payload)
    : parseRunExecRequestedMessage(payload);

/**
 * Wakes a worker for a run whose dispatch is committed. A wake-up that is lost (a failed publish,
 * an API that stopped first) loses nothing: the worker's reaper wakes the dispatch again.
 */
export const publishRunExecWakeUp = async (
  databaseUrl: string,
  runId: string,
  trace?: TraceCarrier,
): Promise<void> => {
  const message: RunExecWakeUpMessage = { kind: runExecDispatchMessageKind, runId };
  await createJobQueueService(databaseUrl).publishJson({
    queue: runExecDispatchQueue,
    message,
    collapseKey: runId,
    trace,
  });
};

export type RunExecConsumerMessage = JobQueueConsumerMessage<RunExecRequestedMessage>;

export interface ConsumeRunExecJobsOptions {
  readonly databaseUrl: string;
  readonly concurrency?: number;
  /** A wake-up for a dispatched run. Throwing fails the delivery; the dispatch stays as it is. */
  readonly onWakeUp: (message: JobQueueConsumerMessage<RunExecWakeUpMessage>) => Promise<void>;
  /**
   * A whole command an older API queued (the legacy queues). Throwing fails the delivery
   * (dead-lettered, never retried).
   */
  readonly onMessage: (message: RunExecConsumerMessage) => Promise<void>;
}

/**
 * A counting limit shared by callers: at most `permits` tasks run at once, the rest wait in order.
 * Both run-exec queues run under one, so the second queue does not add to how many runs a worker
 * executes at once.
 */
export const sharedConcurrencyLimit = (permits: number) => {
  if (!Number.isInteger(permits) || permits < 1) {
    throw new Error("A concurrency limit is a positive integer.");
  }
  let free = permits;
  const waiting: Array<() => void> = [];
  return async <A>(task: () => Promise<A>): Promise<A> => {
    if (free > 0) {
      free -= 1;
    } else {
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next === undefined) free += 1;
      else next();
    }
  };
};

/**
 * Consumes the dispatch queue and both older run-exec queues under ONE concurrency limit:
 * `concurrency` runs at once across them. Each queue may take up to that many jobs; a job taken
 * while the limit is full waits its turn here, before its run is claimed, so a run starts only when
 * it has a slot.
 */
export const consumeRunExecJobs = async (options: ConsumeRunExecJobsOptions) => {
  const jobs = createJobQueueService(options.databaseUrl);
  const limit = sharedConcurrencyLimit(options.concurrency ?? 1);
  const concurrency = options.concurrency === undefined ? {} : { concurrency: options.concurrency };
  const onMessage = (message: RunExecConsumerMessage) => limit(() => options.onMessage(message));
  const consumeLegacy = (
    queue: typeof runExecQueue,
    parseMessage: (input: unknown) => RunExecRequestedMessage,
  ) =>
    jobs.consumeJson({
      queue,
      ...concurrency,
      parseMessage,
      // An older API's message carries a command's arguments, which can carry secrets (a token, a
      // file's bytes), so its row goes the moment the worker takes it. `sweepRunExecJobRows`
      // removes what a failed delete or an older worker left.
      deleteOnPickup: true,
      onMessage,
    });
  const consumers = [
    await jobs.consumeJson({
      queue: runExecDispatchQueue,
      ...concurrency,
      parseMessage: parseRunExecWakeUpMessage,
      onMessage: (message) => limit(() => options.onWakeUp(message)),
    }),
    await consumeLegacy(runExecQueue, parseRunExecRequestedMessage),
    await consumeLegacy(runExecAsUserQueue, parseRunExecAsUserRequestedMessage),
  ];
  return {
    cancel: async () => {
      await Promise.all(consumers.map((consumer) => consumer.cancel()));
    },
  };
};

/**
 * Deletes run-exec job rows that should not exist: a worker deletes each job when it takes it, so
 * a finished or dead-lettered copy, or a job `active` for over ten minutes (taken by a worker from
 * before that rule, or whose delete failed), is a leftover holding a command's arguments. Jobs no
 * worker has taken yet stay. The same rule as `sealant_purge_stored_arguments()` in the database.
 */
export const sweepRunExecJobRows = async (databaseUrl: string): Promise<number> => {
  const { boss } = await getJobQueueSingleton(databaseUrl);
  const result = await boss.getDb().executeSql(
    `WITH deleted AS (
       DELETE FROM ${jobQueueSchemaName}.job
       WHERE name = ANY($2::text[])
         OR (name = ANY($1::text[]) AND (
           state IN ('completed', 'failed', 'cancelled')
           OR (state = 'active' AND started_on < now() - interval '10 minutes')))
       RETURNING 1
     )
     SELECT count(*)::int AS deleted FROM deleted`,
    [
      [runExecQueueName, runExecAsUserQueueName],
      [runExecDeadLetterQueueName, runExecAsUserDeadLetterQueueName],
    ],
  );
  const row: unknown = result.rows[0];
  return typeof row === "object" &&
    row !== null &&
    "deleted" in row &&
    typeof row.deleted === "number"
    ? row.deleted
    : 0;
};
