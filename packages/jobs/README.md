# Jobs

`@sealant/jobs` is the business-agnostic job-queue transport package. It wraps
[pg-boss](https://github.com/timgit/pg-boss), so the queue lives in the same Postgres database as
the control plane: no broker process, no extra port, no extra credentials.

It provides:

- one Effect service, `JobQueue`, whose `publish`, `consume`, `ensureQueue` and `executeSql` return
  Effects. Its layer (`JobQueueLayer.layerConfig({ databaseUrl })`) starts one pg-boss on first use,
  installed into the `pgboss` schema of `DATABASE_URL`, and stops it when the layer is released. The
  API and the worker each provide it once, at their composition roots
- a small queue definition type (`JobQueueDefinition`) that mirrors the old RabbitMQ topology: a
  durable queue plus a dead-letter queue, with no automatic retries
- consumers held by the caller's scope: on release one stops fetching and waits for the delivery in
  hand, at most `CONSUMER_DRAIN_BOUND`
- an optional collapse per key (`collapseWaiting` on the queue, `collapseKey` on a message): while
  one message with a key waits, another with it is dropped, for messages that only say "look again"

Workers wake on Postgres `LISTEN`/`NOTIFY`, with polling as the fallback, so enqueue-to-start
latency stays in the low milliseconds.
