import { RunNotFoundError, WorkspaceConflictError } from "@sealant/api-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Sealant } from "../client.js";
import { SessionAttachError } from "../effect/errors.js";
import { SealantApiError, SealantError } from "../errors.js";
import { toSealantError } from "./map-error.js";

describe("toSealantError", () => {
  it("passes through an existing SealantError unchanged", () => {
    const original = new SealantError("already mapped");
    expect(toSealantError(original)).toBe(original);
  });

  it("maps a tagged api error to SealantApiError with code + status", () => {
    const mapped = toSealantError({ _tag: "WorkspaceNotFoundError", message: "nope", status: 404 });
    expect(mapped).toBeInstanceOf(SealantApiError);
    expect(mapped.code).toBe("WorkspaceNotFoundError");
    expect(mapped.message).toBe("nope");
    expect((mapped as SealantApiError).status).toBe(404);
  });

  it("carries a body's stable code as `reason` and the account's `provider`", () => {
    const missing = toSealantError({
      _tag: "WorkspaceNotFoundError",
      message: 'No claude connected account matches "default".',
      code: "connected-account-missing",
      provider: "claude",
      status: 404,
    });
    expect(missing).toBeInstanceOf(SealantApiError);
    expect(missing).toMatchObject({
      code: "WorkspaceNotFoundError",
      reason: "connected-account-missing",
      provider: "claude",
      status: 404,
    });
    const held = toSealantError({
      _tag: "WorkspaceConflictError",
      message: "m",
      code: "home-held",
    });
    expect(held).toMatchObject({ reason: "home-held" });
    expect(held).toMatchObject({ provider: undefined });
    expect(toSealantError({ _tag: "WorkspaceNotFoundError", message: "m" })).toMatchObject({
      reason: undefined,
    });
  });

  it("types the refusal to link a workspace created without resources", () => {
    const refused = toSealantError({
      _tag: "ResourceWorkspaceWithoutResourcesError",
      message: "This workspace was created without resources.",
      code: "workspace-without-resources",
      status: 409,
    });
    expect(refused).toBeInstanceOf(SealantApiError);
    expect(refused).toMatchObject({
      code: "ResourceWorkspaceWithoutResourcesError",
      reason: "workspace-without-resources",
      status: 409,
      message: "This workspace was created without resources.",
    });
  });

  it("gives a contract error the HTTP status its class is answered with", () => {
    expect(toSealantError(new RunNotFoundError({ message: "gone" }))).toMatchObject({
      code: "RunNotFoundError",
      status: 404,
    });
    expect(
      toSealantError(new WorkspaceConflictError({ message: "held", code: "home-held" })),
    ).toMatchObject({ code: "WorkspaceConflictError", reason: "home-held", status: 409 });
    // The SDK's own errors were never an HTTP answer: no status. An attachment's says why it failed.
    expect(
      toSealantError(
        new SessionAttachError({ sessionId: "ses_1", message: "cut", reason: "disconnected" }),
      ),
    ).toMatchObject({ code: "SessionAttachError", reason: "disconnected", status: undefined });
  });

  it("reads status from a nested HTTP response", () => {
    const mapped = toSealantError({
      _tag: "RequestError",
      message: "bad",
      response: { status: 400 },
    });
    expect((mapped as SealantApiError).status).toBe(400);
  });

  it("falls back to a plain SealantError for strings and Errors", () => {
    expect(toSealantError("boom").message).toBe("boom");
    expect(toSealantError(new Error("kaboom")).message).toBe("kaboom");
    expect(toSealantError(undefined).message).toBe("Sealant operation failed.");
  });
});

describe("a contract error through the client", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("rejects with the status the control plane answered", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json({ _tag: "RunNotFoundError", message: "Run run_x not found." }, { status: 404 }),
    );
    const sealant = new Sealant({ baseUrl: "http://stub.invalid" });

    const error = await sealant.runs.get("run_x").catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SealantApiError);
    expect(error).toMatchObject({ code: "RunNotFoundError", status: 404 });
  });
});
