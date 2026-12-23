import { agentAuthJsonForUpload } from "@sealant/api-contracts";
import { describe, expect, it } from "vitest";

import {
  CODEX_COPY_REFRESH_TOKEN,
  credentialKindOf,
  extractOpencodeSecrets,
  extractPiSecrets,
  opencodeAuthCanRefresh,
  opencodeAuthJsonCopy,
  parseAgentAuthJson,
  parseStoredCredential,
  piAuthCanRefresh,
  piAuthJsonCopy,
  placedLoginOf,
} from "./index.js";

for (const [provider, key, copy, canRefresh, secrets] of [
  ["pi", "openai-codex", piAuthJsonCopy, piAuthCanRefresh, extractPiSecrets],
  ["opencode", "openai", opencodeAuthJsonCopy, opencodeAuthCanRefresh, extractOpencodeSecrets],
] as const) {
  describe(provider, () => {
    const entry = {
      type: "oauth",
      access: "fake-access",
      refresh: "fake-refresh",
      expires: 1_900_000_000_000,
      accountId: "acct",
    };
    const raw = JSON.stringify({
      [key]: { ...entry, extra: "unrelated" },
      other: { access: "unrelated" },
    });
    it("keeps other logins and unknown fields out of both upload and storage", () => {
      const expected = JSON.stringify({ [key]: entry });
      expect(JSON.parse(agentAuthJsonForUpload(provider, raw) ?? "{}")).toEqual({ [key]: entry });
      const parsed = parseAgentAuthJson(provider, raw);
      if (!parsed.valid) throw new Error(parsed.reason);
      expect(parsed.payload.authJson).toBe(expected);
      const stored = parseStoredCredential(provider, JSON.stringify(parsed.payload));
      expect(credentialKindOf(...stored)).toBe(`${provider}-auth-json`);
      expect(placedLoginOf(...stored)).toEqual({ kind: "subscription" });
      expect(secrets(raw)).toEqual([entry.access, entry.refresh]);
      expect(secrets("bad")).toEqual([]);
    });
    it("retains the access token and expiry but never lets a copy rotate the login", () => {
      expect(canRefresh(raw)).toBe(true);
      const value = JSON.parse(copy(raw));
      expect(value).toEqual({ ...entry, refresh: CODEX_COPY_REFRESH_TOKEN });
      expect(canRefresh(JSON.stringify({ [key]: value }))).toBe(false);
    });
    it("reads a missing expiry and account ID from the access token", () => {
      const claims = {
        exp: 1_900_000_000,
        "https://api.openai.com/auth": { chatgpt_account_id: "acct" },
      };
      const access = `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
      const input = JSON.stringify({ [key]: { type: "oauth", access, refresh: "fake" } });
      expect(parseAgentAuthJson(provider, input)).toMatchObject({
        valid: true,
        metadata: { accountId: "acct", expiresAt: entry.expires },
      });
    });
    it("rejects other providers, keys and malformed OAuth entries", () => {
      for (const input of [
        "bad",
        "{}",
        JSON.stringify({ tokens: { access_token: "codex" } }),
        ...[
          { type: "api" },
          { access: " " },
          { refresh: "" },
          { expires: 0 },
          { expires: "tomorrow" },
          { accountId: "" },
        ].map((patch) => JSON.stringify({ [key]: { ...entry, ...patch } })),
      ]) {
        expect(canRefresh(input)).toBe(false);
        expect(() => copy(input)).toThrow();
      }
    });
  });
}
