import { randomUUID } from "node:crypto";

import { describe, expect, layer } from "@effect/vitest";
import { CredentialCipher, type CredentialCipherService } from "@sealant/credentials";
import {
  ConnectedAccountRepo,
  ProfileRepo,
  SealantDB,
  user,
  ConnectedAccountRepoLayer,
  ConnectedAccountBindingRepoLayer,
  ConnectedAccountBindingRepo,
  ProfileRepoLayer,
  SealantDBLayer,
} from "@sealant/db";
import { Effect, Layer, Redacted } from "effect";

import { TEST_CREDENTIALS_KEY, testApiEnv } from "../../config/api-env.fixture.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

let workspaces: typeof import("./workspaces.module.js");

const fakeCipher: CredentialCipherService = {
  encrypt: (plaintext) => Effect.succeed({ sealed: `sealed:${plaintext}`, keyId: "k-test" }),
  decrypt: (sealed) => Effect.succeed(sealed.slice("sealed:".length)),
};

describe.skipIf(DATABASE_URL === undefined)("a workspace's logins at create (Postgres)", () => {
  const Fixture = Layer.effectDiscard(
    Effect.gen(function* () {
      workspaces = yield* Effect.promise(() => import("./workspaces.module.js"));
    }),
  ).pipe(Layer.provideMerge(SealantDBLayer.layerFromUrl(Redacted.make(DATABASE_URL ?? ""))));

  layer(Fixture, { excludeTestServices: true })((it) => {
    const serviceLayer = () =>
      Layer.mergeAll(
        testApiEnv({ SEALANT_CREDENTIALS_KEY: TEST_CREDENTIALS_KEY }),
        ConnectedAccountRepoLayer.layer,
        ConnectedAccountBindingRepoLayer.layer,
        ProfileRepoLayer.layer,
        Layer.succeed(CredentialCipher, fakeCipher),
      );
    const run = <A, E>(
      effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof serviceLayer>>>,
    ) => effect.pipe(Effect.provide(serviceLayer()));

    const personWith = (
      provider: "claude" | "codex",
      kind: string,
      payload: unknown,
      profileId?: string,
    ) =>
      Effect.gen(function* () {
        const db = yield* SealantDB;
        const owner = `user_refs_${randomUUID()}`;
        yield* db.insert(user).values({ id: owner, name: "refs", email: `${owner}@example.test` });
        const plaintext = JSON.stringify(payload);
        yield* run(
          Effect.flatMap(ConnectedAccountRepo, (accounts) =>
            Effect.gen(function* () {
              const bindings = yield* ConnectedAccountBindingRepo;
              const created = yield* accounts.createConnectedAccount({
                id: `cacc_${randomUUID()}`,
                ownerUserId: owner,
                provider,
                name: "default",
                kind,
                encryptedPayload: `sealed:${plaintext}`,
                encryptionKeyId: "k-test",
                payloadSha256: randomUUID(),
                metadata: {},
              });
              yield* accounts.setDefault({
                ownerUserId: owner,
                provider,
                connectedAccountId: created.id,
              });
              if (profileId === undefined) return;
              const profiles = yield* ProfileRepo;
              yield* profiles.createProfile({
                id: profileId,
                ownerUserId: owner,
                slug: profileId,
                name: profileId,
              });
              yield* bindings.setProfileBinding({
                profileId,
                provider,
                connectedAccountId: created.id,
              });
            }),
          ),
        );
        return owner;
      });

    it.effect("refuses a Claude key with words, and takes a Codex key", () =>
      Effect.gen(function* () {
        const claudeOwner = yield* personWith("claude", "api-key", {
          apiKey: "sk-ant-api03-FAKEclaudekeyforthetests000000wxyz",
        });
        const refused = yield* run(
          Effect.flip(
            workspaces.resolveWorkspaceCredentialRefs({
              ownerUserId: claudeOwner,
              credentials: { claude: "default" },
            }),
          ),
        );
        expect(refused).toMatchObject({
          _tag: "WorkspaceConflictError",
          code: "connected-account-unsupported",
          provider: "claude",
          message: expect.stringContaining("only through a credentials put into a person's home"),
        });

        const codexOwner = yield* personWith("codex", "api-key", {
          apiKey: "sk-proj-FAKEcodexkeyforthetests0000wxyz",
        });
        const refs = yield* run(
          workspaces.resolveWorkspaceCredentialRefs({
            ownerUserId: codexOwner,
            credentials: { codex: "default" },
          }),
        );
        expect(refs).toEqual([
          { provider: "codex", ref: expect.stringMatching(/^connected-account:cacc_/) },
        ]);
      }),
    );

    it.effect("refuses a Codex key on an endpoint with words, and skips one a profile binds", () =>
      Effect.gen(function* () {
        const onEndpoint = {
          apiKey: "sk-proj-FAKEcodexkeyforthetests0000wxyz",
          baseUrl: "https://gateway.example.test/v1",
        };
        const owner = yield* personWith("codex", "api-key", onEndpoint);
        expect(
          yield* run(
            Effect.flip(
              workspaces.resolveWorkspaceCredentialRefs({
                ownerUserId: owner,
                credentials: { codex: "default" },
              }),
            ),
          ),
        ).toMatchObject({
          _tag: "WorkspaceConflictError",
          code: "connected-account-unsupported",
          provider: "codex",
          message: expect.stringContaining("custom endpoint"),
        });

        const profileId = `prof_${randomUUID()}`;
        const bound = yield* personWith("codex", "api-key", onEndpoint, profileId);
        expect(
          yield* run(
            workspaces.resolveWorkspaceCredentialRefs({
              ownerUserId: bound,
              credentials: { profileId },
            }),
          ),
        ).toEqual([]);
      }),
    );

    it.effect("skips a profile's Claude key as it skips any unusable binding, and creates", () =>
      Effect.gen(function* () {
        const profileId = `prof_${randomUUID()}`;
        const owner = yield* personWith(
          "claude",
          "api-key",
          { apiKey: "sk-ant-api03-FAKEclaudekeyforthetests000000wxyz" },
          profileId,
        );
        expect(
          yield* run(
            workspaces.resolveWorkspaceCredentialRefs({
              ownerUserId: owner,
              credentials: { profileId },
            }),
          ),
        ).toEqual([]);
      }),
    );

    it.effect("reads the payload, not the kind, to tell a Claude key", () =>
      Effect.gen(function* () {
        const owner = yield* personWith("claude", "credentials-json", {
          apiKey: "sk-ant-api03-FAKEclaudekeyforthetests000000wxyz",
        });
        expect(
          yield* run(
            Effect.flip(
              workspaces.resolveWorkspaceCredentialRefs({
                ownerUserId: owner,
                credentials: { claude: "default" },
              }),
            ),
          ),
        ).toMatchObject({ code: "connected-account-unsupported" });
      }),
    );
  });
});
