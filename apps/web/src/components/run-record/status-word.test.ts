import { describe, expect, it } from "vitest";

import { runExitLabel, runStatusPresentation } from "./status-word";

describe("a completed run's status", () => {
  it("shows the exit code its program exited with", () => {
    const run = { status: "completed", exitCode: 0 } as const;
    expect(runStatusPresentation(run)).toEqual({ tone: "observed", word: "Completed · observed" });
    expect(runExitLabel(run)).toBe("exit 0");
  });

  it("names the signal that ended its program, never an exit code", () => {
    const run = { status: "completed", exitSignal: 1 } as const;
    expect(runStatusPresentation(run)).toEqual({ tone: "observed", word: "Ended · SIGHUP" });
    expect(runExitLabel(run)).toBe("signal 1 (SIGHUP)");
  });

  it("says nothing recorded how it ended, and claims no observed result, when nothing did", () => {
    const run = { status: "completed" } as const;
    expect(runStatusPresentation(run)).toEqual({ tone: "open", word: "Ended · exit not recorded" });
    expect(runExitLabel(run)).toBeUndefined();
  });
});
