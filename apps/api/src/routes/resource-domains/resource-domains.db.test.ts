/**
 * Resource domains against real Postgres: concurrent ensures of one key answer one domain, and
 * the database itself keeps a domain id out of every column that names a person, including the
 * credential home's holder, which no foreign key holds to `user`. Gated on
 * SEALANT_TEST_DATABASE_URL (a disposable, migrated database).
 */
import { randomUUID } from "node:crypto";

import { describe, expect, layer } from "@effect/vitest";
import { RESOURCE_DOMAIN_ID_PREFIX } from "@sealant/api-contracts";
import {
  ResourceDomainRepo,
  schema,
  SealantDB,
  user,
  workspaceAttempts,
  WorkspaceRuntimeInstanceRepo,
  WorkspaceRuntimeInstanceRepoLayer,
  WorkspaceRuntimeLaunchRepoLayer,
  WorkspaceRuntimeRemainsRepoLayer,
  WorkspaceRuntimeLaunchRepo,
  WorkspaceRuntimeRemainsRepo,
  ResourceDomainRepoLayer,
  SealantDBLayer,
} from "@sealant/db";
import { Cause, Effect, Exit, Layer, Redacted } from "effect";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

/** The constraint a write broke, as Postgres names it, or `undefined` when it was written. */
const refusedBy = <A, E>(write: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(write);
    if (Exit.isSuccess(exit)) return undefined;
    return (
      /violates [a-z ]+ constraint "([^"]+)"/.exec(Cause.pretty(exit.cause))?.[1] ??
      "not a constraint"
    );
  });

const domainId = () => `${RESOURCE_DOMAIN_ID_PREFIX}${randomUUID()}`;
const provided = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | ResourceDomainRepo
    | WorkspaceRuntimeInstanceRepo
    | WorkspaceRuntimeLaunchRepo
    | WorkspaceRuntimeRemainsRepo
  >,
) =>
  effect.pipe(
    Effect.provide(
      Layer.mergeAll(
        ResourceDomainRepoLayer.layer,
        WorkspaceRuntimeInstanceRepoLayer.layer,
        WorkspaceRuntimeLaunchRepoLayer.layer,
        WorkspaceRuntimeRemainsRepoLayer.layer,
      ),
    ),
  );

describe.skipIf(DATABASE_URL === undefined)("resource domains (Postgres)", () => {
  const person = `user_domains_${randomUUID()}`;
  const Fixture = Layer.effectDiscard(
    Effect.gen(function* () {
      const db = yield* SealantDB;
      yield* db
        .insert(user)
        .values({ id: person, name: "domains", email: `${person}@example.test` });
    }),
  ).pipe(Layer.provideMerge(SealantDBLayer.layerFromUrl(Redacted.make(DATABASE_URL ?? ""))));

  layer(Fixture, { excludeTestServices: true })((it) => {
    it.effect("answers one domain to concurrent ensures of one key, created once", () =>
      Effect.gen(function* () {
        const key = `test:${randomUUID()}`;
        const results = yield* provided(
          Effect.flatMap(ResourceDomainRepo, (repo) =>
            Effect.all(
              Array.from({ length: 16 }, () => repo.ensure(key)),
              { concurrency: "unbounded" },
            ),
          ),
        );
        expect(new Set(results.map(({ domain }) => domain.id)).size).toBe(1);
        expect(
          results.filter((result) => result.kind === "ensured" && result.created),
        ).toHaveLength(1);
        const [first] = results;
        expect(first?.domain.id.startsWith(RESOURCE_DOMAIN_ID_PREFIX)).toBe(true);
        expect(
          yield* provided(
            Effect.flatMap(ResourceDomainRepo, (repo) => repo.get(first?.domain.id ?? "")),
          ),
        ).toEqual(first?.domain);
      }),
    );

    it.effect("refuses a person whose id is a domain's", () =>
      Effect.gen(function* () {
        const db = yield* SealantDB;
        const id = domainId();
        expect(
          yield* refusedBy(
            db.insert(user).values({ id, name: "domain", email: `${id}@example.test` }),
          ),
        ).toBe("user_id_not_resource_domain");
      }),
    );

    it.effect(
      "never takes a domain as a member: no person may have its id, so the member's key to a person refuses it",
      () =>
        Effect.gen(function* () {
          const db = yield* SealantDB;
          const key = `test:${randomUUID()}`;
          const { domain } = yield* provided(
            Effect.flatMap(ResourceDomainRepo, (repo) => repo.ensure(key)),
          );
          expect(
            yield* refusedBy(
              db
                .insert(user)
                .values({ id: domain.id, name: "domain", email: `${domain.id}@example.test` }),
            ),
          ).toBe("user_id_not_resource_domain");
          expect(
            yield* refusedBy(
              db.insert(schema.resourceDomainMembers).values({
                resourceDomainId: domain.id,
                userId: domain.id,
                state: "member",
                version: 1,
              }),
            ),
          ).toBe("resource_domain_members_user_id_user_id_fkey");
          expect(
            yield* refusedBy(
              db.insert(schema.resourceDomains).values({ id: person, key: `test:${randomUUID()}` }),
            ),
          ).toBe("resource_domains_id_is_rdm_uuid");
        }),
    );

    it.effect(
      "lets a person who was a member be deleted, with their member row, and keeps the domain",
      () =>
        Effect.gen(function* () {
          const db = yield* SealantDB;
          const member = `user_member_${randomUUID()}`;
          yield* db
            .insert(user)
            .values({ id: member, name: "member", email: `${member}@example.test` });
          const { domain } = yield* provided(
            Effect.flatMap(ResourceDomainRepo, (repo) => repo.ensure(`test:${randomUUID()}`)),
          );
          yield* db.insert(schema.resourceDomainMembers).values({
            resourceDomainId: domain.id,
            userId: member,
            state: "revoked",
            version: 2,
          });
          expect(
            yield* refusedBy(db.execute(`DELETE FROM "user" WHERE "id" = '${member}'`)),
          ).toBeUndefined();
          const rows = yield* db.select().from(schema.resourceDomainMembers);
          const left = rows.filter((row) => row.userId === member);
          expect(left).toEqual([]);
          expect(
            yield* provided(Effect.flatMap(ResourceDomainRepo, (repo) => repo.get(domain.id))),
          ).toEqual(domain);
        }),
    );

    it.effect("refuses a domain as the person whose logins a credential home holds", () =>
      Effect.gen(function* () {
        const db = yield* SealantDB;
        const runId = `run_domains_${randomUUID()}`;
        yield* db.insert(workspaceAttempts).values({ id: runId, ownerUserId: person });
        yield* provided(
          Effect.flatMap(WorkspaceRuntimeInstanceRepo, (instances) =>
            instances.upsertRuntimeInstance({
              runId,
              status: "ready",
              adapter: "docker",
              resourceId: `container-${runId}`,
              launchCredentialInjections: [],
            }),
          ),
        );
        const home = (onBehalfOfUserId: string, path: string) =>
          db.insert(schema.workspaceCredentialHomes).values({
            runId,
            home: path,
            onBehalfOfUserId,
            generation: "generation-1",
          });
        expect(yield* refusedBy(home(domainId(), "/home/domain"))).toBe(
          "workspace_credential_homes_holder_not_resource_domain",
        );
        expect(yield* refusedBy(home(person, "/home/person"))).toBeUndefined();
      }),
    );
  });
});
