/**
 * Round-trips a message through pg-boss against a real Postgres. Gated on
 * SEALANT_JOBS_TEST_DATABASE_URL so the unit suite stays hermetic:
 *
 *   docker run -d --rm --name jobs-pg -p 127.0.0.1:55432:5432 -e POSTGRES_PASSWORD=jobs \
 *     -e POSTGRES_USER=jobs -e POSTGRES_DB=jobs postgres:17-alpine
 *   SEALANT_JOBS_TEST_DATABASE_URL=postgresql://jobs:jobs@127.0.0.1:55432/jobs pnpm vitest run
 */
import { Effect, Option, Schema, type Tracer } from "effect";
import { afterAll, describe, expect, it } from "vitest";

import { createJobQueueService } from "./service.js";
import { closeJobQueueSingleton, getJobQueueSingleton } from "./singleton.js";
import { defineJobQueue } from "./topology.js";

const databaseUrl = process.env.SEALANT_JOBS_TEST_DATABASE_URL;
const decodeIdMessage = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));

describe.skipIf(databaseUrl === undefined)("job queue (pg-boss)", () => {
  const url = databaseUrl ?? "";
  const suffix = Date.now().toString(36);

  afterAll(async () => {
    await closeJobQueueSingleton();
  });

  it("delivers a published message to a consumer and completes it", async () => {
    const queue = defineJobQueue(`test-roundtrip-${suffix}`, { activeTimeoutSeconds: 60 });
    const jobs = createJobQueueService(url);
    const received: Array<{ readonly id: string }> = [];
    const { promise: delivered, resolve: resolveDelivered } = Promise.withResolvers<void>();

    const consumer = await Effect.runPromise(
      jobs.consumeJson<{ readonly id: string }, never>({
        queue,
        parseMessage: decodeIdMessage,
        onMessage: ({ message }) =>
          Effect.promise(async () => {
            received.push(message);
            resolveDelivered();
          }),
      }),
    );

    const startedAt = Date.now();
    await jobs.publishJson({ queue, message: { id: "one" } });
    await delivered;
    const latencyMs = Date.now() - startedAt;

    expect(received).toEqual([{ id: "one" }]);
    // LISTEN/NOTIFY wake-up: well under the 1 s polling backstop.
    expect(latencyMs).toBeLessThan(1000);

    await consumer.cancel();
    const { boss } = await getJobQueueSingleton(url);
    const [completed] = await boss.findJobs(queue.name);
    expect(completed?.state).toBe("completed");
  });

  it("continues the sender's trace in the delivery's span, and parses the message without it", async () => {
    const queue = defineJobQueue(`test-trace-${suffix}`, { activeTimeoutSeconds: 60 });
    const jobs = createJobQueueService(url);
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const senderSpanId = "00f067aa0ba902b7";
    const parsed: unknown[] = [];
    const { promise: delivered, resolve: resolveDelivered } =
      Promise.withResolvers<Tracer.AnySpan>();

    const consumer = await Effect.runPromise(
      jobs.consumeJson<{ readonly id: string }, never>({
        queue,
        parseMessage: (input) => {
          parsed.push(input);
          return decodeIdMessage(input);
        },
        onMessage: ({ span }) =>
          Effect.promise(async () => {
            resolveDelivered(span);
          }),
      }),
    );
    await jobs.publishJson({
      queue,
      message: { id: "traced" },
      trace: { traceparent: `00-${traceId}-${senderSpanId}-01` },
    });
    const span = await delivered;
    await consumer.cancel();

    expect(parsed).toEqual([{ id: "traced" }]);
    expect(span.traceId).toBe(traceId);
    // The delivery's own span, not the sender's: its parent is the sender's span.
    expect("parent" in span && Option.getOrUndefined(span.parent)?.spanId).toBe(senderSpanId);
    expect("attributes" in span && span.attributes.get("messaging.destination.name")).toBe(
      queue.name,
    );
  });

  it("delivers two messages that share one wake-up without waiting out pg-boss's NOTIFY backstop", async () => {
    const queue = defineJobQueue(`test-shared-wakeup-${suffix}`, { activeTimeoutSeconds: 60 });
    const jobs = createJobQueueService(url);
    const { boss } = await getJobQueueSingleton(url);
    let handled = 0;
    const { promise: bothHandled, resolve: resolveBoth } = Promise.withResolvers<void>();

    const consumer = await Effect.runPromise(
      jobs.consumeJson<{ readonly n: number }, never>({
        queue,
        parseMessage: Schema.decodeUnknownSync(Schema.Struct({ n: Schema.Number })),
        onMessage: () =>
          Effect.promise(async () => {
            handled += 1;
            if (handled === 2) resolveBoth();
          }),
      }),
    );

    // Wait until the worker's first fetch came back empty, so it is asleep until a NOTIFY or
    // its polling backstop.
    while (
      !boss
        .getWipData()
        .some((worker) => worker.name === queue.name && worker.lastFetchedOn !== null)
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // One statement, one NOTIFY, two deliveries: the worker wakes once and takes one.
    const startedAt = Date.now();
    await boss.insert(queue.name, [{ data: { n: 1 } }, { data: { n: 2 } }]);
    await bothHandled;
    const latencyMs = Date.now() - startedAt;
    await consumer.cancel();

    // The second waits for the 1 s backstop, not pg-boss's 30 s default.
    expect(latencyMs).toBeLessThan(10_000);
  }, 20_000);

  it("dead-letters a delivery whose handler throws, without retrying it", async () => {
    const queue = defineJobQueue(`test-dlq-${suffix}`, { activeTimeoutSeconds: 60 });
    const jobs = createJobQueueService(url);
    let attempts = 0;
    const { promise: failed, resolve: resolveFailed } = Promise.withResolvers<void>();

    const consumer = await Effect.runPromise(
      jobs.consumeJson<{ readonly id: string }, never>({
        queue,
        parseMessage: decodeIdMessage,
        onMessage: () =>
          Effect.promise(async () => {
            attempts += 1;
            resolveFailed();
            throw new Error("boom");
          }),
      }),
    );

    await jobs.publishJson({ queue, message: { id: "two" } });
    await failed;
    // Give pg-boss a moment to settle the failure and copy it to the DLQ.
    const { boss } = await getJobQueueSingleton(url);
    let dlq: Array<{ readonly data: { readonly id: string } }> = [];
    for (let i = 0; i < 50 && dlq.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      dlq = await boss.findJobs<{ readonly id: string }>(queue.deadLetterQueueName);
    }
    await consumer.cancel();

    expect(attempts).toBe(1);
    expect(dlq.map((job) => job.data)).toEqual([{ id: "two" }]);
  });

  it("records a failure whose error carries a bigint", async () => {
    const queue = defineJobQueue(`test-bigint-failure-${suffix}`, { activeTimeoutSeconds: 60 });
    const jobs = createJobQueueService(url);
    const { boss } = await getJobQueueSingleton(url);
    const bossErrors: unknown[] = [];
    const onError = (error: unknown) => bossErrors.push(error);
    boss.on("error", onError);

    const consumer = await Effect.runPromise(
      jobs.consumeJson<{ readonly id: string }, never>({
        queue,
        parseMessage: decodeIdMessage,
        onMessage: () =>
          Effect.promise(async () => {
            // How the run-exec worker failed: a telemetry query error with bigint parameters.
            throw new Error("appendBatch failed", { cause: { params: ["evt_1", 257n] } });
          }),
      }),
    );

    await jobs.publishJson({ queue, message: { id: "three" } });
    let failed: Awaited<ReturnType<typeof boss.findJobs>> = [];
    for (let i = 0; i < 50 && failed.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      failed = (await boss.findJobs(queue.name)).filter((job) => job.state === "failed");
    }
    await consumer.cancel();
    boss.off("error", onError);

    expect(bossErrors).toEqual([]);
    expect(failed).toHaveLength(1);
    expect(failed[0]?.output).toMatchObject({
      message: "appendBatch failed",
      detail: { cause: { params: ["evt_1", "257"] } },
    });
  });

  it("collapses messages that share a key while one waits, and queues one more behind a delivery being handled", async () => {
    const queue = defineJobQueue(`test-collapse-${suffix}`, {
      activeTimeoutSeconds: 60,
      collapseWaiting: true,
    });
    const jobs = createJobQueueService(url);
    const { boss } = await getJobQueueSingleton(url);
    const waiting = async (key: string) =>
      (await boss.findJobs<{ readonly key: string }>(queue.name)).filter(
        (job) => job.state === "created" && job.data.key === key,
      ).length;

    // No consumer yet: a burst for one key leaves one delivery, and another key its own.
    for (let i = 0; i < 5; i += 1)
      await jobs.publishJson({ queue, message: { key: "a" }, collapseKey: "a" });
    await jobs.publishJson({ queue, message: { key: "b" }, collapseKey: "b" });
    expect(await waiting("a")).toBe(1);
    expect(await waiting("b")).toBe(1);

    const handled: string[] = [];
    const { promise: firstTaken, resolve: resolveFirstTaken } = Promise.withResolvers<string>();
    const { promise: release, resolve: resolveRelease } = Promise.withResolvers<void>();
    const { promise: allHandled, resolve: resolveAll } = Promise.withResolvers<void>();
    let held = false;
    // One delivery at a time: while the first is held, nothing else can be taken, so what waits
    // is exactly what was published. (With a second slot free, a new message for the held key is
    // taken at once and no longer waits, which is correct and made this assertion a race.)
    const consumer = await Effect.runPromise(
      jobs.consumeJson<{ readonly key: string }, never>({
        queue,
        concurrency: 1,
        parseMessage: Schema.decodeUnknownSync(Schema.Struct({ key: Schema.String })),
        onMessage: ({ message }) =>
          Effect.promise(async () => {
            if (!held) {
              held = true;
              resolveFirstTaken(message.key);
              await release;
            }
            handled.push(message.key);
            if (handled.length === 3) resolveAll();
          }),
      }),
    );
    try {
      const taken = await firstTaken;
      // While a delivery for the key is being handled, a new message for it is kept (the handler
      // may have read stale state), and a burst still leaves only that one.
      for (let i = 0; i < 3; i += 1)
        await jobs.publishJson({ queue, message: { key: taken }, collapseKey: taken });
      expect(await waiting(taken)).toBe(1);
      resolveRelease();
      await allHandled;
      expect(handled).toHaveLength(3);
      expect(handled.filter((key) => key === taken)).toHaveLength(2);
    } finally {
      // A failed assertion must not leave the handler waiting: the suite's teardown would hang.
      resolveRelease();
      await consumer.cancel();
    }
  }, 20_000);

  it("keeps no row of a delivery taken with deleteOnPickup, whether it succeeds or fails", async () => {
    const queue = defineJobQueue(`test-delete-on-pickup-${suffix}`, { activeTimeoutSeconds: 60 });
    const jobs = createJobQueueService(url);
    const secret = `ghp_${suffix}SecretLookingArgument0123456789`;
    let handled = 0;
    const { promise: bothHandled, resolve: resolveBoth } = Promise.withResolvers<void>();

    const consumer = await Effect.runPromise(
      jobs.consumeJson<{ readonly args: readonly string[] }, never>({
        queue,
        deleteOnPickup: true,
        parseMessage: Schema.decodeUnknownSync(
          Schema.Struct({ args: Schema.Array(Schema.String) }),
        ),
        onMessage: ({ message }) =>
          Effect.promise(async () => {
            handled += 1;
            if (handled === 2) resolveBoth();
            if (message.args[0] === "fail") throw new Error("boom");
          }),
      }),
    );

    await jobs.publishJson({ queue, message: { args: ["ok", secret] } });
    await jobs.publishJson({ queue, message: { args: ["fail", secret] } });
    await bothHandled;
    // Waits for the worker loop to stop, which settles the completion and the failure (both find
    // no row) before it returns.
    await consumer.cancel();

    const { boss } = await getJobQueueSingleton(url);
    expect(handled).toBe(2);
    expect(await boss.findJobs(queue.name)).toEqual([]);
    expect(await boss.findJobs(queue.deadLetterQueueName)).toEqual([]);
    const db = boss.getDb();
    const rows = await db.executeSql(
      `SELECT count(*)::int AS n FROM pgboss.job WHERE data::text LIKE $1`,
      [`%${secret}%`],
    );
    expect(rows.rows[0]).toEqual({ n: 0 });
  });
});
