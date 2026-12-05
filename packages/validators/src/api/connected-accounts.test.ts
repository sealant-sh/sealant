import { Result, Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  connectAccountRequestSchema,
  createConnectedAccountRequestSchema,
  listConnectedAccountsResponseSchema,
} from "./connected-accounts.js";

const request = { ownerUserId: "user_1", provider: "claude", secret: "sk-ant-oat01-x" } as const;

describe("createConnectedAccountRequestSchema", () => {
  it("accepts a name or an accountId alone", () => {
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(createConnectedAccountRequestSchema)({
          ...request,
          name: "work",
        }),
      ),
    ).toBe(true);
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(createConnectedAccountRequestSchema)({
          ...request,
          accountId: "cacc_1",
        }),
      ),
    ).toBe(true);
  });

  it("refuses a name and an accountId together", () => {
    const both = { ...request, name: "work", accountId: "cacc_1" };
    expect(
      Result.isSuccess(Schema.decodeUnknownResult(createConnectedAccountRequestSchema)(both)),
    ).toBe(false);
    const { ownerUserId: _ownerUserId, ...withoutOwner } = both;
    expect(
      Result.isSuccess(Schema.decodeUnknownResult(connectAccountRequestSchema)(withoutOwner)),
    ).toBe(false);
  });
});

describe("the login class", () => {
  it("is carried on a connect, a summary and the list, and checked", () => {
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(createConnectedAccountRequestSchema)({
          ...request,
          login: "api-key",
        }),
      ),
    ).toBe(true);
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(createConnectedAccountRequestSchema)({
          ...request,
          login: "key",
        }),
      ),
    ).toBe(false);
    const summary = {
      connectedAccountId: "cacc_1",
      ownerUserId: "user_1",
      provider: "codex",
      name: "api-key",
      kind: "api-key",
      status: "active",
      metadata: {},
      connectedAt: "2026-10-25T00:00:00.000Z",
      updatedAt: "2026-10-25T00:00:00.000Z",
      lastUsedAt: null,
      lastSyncedAt: null,
      login: { kind: "api-key", suffix: "wxyz" },
    };
    expect(
      Schema.decodeUnknownSync(listConnectedAccountsResponseSchema)({
        items: [summary],
        hasApiKeyHistory: true,
      }),
    ).toEqual({ items: [summary], hasApiKeyHistory: true });
  });
});
