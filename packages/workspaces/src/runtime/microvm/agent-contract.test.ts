import { Result, Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  agentHealthResponseSchema,
  agentLaunchRequestSchema,
  DOCKER_AGENT_CONTRACT_VERSION,
  DOCKER_SOCKET_PATH,
  runHookPayloadSchema,
} from "./agent-contract.js";

const runFields = {
  runId: "run-1",
  launchSecret: "a".repeat(64),
};

const launchFields = {
  runId: "run-1",
  controlToken: "control-token",
  flushTimeoutMs: 50_000,
  bootEnv: {},
};

describe("MicroVM agent contract", () => {
  it("keeps the v1 non-Docker wire shapes unchanged", () => {
    expect(Schema.decodeUnknownSync(runHookPayloadSchema)({ version: 1, ...runFields })).toEqual({
      version: 1,
      ...runFields,
    });
    expect(
      Schema.decodeUnknownSync(agentLaunchRequestSchema)({ version: 1, ...launchFields }),
    ).toEqual({
      version: 1,
      ...launchFields,
    });
    expect(
      Schema.decodeUnknownSync(agentHealthResponseSchema)({ booted: true, controlSocket: true }),
    ).toEqual({
      booted: true,
      controlSocket: true,
    });
  });

  it("carries a bounded tail of the daemon's output with its exit, and still reads an exit without one", () => {
    const exit = { code: 1, signal: null };
    expect(
      Schema.decodeUnknownSync(agentHealthResponseSchema)({
        booted: true,
        controlSocket: false,
        daemonExit: exit,
      }),
    ).toEqual({ booted: true, controlSocket: false, daemonExit: exit });
    const withOutput = { ...exit, output: "dotfiles: stow failed" };
    expect(
      Schema.decodeUnknownSync(agentHealthResponseSchema)({
        booted: true,
        controlSocket: false,
        daemonExit: withOutput,
      }),
    ).toEqual({ booted: true, controlSocket: false, daemonExit: withOutput });
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(agentHealthResponseSchema)({
          booted: true,
          controlSocket: false,
          daemonExit: { ...exit, output: "x".repeat(4097) },
        }),
      ),
    ).toBe(false);
  });

  it("requires Docker explicitly in both v2 launch phases", () => {
    const services = { docker: "required" } as const;
    expect(
      Schema.decodeUnknownSync(runHookPayloadSchema)({
        version: DOCKER_AGENT_CONTRACT_VERSION,
        ...runFields,
        services,
      }),
    ).toEqual({ version: 2, ...runFields, services });
    expect(
      Schema.decodeUnknownSync(agentLaunchRequestSchema)({
        version: DOCKER_AGENT_CONTRACT_VERSION,
        ...launchFields,
        services,
      }),
    ).toEqual({ version: 2, ...launchFields, services });
    expect(() =>
      Schema.decodeUnknownSync(runHookPayloadSchema)({
        version: DOCKER_AGENT_CONTRACT_VERSION,
        ...runFields,
      }),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(agentLaunchRequestSchema)({ version: 1, ...launchFields, services }),
    ).toThrow();
  });

  it("accepts only bounded Docker lifecycle states in v2 health", () => {
    const base = {
      version: DOCKER_AGENT_CONTRACT_VERSION,
      booted: true,
      controlSocket: false,
    } as const;
    expect(
      Schema.decodeUnknownSync(agentHealthResponseSchema)({
        ...base,
        services: { docker: { status: "starting" } },
      }),
    ).toEqual({ ...base, services: { docker: { status: "starting" } } });
    expect(
      Schema.decodeUnknownSync(agentHealthResponseSchema)({
        ...base,
        controlSocket: true,
        services: { docker: { status: "ready", socket: DOCKER_SOCKET_PATH } },
      }),
    ).toMatchObject({ services: { docker: { status: "ready" } } });
    expect(
      Schema.decodeUnknownSync(agentHealthResponseSchema)({
        ...base,
        services: {
          docker: {
            status: "failed",
            reason: "probe-failed",
            code: null,
            signal: null,
            probe: { reason: "spawn-failed", code: "ENOENT", signal: null },
          },
        },
      }),
    ).toMatchObject({
      services: {
        docker: {
          status: "failed",
          reason: "probe-failed",
          probe: { reason: "spawn-failed", code: "ENOENT" },
        },
      },
    });
    expect(
      Schema.decodeUnknownSync(agentHealthResponseSchema)({
        ...base,
        services: {
          docker: {
            status: "failed",
            reason: "directory-preparation-failed",
            code: null,
            signal: null,
          },
        },
      }),
    ).toMatchObject({
      services: { docker: { status: "failed", reason: "directory-preparation-failed" } },
    });
    // A failure may say what the engine is made of and the failing command's last output, bounded
    // (sealant redacts it before it enters a diagnostic); never an unbounded daemon log.
    const failedWith = (output: string) => ({
      ...base,
      services: {
        docker: {
          status: "failed",
          reason: "container-probe-failed",
          code: null,
          signal: null,
          output,
        },
      },
    });
    expect(
      Schema.decodeUnknownSync(agentHealthResponseSchema)(
        failedWith("containerd: /usr/local/bin/containerd v2"),
      ),
    ).toMatchObject({
      services: { docker: { reason: "container-probe-failed" } },
    });
    expect(() =>
      Schema.decodeUnknownSync(agentHealthResponseSchema)(failedWith("x".repeat(4097))),
    ).toThrow();
  });
});
