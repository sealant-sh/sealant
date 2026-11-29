import type { JobQueueConsumer } from "@sealant/jobs";

/**
 * Stops a worker's job consumers, then releases what their handlers run on.
 *
 * Every consumer is told to stop fetching at once, and each waits for the delivery it is handling.
 * Cancelling them one after another would leave the later ones taking new deliveries while the
 * first drains, for as long as its slowest handler (a workspace stop can drain for minutes).
 *
 * Only once every handler has finished are `releases` run, in order: a handler in flight that
 * reaches a released runtime (a Boat launch, stop or drain on a disposed `ManagedRuntime`) is
 * interrupted and its delivery fails. The releases run even when a consumer failed to cancel, so
 * shutdown frees every resource; the first error is then thrown.
 */
export const stopConsumersThenRelease = async (
  consumers: ReadonlyArray<JobQueueConsumer | undefined>,
  releases: ReadonlyArray<() => Promise<void> | void>,
): Promise<void> => {
  const failures: unknown[] = [];
  const cancelled = await Promise.allSettled(
    consumers.flatMap((consumer) => (consumer === undefined ? [] : [consumer.cancel()])),
  );
  for (const result of cancelled) {
    if (result.status === "rejected") failures.push(result.reason);
  }
  for (const release of releases) {
    try {
      await release();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "Worker shutdown failed");
};
