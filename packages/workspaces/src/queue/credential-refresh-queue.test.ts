/**
 * The credential-refreshes message codec: a request round-trips, and a malformed message is
 * rejected before it reaches the worker (it dead-letters; the worker's sweep still refreshes).
 */
import { describe, expect, it } from "vitest";

import {
  credentialRefreshQueue,
  credentialRefreshRequestedMessageKind,
  parseCredentialRefreshRequestedMessage,
} from "./credential-refresh-queue.js";

const base = { kind: credentialRefreshRequestedMessageKind, connectedAccountId: "cacc_1" };

describe("parseCredentialRefreshRequestedMessage", () => {
  it("round-trips a request and drops what it does not name", () => {
    expect(parseCredentialRefreshRequestedMessage({ ...base, extra: "ignored" })).toEqual(base);
  });

  it("rejects an unexpected kind, a missing account, and a message that is not an object", () => {
    expect(() =>
      parseCredentialRefreshRequestedMessage({ ...base, kind: "boat.resource-link.changed" }),
    ).toThrow(/unexpected kind/);
    expect(() =>
      parseCredentialRefreshRequestedMessage({ ...base, connectedAccountId: "" }),
    ).toThrow(/missing connectedAccountId/);
    expect(() => parseCredentialRefreshRequestedMessage(null)).toThrow(/not an object/);
  });

  it("keeps one waiting message per account", () => {
    expect(credentialRefreshQueue.collapseWaiting).toBe(true);
  });
});
