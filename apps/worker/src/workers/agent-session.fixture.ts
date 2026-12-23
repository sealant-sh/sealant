import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "@effect/vitest";
import { type AgentAuthProvider, type CredentialCipherService } from "@sealant/credentials";
import {
  ConnectedAccountRepo,
  ConnectedAccountSyncRepo,
  CredentialPlacementRepo,
  WorkspaceCredentialHomeRepo,
  WorkspaceRuntimeInstanceRepo,
} from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import { connectedAccountRow } from "@sealant/db/testing/rows";
import { SealantRuntime } from "@sealant/workspaces";
import { Effect, Layer } from "effect";

import type { refreshPiSessionCredentials } from "./refresh-pi-sessions.js";

const day = 86_400_000;
const credentialCipher: CredentialCipherService = {
  encrypt: (plaintext) => Effect.succeed({ sealed: plaintext, keyId: "k" }),
  decrypt: (sealed) => Effect.succeed(sealed),
};

export function checkAgentRefresh(
  provider: AgentAuthProvider,
  sweep: typeof refreshPiSessionCredentials,
  stub: string,
) {
  const key = provider === "pi" ? "openai-codex" : "openai";
  const login = (expires: number, refresh: string) =>
    JSON.stringify({
      [key]: { type: "oauth", access: "fake-access", refresh, expires, accountId: "acct" },
    });
  for (const scenario of ["due", "fresh", "copy", "superseded", "older"] as const) {
    it.effect(`${provider} refresh with a ${scenario} login`, () => {
      const dir = mkdtempSync(join(tmpdir(), "stub-refresh-"));
      const cliPath = join(dir, provider);
      const marker = join(dir, "home");
      const updated = login(scenario === "older" ? day - 1 : 2 * day, "rotated");
      writeFileSync(
        cliPath,
        `#!${process.execPath}
const fs = require("node:fs"), assert = require("node:assert/strict");
const home=process.env.HOME;
fs.writeFileSync(${JSON.stringify(marker)}, home);
assert.equal(process.cwd(),home);
assert.equal(fs.statSync(home).mode & 0o777, 0o700);
assert.equal(process.env.OPENAI_API_KEY,undefined);
${stub}
assert.equal(fs.statSync(file).mode & 0o777, 0o600);
assert.equal(fs.statSync(require("node:path").dirname(file)).mode & 0o777,0o700);
const entry=JSON.parse(fs.readFileSync(file,"utf8"))[${JSON.stringify(key)}];
assert.equal(entry.refresh,"original");
assert.equal(entry.expires,${provider === "pi" ? day : 0});
fs.writeFileSync(file,${JSON.stringify(updated)});
process.exit(${provider === "pi" ? 0 : 1});
`,
        { mode: 0o700 },
      );
      const original = connectedAccountRow({
        provider,
        kind: `${provider}-auth-json`,
        encryptedPayload: JSON.stringify({
          authJson: login(
            scenario === "fresh" ? day + 1 : day,
            scenario === "copy" ? "sealant-copy-cannot-refresh" : "original",
          ),
        }),
      });
      let stored = original;
      let held = false;
      const services = Layer.mergeAll(
        Layer.succeed(
          ConnectedAccountRepo,
          fakeService<ConnectedAccountRepo["Service"]>({
            listActiveByProviderKind: (filter) =>
              Effect.succeed(
                filter.provider === provider && filter.kind === original.kind ? [original] : [],
              ),
            getById: () => Effect.succeed({ ...stored, isDefault: true }),
          }),
        ),
        Layer.succeed(
          ConnectedAccountSyncRepo,
          fakeService<ConnectedAccountSyncRepo["Service"]>({
            claimRefresh: () =>
              Effect.sync(() => {
                held = true;
                return original;
              }),
            releaseRefresh: () =>
              Effect.sync(() => {
                held = false;
              }),
            replacePayload: (input) =>
              Effect.sync(() => {
                if (scenario === "superseded") stored = { ...stored, credentialRevision: 2 };
                if (input.expectedRevision !== stored.credentialRevision) return undefined;
                stored = {
                  ...stored,
                  encryptedPayload: input.encryptedPayload,
                  credentialRevision: 2,
                  metadata: input.metadata,
                };
                return stored;
              }),
            updateSyncState: () => Effect.succeed(stored),
          }),
        ),
        Layer.succeed(
          WorkspaceRuntimeInstanceRepo,
          fakeService<WorkspaceRuntimeInstanceRepo["Service"]>({
            listRunningInstances: () => Effect.succeed([]),
          }),
        ),
        Layer.succeed(
          WorkspaceCredentialHomeRepo,
          fakeService<WorkspaceCredentialHomeRepo["Service"]>({}),
        ),
        Layer.succeed(
          CredentialPlacementRepo,
          fakeService<CredentialPlacementRepo["Service"]>({
            homesHoldingSubscription: () => Effect.succeed([]),
          }),
        ),
        Layer.succeed(SealantRuntime, fakeService<SealantRuntime["Service"]>({})),
      );
      return Effect.gen(function* () {
        const count = yield* sweep({ credentialCipher, cliPath });
        expect(held).toBe(false);
        expect(existsSync(marker)).toBe(scenario !== "fresh" && scenario !== "copy");
        if (existsSync(marker)) expect(existsSync(readFileSync(marker, "utf8"))).toBe(false);
        expect(count).toBe(scenario === "due" ? 1 : 0);
        if (scenario === "due") {
          expect(stored.encryptedPayload === JSON.stringify({ authJson: updated })).toBe(true);
          expect(stored.metadata.expiresAt).toBe(2 * day);
        } else expect(stored.encryptedPayload === original.encryptedPayload).toBe(true);
      }).pipe(
        Effect.provide(services),
        Effect.ensuring(Effect.sync(() => rmSync(dir, { recursive: true, force: true }))),
      );
    });
  }
}
