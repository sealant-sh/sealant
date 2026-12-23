import { EndpointUrl } from "@sealant/api-contracts";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { codexLoginFile } from "./copies.js";
import {
  anthropicSecretKindOf,
  codexAuthJsonLogin,
  connectedAccountKinds,
  credentialKindOf,
  loginClassOf,
  loginClassOfKind,
  parseApiKey,
  parseClaudeCredentialPayload,
  parseCodexCredentialPayload,
  parseStoredCredential,
  placedLoginOf,
} from "./payloads.js";

const claudeKey = "sk-ant-api03-FAKEclaudekeyforthetests000000wxyz";
const claudeUserKey = "sk-ant-usr-FAKEuserlinkedkeyforthetests00000wxyz";
const codexKey = "sk-proj-FAKEcodexkeyforthetests0000wxyz";
const chatgptTokens = { access_token: "at-fake", refresh_token: "rt-fake", account_id: "acct" };
const endpoint = Schema.decodeSync(EndpointUrl)("https://gateway.example.test/v1");

describe("anthropicSecretKindOf", () => {
  it("reads a setup token, an Admin key and both API key shapes by their prefix", () => {
    expect(anthropicSecretKindOf("sk-ant-oat01-FAKEsetuptoken")).toBe("setup-token");
    expect(anthropicSecretKindOf("sk-ant-admin01-FAKEadminkey")).toBe("admin-key");
    expect(anthropicSecretKindOf(claudeKey)).toBe("api-key");
    expect(anthropicSecretKindOf(claudeUserKey)).toBe("api-key");
  });

  it("knows no other Anthropic string", () => {
    for (const secret of ["sk-ant-ort01-FAKErefresh", "sk-ant-FAKEunknown", "sk-ant-usr", "x"]) {
      expect(anthropicSecretKindOf(secret)).toBeUndefined();
    }
  });
});

describe("parseApiKey", () => {
  it("takes a trimmed key of its provider's shape", () => {
    expect(parseApiKey("claude", `  ${claudeKey}\n`)).toEqual({ valid: true, apiKey: claudeKey });
    expect(parseApiKey("claude", claudeUserKey)).toEqual({ valid: true, apiKey: claudeUserKey });
    expect(parseApiKey("codex", codexKey)).toEqual({ valid: true, apiKey: codexKey });
    expect(parseApiKey("codex", "sk-FAKElegacyopenaikey000000000000")).toMatchObject({
      valid: true,
    });
  });

  it("refuses an Admin key, another provider's key, a broken or truncated one", () => {
    expect(parseApiKey("claude", "sk-ant-admin01-FAKEadminkeyforthetests0000000")).toEqual({
      valid: false,
      reason: "An Admin API key cannot run a model.",
    });
    expect(parseApiKey("codex", "sk-admin-FAKEadminkeyforthetests00000")).toMatchObject({
      reason: "An Admin API key cannot run a model.",
    });
    expect(parseApiKey("codex", claudeKey)).toMatchObject({ valid: false });
    expect(parseApiKey("codex", claudeUserKey)).toMatchObject({
      reason: "That is an Anthropic key; connect it as a Claude account.",
    });
    expect(parseApiKey("claude", "sk-ant-FAKEnotakindofkeyanthropicissues00000")).toMatchObject({
      valid: false,
      reason: expect.stringContaining("not an Anthropic API key"),
    });
    expect(parseApiKey("claude", codexKey)).toMatchObject({ valid: false });
    expect(parseApiKey("claude", `${claudeKey.slice(0, 20)} ${claudeKey.slice(20)}`)).toMatchObject(
      { valid: false },
    );
    expect(parseApiKey("claude", "sk-ant-api03-short")).toMatchObject({ valid: false });
    expect(parseApiKey("codex", `sk-${"a".repeat(600)}`)).toMatchObject({ valid: false });
  });
});

describe("a stored Codex payload", () => {
  it("reads a key, and an auth.json that holds only a key, as the key", () => {
    expect(parseCodexCredentialPayload({ apiKey: codexKey })).toEqual({ apiKey: codexKey });
    for (const authJson of [
      { OPENAI_API_KEY: codexKey, tokens: null, last_refresh: null },
      { auth_mode: "apikey", OPENAI_API_KEY: codexKey },
      { OPENAI_API_KEY: codexKey, tokens: { access_token: "at-fake" } },
    ]) {
      expect(parseCodexCredentialPayload({ authJson: JSON.stringify(authJson) })).toEqual({
        apiKey: codexKey,
      });
    }
  });

  it("follows auth_mode first, and keeps an ambiguous or unreadable file as it is", () => {
    const both = (authMode: string | undefined) =>
      JSON.stringify({
        ...(authMode === undefined ? {} : { auth_mode: authMode }),
        OPENAI_API_KEY: codexKey,
        tokens: chatgptTokens,
      });
    expect(parseCodexCredentialPayload({ authJson: both("apikey") })).toEqual({
      apiKey: codexKey,
    });
    const chatgptMode = JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: codexKey });
    for (const authJson of [both("chatgpt"), chatgptMode, both(undefined), "not json"]) {
      expect(parseCodexCredentialPayload({ authJson })).toEqual({ authJson });
    }
    expect(codexAuthJsonLogin(chatgptMode)).toEqual({ login: "subscription" });
    expect(codexAuthJsonLogin(both(undefined))).toMatchObject({
      login: "api-key",
      key: { valid: false, reason: expect.stringContaining("auth_mode") },
    });
  });

  it("takes a key in an auth.json only as a bare key would be taken", () => {
    const refused = [
      ["sk-admin-FAKEadminkeyforthetests00000", "An Admin API key cannot run a model."],
      [claudeKey, "That is an Anthropic key; connect it as a Claude account."],
      ["   ", 'A Codex API key starts with "sk-".'],
      ["sk-short", "That is not a whole Codex API key"],
      [`${codexKey.slice(0, 12)} ${codexKey.slice(12)}`, "no spaces or line breaks"],
    ] as const;
    for (const [key, reason] of refused) {
      for (const file of [{ OPENAI_API_KEY: key }, { auth_mode: "apikey", OPENAI_API_KEY: key }]) {
        const authJson = JSON.stringify(file);
        expect(codexAuthJsonLogin(authJson)).toEqual({
          login: "api-key",
          key: { valid: false, reason: expect.stringContaining(reason) },
          ...(key.trim() === "" ? {} : { suffix: key.trim().slice(-4) }),
        });
        expect(parseCodexCredentialPayload({ authJson })).toEqual({ authJson });
        expect(loginClassOf("codex", { authJson })).toBe("api-key");
      }
    }
    expect(codexAuthJsonLogin(JSON.stringify({ auth_mode: "apikey" }))).toMatchObject({
      login: "api-key",
      key: { valid: false },
    });
  });

  it("is written as Codex's own key file when it is a key", () => {
    expect(JSON.parse(codexLoginFile({ apiKey: codexKey }))).toEqual({
      auth_mode: "apikey",
      OPENAI_API_KEY: codexKey,
    });
  });
});

describe("kinds", () => {
  it("derives every kind from its payload, and the login class from the kind", () => {
    expect(credentialKindOf("claude", { apiKey: claudeKey })).toBe("api-key");
    expect(credentialKindOf("claude", { token: "sk-ant-oat01-fake" })).toBe("oauth-token");
    expect(credentialKindOf("claude", { credentialsJson: "{}" })).toBe("credentials-json");
    expect(credentialKindOf("codex", { apiKey: codexKey })).toBe("api-key");
    expect(credentialKindOf("codex", { authJson: "{}" })).toBe("auth-json");
    expect(credentialKindOf("github", { token: "gho_fake" })).toBe("gh-cli-token");
    expect(credentialKindOf("antigravity", { tokenJson: "{}" })).toBe("antigravity-token");
    expect(connectedAccountKinds.map(loginClassOfKind)).toEqual([
      "subscription",
      "subscription",
      "subscription",
      undefined,
      "api-key",
      "subscription",
      "subscription",
      "subscription",
    ]);
    expect(loginClassOf("github", { token: "gho_fake" })).toBeUndefined();
    expect(loginClassOf("claude", { apiKey: claudeKey })).toBe("api-key");
    expect(loginClassOf("claude", { token: "sk-ant-oat01-fake" })).toBe("subscription");
    expect(loginClassOf("codex", { authJson: JSON.stringify({ tokens: chatgptTokens }) })).toBe(
      "subscription",
    );
  });

  it("decodes a stored Claude key", () => {
    expect(parseClaudeCredentialPayload({ apiKey: claudeKey })).toEqual({ apiKey: claudeKey });
    expect(() => parseClaudeCredentialPayload({ apiKey: codexKey })).toThrow();
  });
});

describe("placedLoginOf", () => {
  it("reads a key with its last four characters, from the payload, and anything else as a subscription", () => {
    expect(placedLoginOf("claude", { apiKey: claudeKey })).toEqual({
      kind: "api-key",
      suffix: "wxyz",
    });
    expect(placedLoginOf("codex", { apiKey: codexKey })).toEqual({
      kind: "api-key",
      suffix: "wxyz",
    });
    expect(
      placedLoginOf("codex", { authJson: JSON.stringify({ OPENAI_API_KEY: ` ${codexKey}\n` }) }),
    ).toEqual({ kind: "api-key", suffix: "wxyz" });
    expect(
      placedLoginOf("codex", {
        authJson: JSON.stringify({ OPENAI_API_KEY: "sk-ant-api03-FAKEunderthewrongprovider00" }),
      }),
    ).toEqual({ kind: "api-key", suffix: "er00" });
    expect(placedLoginOf("codex", { authJson: JSON.stringify({ tokens: chatgptTokens }) })).toEqual(
      { kind: "subscription" },
    );
    expect(placedLoginOf("claude", { token: "sk-ant-oat01-FAKE" })).toEqual({
      kind: "subscription",
    });
    expect(placedLoginOf("github", { token: "gho_FAKE" })).toEqual({ kind: "subscription" });
  });

  it("refuses an auth.json that names a key and holds none", () => {
    expect(() =>
      placedLoginOf("codex", { authJson: JSON.stringify({ auth_mode: "apikey" }) }),
    ).toThrow(/holds none/);
  });
});

describe("a key on an endpoint", () => {
  it("takes any key without spaces that is not an Admin key", () => {
    expect(parseApiKey("claude", " placeholder\n", endpoint)).toEqual({
      valid: true,
      apiKey: "placeholder",
    });
    expect(parseApiKey("codex", "x", endpoint)).toEqual({ valid: true, apiKey: "x" });
    expect(parseApiKey("claude", "two words", endpoint)).toMatchObject({ valid: false });
    expect(parseApiKey("codex", "   ", endpoint)).toMatchObject({ valid: false });
    expect(
      parseApiKey("claude", "sk-ant-admin01-FAKEadminkeyforthetests0000000", endpoint),
    ).toMatchObject({ valid: false, reason: "An Admin API key cannot run a model." });
    expect(parseApiKey("codex", "sk-admin-FAKEadminkeyforthetests00000", endpoint)).toMatchObject({
      valid: false,
      reason: "An Admin API key cannot run a model.",
    });
    expect(parseApiKey("claude", "placeholder")).toMatchObject({ valid: false });
  });

  it("is stored with its endpoint, and a Claude placeholder only beside one", () => {
    const stored = JSON.stringify({ apiKey: "placeholder", baseUrl: endpoint });
    expect(parseStoredCredential("claude", stored)).toEqual([
      "claude",
      { apiKey: "placeholder", baseUrl: endpoint },
    ]);
    expect(parseStoredCredential("codex", stored)).toEqual([
      "codex",
      { apiKey: "placeholder", baseUrl: endpoint },
    ]);
    expect(() =>
      parseStoredCredential("claude", JSON.stringify({ apiKey: "placeholder" })),
    ).toThrow();
  });

  it("places its endpoint's URL with the key", () => {
    expect(placedLoginOf("claude", { apiKey: "placeholder", baseUrl: endpoint })).toEqual({
      kind: "api-key",
      suffix: "lder",
      baseUrl: "https://gateway.example.test/v1",
    });
    expect(placedLoginOf("codex", { apiKey: codexKey, baseUrl: endpoint })).toEqual({
      kind: "api-key",
      suffix: "wxyz",
      baseUrl: "https://gateway.example.test/v1",
    });
  });
});
