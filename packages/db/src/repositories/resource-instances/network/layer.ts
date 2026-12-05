import { asc, eq } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../../client/service.js";
import { resourceNetworks } from "../../../schema.js";
import { poolSize, subnetAt, withError, ALLOCATION_ATTEMPTS } from "../shared.js";
import { ResourceNetworkRepo } from "./service.js";

export const make: Effect.Effect<ResourceNetworkRepo["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;
    return ResourceNetworkRepo.of({
      allocateNetwork: ({ name, kind, owner, pool }) =>
        withError(
          "allocateNetwork",
          Effect.gen(function* () {
            for (let attempt = 0; attempt < ALLOCATION_ATTEMPTS; attempt += 1) {
              const [held] = yield* db
                .select({ subnet: resourceNetworks.subnet })
                .from(resourceNetworks)
                .where(eq(resourceNetworks.name, name));
              if (held !== undefined) return { kind: "allocated", subnet: held.subnet } as const;
              const taken = new Set(
                (yield* db.select({ subnet: resourceNetworks.subnet }).from(resourceNetworks)).map(
                  (row) => row.subnet,
                ),
              );
              let subnet: string | undefined;
              for (let index = 0; index < poolSize(pool); index += 1) {
                const candidate = subnetAt(pool, index);
                if (!taken.has(candidate)) {
                  subnet = candidate;
                  break;
                }
              }
              if (subnet === undefined) return { kind: "pool-exhausted" } as const;
              const [inserted] = yield* db
                .insert(resourceNetworks)
                .values({ name, kind, owner, subnet })
                .onConflictDoNothing()
                .returning({ subnet: resourceNetworks.subnet });
              if (inserted !== undefined) {
                return { kind: "allocated", subnet: inserted.subnet } as const;
              }
            }
            return yield* Effect.fail(
              new Error(`No subnet could be allocated for ${name} after several attempts.`),
            );
          }),
        ),
      releaseNetwork: (name) =>
        withError(
          "releaseNetwork",
          Effect.asVoid(db.delete(resourceNetworks).where(eq(resourceNetworks.name, name))),
        ),
      networks: (kind) =>
        withError(
          "networks",
          db
            .select({
              name: resourceNetworks.name,
              owner: resourceNetworks.owner,
              subnet: resourceNetworks.subnet,
            })
            .from(resourceNetworks)
            .where(eq(resourceNetworks.kind, kind))
            .orderBy(asc(resourceNetworks.name)),
        ),
    });
  },
);

export const layer: Layer.Layer<ResourceNetworkRepo, never, SealantDB> = Layer.effect(
  ResourceNetworkRepo,
  make,
);
