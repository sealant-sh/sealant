/**
 * Guards the `@sealant/sdk/effect` subpath: imports go through the package `exports` map (self-
 * reference), not a relative path, so this fails if the subpath wiring breaks — the exact regression
 * that shipped 0.4.0 with the Effect core present in `dist/` but unaddressable.
 */
import { describe, expect, it } from "@effect/vitest";
import * as effectSubpath from "@sealant/sdk/effect";
import { Effect } from "effect";

describe("@sealant/sdk/effect subpath", () => {
  it("exposes the client service, layer, runtime, and operations", () => {
    expect(effectSubpath.SealantApiClient).toBeDefined();
    expect(typeof effectSubpath.SealantApiClientLayer.layerFromInternalConfig).toBe("function");
    expect(typeof effectSubpath.SealantConfigLayer.layer).toBe("function");
    expect(typeof effectSubpath.makeSdkRuntime).toBe("function");
    expect(typeof effectSubpath.resolveInternalConfig).toBe("function");
    expect(typeof effectSubpath.createWorkspaceOp).toBe("function");
    expect(typeof effectSubpath.createRunOp).toBe("function");
    expect(typeof effectSubpath.getRunTimelineOp).toBe("function");
    expect(typeof effectSubpath.stopWorkspaceOp).toBe("function");
    expect(typeof effectSubpath.restartWorkspaceOp).toBe("function");
    expect(typeof effectSubpath.expireWorkspaceOp).toBe("function");
    expect(typeof effectSubpath.createWorkspace).toBe("function");
    expect(typeof effectSubpath.stopWorkspace).toBe("function");
    expect(typeof effectSubpath.runRecordCommands).toBe("function");
    expect(typeof effectSubpath.runRecordTranscript).toBe("function");
    expect(typeof effectSubpath.runRecordLoss).toBe("function");
  });

  it("exposes the services, their layers, the context references and the SDK's errors", () => {
    for (const service of [
      effectSubpath.SealantEvents,
      effectSubpath.Workspaces,
      effectSubpath.Runs,
      effectSubpath.Sessions,
      effectSubpath.SealantConfig,
    ]) {
      expect(service).toBeDefined();
    }
    expect(effectSubpath.SealantLayer).toBeDefined();
    expect(effectSubpath.SealantLayerNoInfra).toBeDefined();
    expect(effectSubpath.WorkspacesLayer.layer).toBeDefined();
    expect(effectSubpath.SessionsLayer.layerNoDeps).toBeDefined();
    expect(effectSubpath.ActingOwner).toBeDefined();
    expect(effectSubpath.RequestPriority).toBeDefined();
    expect(new effectSubpath.SessionAttachError({ sessionId: "s", message: "m" })).toBeInstanceOf(
      Error,
    );
  });

  it("is re-exported from the package root as SealantEffect", async () => {
    const root = await import("@sealant/sdk");
    expect(root.SealantEffect.Workspaces).toBe(effectSubpath.Workspaces);
  });

  it("exposes the scope operations, as it does every other namespace's", () => {
    expect(typeof effectSubpath.ensureResourceDomainOp).toBe("function");
    expect(typeof effectSubpath.getResourceDomainOp).toBe("function");
    expect(typeof effectSubpath.grantResourceDomainMemberOp).toBe("function");
    expect(typeof effectSubpath.revokeResourceDomainMemberOp).toBe("function");
    expect(typeof effectSubpath.getResourceDomainMemberOp).toBe("function");
    expect(typeof effectSubpath.listResourceDomainMembersOp).toBe("function");
  });

  it.effect("exposes the typed contract errors for catchTag matching", () =>
    Effect.gen(function* () {
      const recovered = yield* Effect.fail(
        new effectSubpath.RunNotFoundError({ message: "gone" }),
      ).pipe(Effect.catchTag("RunNotFoundError", (error) => Effect.succeed(error.message)));
      expect(recovered).toBe("gone");
      expect(new effectSubpath.WorkspaceNotFoundError({ message: "gone" })).toBeInstanceOf(Error);
    }),
  );
});
