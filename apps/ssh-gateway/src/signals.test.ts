/**
 * An SSH client's signal reaches what its channel runs, as sealantd numbers it: a shell through its
 * session (sealantd keeps no shell leader in its process registry), an exec through its process.
 */
import { Signal } from "@sealant/runtime-protocol";
import { describe, expect, it } from "vitest";

import { forwardSshSignal, type SignalTarget } from "./signals.js";

const recording = () => {
  const sent: Array<readonly [string, string, number]> = [];
  const target: SignalTarget = {
    signalSession: async (sessionId, signal) => {
      sent.push(["session", sessionId, signal]);
    },
    signalProcess: async (processId, signal) => {
      sent.push(["process", processId, signal]);
    },
  };
  return { target, sent };
};

describe("an SSH client's signal", () => {
  it("reaches a shell through its session, with the wire value", async () => {
    const { target, sent } = recording();
    await forwardSshSignal(target, "INT", {
      shell: { sessionId: "sess-1" },
      exec: undefined,
    });
    await forwardSshSignal(target, "SIGTERM", { shell: { sessionId: "sess-1" } });
    expect(sent).toEqual([
      ["session", "sess-1", Signal.INT],
      ["session", "sess-1", Signal.TERM],
    ]);
  });

  it("reaches an exec through its process", async () => {
    const { target, sent } = recording();
    await forwardSshSignal(target, "TERM", { exec: { processId: "proc-1" } });
    expect(sent).toEqual([["process", "proc-1", Signal.TERM]]);
  });

  it("sends nothing for a signal sealantd cannot deliver, or a channel that runs nothing", () => {
    const { target, sent } = recording();
    expect(forwardSshSignal(target, "SEGV", { shell: { sessionId: "sess-1" } })).toBeUndefined();
    expect(forwardSshSignal(target, "INT", {})).toBeUndefined();
    expect(sent).toEqual([]);
  });
});
