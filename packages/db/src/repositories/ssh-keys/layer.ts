import { and, desc, eq, isNull } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../client/service.js";
import { sshKeys, type NewSshKey } from "../../schema.js";
import {
  SshKeyRepo,
  type SshKeyRepoError,
  SshKeyRepoInvariantError,
  sshKeyRepoOperationSchema,
  type SshKeyRepoService,
  SshKeyRepoUnexpectedError,
} from "./service.js";

type SshKeyRepoOperation = typeof sshKeyRepoOperationSchema.Type;

const mapSshKeyRepoError = (operation: SshKeyRepoOperation, cause: unknown): SshKeyRepoError => {
  if (cause instanceof SshKeyRepoInvariantError || cause instanceof SshKeyRepoUnexpectedError) {
    return cause;
  }

  return new SshKeyRepoUnexpectedError({
    operation,
    message: cause instanceof Error ? cause.message : `${operation} failed.`,
    cause,
  });
};

const withSshKeyRepoError = <A, E>(
  operation: SshKeyRepoOperation,
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, SshKeyRepoError> => {
  return effect.pipe(Effect.mapError((cause) => mapSshKeyRepoError(operation, cause)));
};

export const make: Effect.Effect<SshKeyRepo["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;

    return {
      createSshKey: (input) =>
        withSshKeyRepoError(
          "createSshKey",
          Effect.gen(function* () {
            const [sshKey] = yield* db
              .insert(sshKeys)
              .values({
                id: input.id,
                ownerUserId: input.ownerUserId,
                name: input.name,
                publicKey: input.publicKey,
                fingerprint: input.fingerprint,
              } satisfies NewSshKey)
              .returning();

            if (sshKey === undefined) {
              return yield* new SshKeyRepoInvariantError({
                operation: "createSshKey",
                message: `Failed to create SSH key for owner ${input.ownerUserId}.`,
              });
            }

            return sshKey;
          }),
        ),

      findActiveSshKeyByFingerprint: (fingerprint) =>
        withSshKeyRepoError(
          "findActiveSshKeyByFingerprint",
          Effect.gen(function* () {
            const [sshKey] = yield* db
              .select()
              .from(sshKeys)
              .where(and(eq(sshKeys.fingerprint, fingerprint), isNull(sshKeys.archivedAt)))
              .limit(1);

            return sshKey;
          }),
        ),

      getSshKeyByOwnerAndFingerprint: (input) =>
        withSshKeyRepoError(
          "getSshKeyByOwnerAndFingerprint",
          Effect.gen(function* () {
            const [sshKey] = yield* db
              .select()
              .from(sshKeys)
              .where(
                and(
                  eq(sshKeys.ownerUserId, input.ownerUserId),
                  eq(sshKeys.fingerprint, input.fingerprint),
                ),
              )
              .limit(1);

            return sshKey;
          }),
        ),

      listSshKeysByOwner: (ownerUserId) =>
        withSshKeyRepoError(
          "listSshKeysByOwner",
          db
            .select()
            .from(sshKeys)
            .where(and(eq(sshKeys.ownerUserId, ownerUserId), isNull(sshKeys.archivedAt)))
            .orderBy(desc(sshKeys.createdAt)),
        ),

      archiveSshKey: (input) =>
        withSshKeyRepoError(
          "archiveSshKey",
          Effect.gen(function* () {
            const [sshKey] = yield* db
              .update(sshKeys)
              .set({ archivedAt: new Date() })
              .where(
                and(
                  eq(sshKeys.id, input.id),
                  eq(sshKeys.ownerUserId, input.ownerUserId),
                  isNull(sshKeys.archivedAt),
                ),
              )
              .returning();

            return sshKey;
          }),
        ),

      restoreSshKey: (input) =>
        withSshKeyRepoError(
          "restoreSshKey",
          Effect.gen(function* () {
            const [sshKey] = yield* db
              .update(sshKeys)
              .set({ archivedAt: null, name: input.name })
              .where(and(eq(sshKeys.id, input.id), eq(sshKeys.ownerUserId, input.ownerUserId)))
              .returning();

            return sshKey;
          }),
        ),
    } satisfies SshKeyRepoService;
  },
);

export const layer: Layer.Layer<SshKeyRepo, never, SealantDB> = Layer.effect(SshKeyRepo, make);
