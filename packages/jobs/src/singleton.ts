import { PgBoss } from "pg-boss";

import type { JobQueueDefinition } from "./topology.js";

/** The Postgres schema pg-boss installs its tables into (inside the control-plane database). */
export const jobQueueSchemaName = "pgboss";

export interface JobQueueSingleton {
  readonly databaseUrl: string;
  readonly boss: PgBoss;
  /** Idempotent: creates the queue and its dead-letter queue when they do not exist yet. */
  ensureQueue(definition: JobQueueDefinition): Promise<void>;
}

const createJobQueueSingleton = async (databaseUrl: string): Promise<JobQueueSingleton> => {
  const boss = new PgBoss({
    connectionString: databaseUrl,
    schema: jobQueueSchemaName,
    application_name: "sealant-jobs",
    // Publish-only processes never fetch; consumers fetch one delivery per worker slot. Two
    // connections (one for commands, one pinned to LISTEN) cover the idle case; the pool grows
    // under load and shrinks again.
    max: 4,
    // Workers wake on NOTIFY the moment a job is created; polling stays on as the correctness floor.
    useListenNotify: true,
  });
  boss.on("error", (error) => {
    console.error("[jobs] pg-boss error", { error: error.message });
  });
  boss.on("warning", (warning) => {
    console.warn("[jobs] pg-boss warning", warning);
  });
  await boss.start();

  const ensured = new Set<string>();
  const ensureQueue = async (definition: JobQueueDefinition) => {
    if (ensured.has(definition.name)) {
      return;
    }
    // The dead-letter queue must exist before a queue can reference it. No retries: a failed
    // delivery lands in the DLQ on the first failure, exactly like the AMQP `nack(requeue=false)`
    // every consumer used. Failed copies are kept for a week for inspection.
    await boss.createQueue(definition.deadLetterQueueName, {
      retryLimit: 0,
      deleteAfterSeconds: 7 * 24 * 60 * 60,
    });
    await boss.createQueue(definition.name, {
      retryLimit: 0,
      expireInSeconds: definition.activeTimeoutSeconds,
      deadLetter: definition.deadLetterQueueName,
      notify: true,
      ...(definition.collapseWaiting ? { policy: "short" } : {}),
      // Completed deliveries carry no data anyone reads back. pg-boss deletes those older than this
      // at its maintenance, which runs once a day by default: up to about 25 h after completion.
      deleteAfterSeconds: 60 * 60,
    });
    ensured.add(definition.name);
  };

  return { databaseUrl, boss, ensureQueue };
};

/**
 * The process's queue handle for one database, shared by every caller that names that database.
 * Owners (a layer scope) count themselves in with {@link leaseJobQueue}; callers that only borrow
 * it (publishers, consumers started under an owner) do not.
 */
interface SharedJobQueue {
  readonly databaseUrl: string;
  readonly singleton: Promise<JobQueueSingleton>;
  owners: number;
  stopped: Promise<void> | undefined;
}

let shared: SharedJobQueue | undefined;

const stop = (entry: SharedJobQueue): Promise<void> => {
  if (shared === entry) {
    shared = undefined;
  }
  entry.stopped ??= entry.singleton.then(
    // Graceful: in-flight handlers finish (bounded) before the pool closes.
    (singleton) => singleton.boss.stop({ graceful: true, close: true, timeout: 30_000 }),
    // A handle that never started has nothing to stop.
    () => undefined,
  );
  return entry.stopped;
};

const sharedFor = (databaseUrl: string): SharedJobQueue => {
  if (shared !== undefined && shared.databaseUrl === databaseUrl) {
    return shared;
  }

  const entry: SharedJobQueue = {
    databaseUrl,
    singleton: createJobQueueSingleton(databaseUrl),
    owners: 0,
    stopped: undefined,
  };
  shared = entry;
  entry.singleton.catch(() => {
    // A failed start is forgotten so the next caller tries again.
    if (shared === entry) {
      shared = undefined;
    }
  });
  return entry;
};

export const getJobQueueSingleton = (databaseUrl: string): Promise<JobQueueSingleton> =>
  sharedFor(databaseUrl).singleton;

/** One owner's hold on the started queue handle it was given. */
export interface JobQueueLease {
  readonly singleton: JobQueueSingleton;
  /**
   * Gives this hold back, once. The handle is stopped when its last owner releases it, and never
   * on behalf of another owner: a handle another caller has replaced since, or one other owners
   * still hold, is left alone by this release.
   */
  readonly release: () => Promise<void>;
}

/**
 * Starts (or joins) the queue handle for a database and holds it until `release`. Two owners of
 * one database share a handle; the first to release leaves it running for the other.
 */
export const leaseJobQueue = async (databaseUrl: string): Promise<JobQueueLease> => {
  const entry = sharedFor(databaseUrl);
  entry.owners += 1;
  let singleton: JobQueueSingleton;
  try {
    singleton = await entry.singleton;
  } catch (error) {
    entry.owners -= 1;
    throw error;
  }

  let released = false;
  return {
    singleton,
    release: async () => {
      if (released) {
        return;
      }
      released = true;
      entry.owners -= 1;
      if (entry.owners === 0) {
        await stop(entry);
      }
    },
  };
};

/**
 * Stops the current handle whoever holds it. For tests and one-shot scripts that borrowed the
 * handle without a lease; an owner releases its lease instead.
 */
export const closeJobQueueSingleton = async (): Promise<void> => {
  if (shared !== undefined) {
    await stop(shared);
  }
};
