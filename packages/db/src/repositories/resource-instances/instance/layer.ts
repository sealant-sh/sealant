import { randomUUID } from "node:crypto";

import { RESOURCE_INSTANCE_ID_PREFIX, ResourceInstanceBusyError } from "@sealant/api-contracts";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../../client/service.js";
import { resourceDomains, resourceInstances } from "../../../schema.js";
import {
  ResourceInstanceRepoError,
  resourceInstanceSpecDigest,
  withError,
  namesConstraint,
  toRecord,
  heldByPerson,
  makeQueries,
} from "../shared.js";
import { ResourceInstanceRepo, type ResourceInstanceRepoService } from "./service.js";

export const make: Effect.Effect<ResourceInstanceRepo["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;
    const { domainState } = makeQueries(db);

    const selectInstance = (resourceDomainId: string, key: string) =>
      Effect.map(
        db
          .select()
          .from(resourceInstances)
          .where(
            and(
              eq(resourceInstances.resourceDomainId, resourceDomainId),
              eq(resourceInstances.key, key),
            ),
          )
          .limit(1),
        ([row]) => (row === undefined ? undefined : toRecord(row)),
      );

    const up: ResourceInstanceRepoService["up"] = ({
      resourceDomainId,
      key,
      spec,
      cause,
      secrets,
    }) =>
      withError(
        "up",
        Effect.gen(function* () {
          const state = yield* domainState(resourceDomainId);
          if (state === undefined) return { kind: "no-such-domain" } as const;
          if (state !== "active") return { kind: "domain-not-active", state } as const;
          const previous = yield* selectInstance(resourceDomainId, key);
          const now = new Date();
          const written = {
            ...(secrets === undefined
              ? {}
              : { secretEnvSealed: secrets.sealed, secretRevision: secrets.revision }),
            alias: spec.alias,
            worktreeKey: spec.worktreeKey,
            spec,
            specDigest: resourceInstanceSpecDigest(
              spec,
              secrets?.revision ?? previous?.secretRevision,
            ),
          };
          const desire =
            cause === "person"
              ? { desired: sql`'running'`, stopReason: sql`null` }
              : {
                  desired: sql`case when ${heldByPerson} then 'stopped' else 'running' end`,
                  stopReason: sql`case when ${heldByPerson} then ${resourceInstances.stopReason} else null end`,
                };
          const [row] = yield* db
            .insert(resourceInstances)
            .values({
              id: `${RESOURCE_INSTANCE_ID_PREFIX}${randomUUID()}`,
              resourceDomainId,
              key,
              ...written,
            })
            .onConflictDoUpdate({
              target: [resourceInstances.resourceDomainId, resourceInstances.key],
              set: { ...written, ...desire, updatedAt: now },
              setWhere: ne(resourceInstances.desired, "archived"),
            })
            .returning()
            .pipe(
              Effect.catchIf(
                (error) => namesConstraint(error, "resource_instances_alias_idx"),
                () => Effect.succeed([]),
              ),
            );
          if (row !== undefined) {
            return { kind: "upserted", instance: toRecord(row) } as const;
          }
          const existing = yield* selectInstance(resourceDomainId, key);
          return existing?.desired === "archived"
            ? ({ kind: "archived", instance: existing } as const)
            : ({ kind: "alias-taken" } as const);
        }),
      );
    return ResourceInstanceRepo.of({
      preparePurge: (id) =>
        withError(
          "preparePurge",
          Effect.map(
            db
              .update(resourceInstances)
              .set({
                desired: "archived",
                stopReason: null,
                archivedAt: new Date(),
                observed: { kind: "archived", at: new Date().toISOString() },
                observedAt: new Date(),
                secretEnvSealed: null,
                secretRevision: null,
                updatedAt: new Date(),
              })
              .where(and(eq(resourceInstances.id, id), ne(resourceInstances.desired, "running")))
              .returning(),
            ([row]) => (row === undefined ? undefined : toRecord(row)),
          ),
        ),
      delete: (id) =>
        withError(
          "delete",
          Effect.asVoid(db.delete(resourceInstances).where(eq(resourceInstances.id, id))),
        ),
      // Taking and releasing the lock are uninterruptible, so an interruption never leaves it
      // held; the body runs as interruptible as its caller.
      withLock: (key, effect) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.scoped(
            Effect.gen(function* () {
              const connection = yield* db.$client.reserve.pipe(
                Effect.mapError(
                  (cause) =>
                    new ResourceInstanceRepoError({
                      operation: "lock",
                      message: "Could not reserve the instance lock connection.",
                      cause,
                    }),
                ),
              );
              const rows = yield* connection
                .executeValues("select pg_try_advisory_lock(hashtextextended($1, 0))", [key])
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new ResourceInstanceRepoError({
                        operation: "lock",
                        message: "Could not lock the instance.",
                        cause,
                      }),
                  ),
                );
              if (rows[0]?.[0] !== true)
                return yield* new ResourceInstanceBusyError({
                  message: "Another operation holds this instance. Retry after it finishes.",
                });
              yield* Effect.addFinalizer(() =>
                connection
                  .executeValues("select pg_advisory_unlock(hashtextextended($1, 0))", [key])
                  .pipe(Effect.orDie),
              );
              return yield* restore(effect);
            }),
          ),
        ),
      transaction: (effect) =>
        db
          .transaction(() => effect)
          .pipe(
            Effect.mapError((error) =>
              error instanceof Error && error.name === "SqlError"
                ? new ResourceInstanceRepoError({
                    operation: "up",
                    message: "Could not commit instance accounting.",
                    cause: error,
                  })
                : error,
            ),
          ),
      up,
      get: (resourceDomainId, key) => withError("get", selectInstance(resourceDomainId, key)),
      list: (resourceDomainId, { archived }) =>
        withError(
          "list",
          Effect.map(
            db
              .select()
              .from(resourceInstances)
              .where(
                and(
                  eq(resourceInstances.resourceDomainId, resourceDomainId),
                  archived
                    ? eq(resourceInstances.desired, "archived")
                    : ne(resourceInstances.desired, "archived"),
                ),
              )
              .orderBy(asc(resourceInstances.key)),
            (rows) => rows.map(toRecord),
          ),
        ),
      listLive: () =>
        withError(
          "list",
          Effect.map(
            db
              .select()
              .from(resourceInstances)
              .where(
                sql`${resourceInstances.desired} <> 'archived' or ${resourceInstances.observed}->>'kind' <> 'archived'`,
              )
              .orderBy(asc(resourceInstances.createdAt)),
            (rows) => rows.map(toRecord),
          ),
        ),
      setDesired: (id, desire) =>
        withError(
          "setDesired",
          Effect.gen(function* () {
            const now = new Date();
            const set =
              desire.kind === "run"
                ? { desired: "running" as const, stopReason: null }
                : desire.kind === "stop"
                  ? { desired: "stopped" as const, stopReason: desire.reason }
                  : { desired: "archived" as const, stopReason: null, archivedAt: now };
            const [row] = yield* db
              .update(resourceInstances)
              .set({ ...set, updatedAt: now })
              .where(and(eq(resourceInstances.id, id), ne(resourceInstances.desired, "archived")))
              .returning();
            if (row !== undefined) return toRecord(row);
            const [existing] = yield* db
              .select()
              .from(resourceInstances)
              .where(eq(resourceInstances.id, id));
            return existing === undefined ? undefined : toRecord(existing);
          }),
        ),
      recordObserved: (id, observed, extra) =>
        withError(
          "recordObserved",
          Effect.asVoid(
            db
              .update(resourceInstances)
              .set({
                observed,
                observedAt: new Date(),
                ...(extra?.startedAt === undefined ? {} : { startedAt: extra.startedAt }),
                ...(extra?.volumes === undefined ? {} : { volumes: extra.volumes }),
                ...(extra?.allocations === undefined ? {} : { allocations: extra.allocations }),
              })
              .where(
                // Only the archive itself writes over an archived instance.
                observed.kind === "archived" || extra?.allocations !== undefined
                  ? eq(resourceInstances.id, id)
                  : and(eq(resourceInstances.id, id), ne(resourceInstances.desired, "archived")),
              ),
          ),
        ),
      touchReached: (ids, at) =>
        withError(
          "touchReached",
          ids.length === 0
            ? Effect.void
            : Effect.asVoid(
                db
                  .update(resourceInstances)
                  .set({ lastReachedAt: at })
                  .where(inArray(resourceInstances.id, [...ids])),
              ),
        ),
      setDomainState: (resourceDomainId, state) =>
        withError(
          "setDomainState",
          Effect.asVoid(
            db
              .update(resourceDomains)
              .set({ state })
              .where(eq(resourceDomains.id, resourceDomainId)),
          ),
        ),
    });
  },
);

export const layer: Layer.Layer<ResourceInstanceRepo, never, SealantDB> = Layer.effect(
  ResourceInstanceRepo,
  make,
);
