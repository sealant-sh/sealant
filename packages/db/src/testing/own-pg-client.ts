/**
 * A Postgres client for one database test file, under an application name no other client shares,
 * with lookups that see only its own backends. `pg_stat_activity` spans every database and client
 * on the server, so a lookup by query text alone also finds the listeners of other suites run
 * beside it against the same server, and a test that terminates or waits on them reaches into
 * those suites.
 */
import { randomUUID } from "node:crypto";

import * as PgClient from "@effect/sql-pg/PgClient";
import { Effect, Redacted, Schedule } from "effect";

import { CONTROL_PLANE_EVENTS_CHANNEL } from "../control-plane-events/service.js";

export const ownPgClient = (url: string) => {
  const applicationName = `sealant-test-${randomUUID()}`;

  /** This client's backends whose last statement was a LISTEN on the control-plane events channel. */
  const listenBackends = Effect.gen(function* () {
    const pg = yield* PgClient.PgClient;
    return yield* pg<{ readonly pid: number }>`
      SELECT pid FROM pg_stat_activity
      WHERE application_name = ${applicationName}
        AND pid <> pg_backend_pid()
        AND query ILIKE ${`LISTEN %${CONTROL_PLANE_EVENTS_CHANNEL}%`}`;
  });

  return {
    layer: PgClient.layer({ url: Redacted.make(url), applicationName }),
    listenBackends,
    /** Until this client LISTENs on the channel, so a NOTIFY from now on reaches its bus. */
    awaitListening: listenBackends.pipe(
      Effect.repeat({
        schedule: Schedule.spaced("50 millis"),
        until: (backends) => backends.length > 0,
      }),
    ),
  };
};
