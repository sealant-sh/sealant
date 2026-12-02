/**
 * Opening a session against a recording daemon and in-memory rows: the arguments reach sealantd as
 * the argv array they arrived as (no trimming, no shell string, the empty and the multi-line kept);
 * a daemon's refusal settles the run and the session; and an open whose answer was lost is never
 * taken for a refusal: the daemon is asked again, a leader it reports is the session's, and one it
 * cannot report about stays open for a close to find and stop.
 */
import { SealantControlError } from "@sealant/workspaces";
import { Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";

import { close, create, harness, LEADER, listedLeader, transportLost } from "./sessions.fixture.js";

describe("a session's arguments", () => {
  it("reach the daemon as an argv array, byte for byte", async () => {
    const argv = ["bash", "-lc", "\n echo hi\n  echo there\n", "", "  padded  "];
    const h = harness({ open: () => Effect.succeed(LEADER), list: () => Effect.succeed([]) });

    expect(Exit.isSuccess(await create(argv, h))).toBe(true);

    expect(h.recorded.opened).toHaveLength(1);
    expect(h.recorded.opened[0]?.shell).toBe("bash");
    expect(h.recorded.opened[0]?.args).toEqual([
      "-lc",
      "\n echo hi\n  echo there\n",
      "",
      "  padded  ",
    ]);
    // The repositories withhold everything after argv[0] (`describeArguments`); they are handed
    // the words unchanged, so the lengths they keep are the real ones.
    expect(h.recorded.runCommands).toEqual([
      { executable: "bash", args: argv.slice(1), cwd: "/workspace/repo" },
    ]);
    expect(h.recorded.stored[0]?.argv).toEqual(argv);
  });
});

describe("opening a session's leader", () => {
  it("settles the run and the session when the daemon refuses to start the program", async () => {
    const h = harness({
      open: () =>
        Effect.fail(
          new SealantControlError({
            operation: "openSession",
            code: 4,
            message: "/bin/true: Argument list too long (os error 7)",
          }),
        ),
      list: () => Effect.die("a refusal is not asked about again"),
    });

    const exit = await create(["/bin/true", "secret-argument"], h);

    expect(JSON.stringify(exit)).toContain("SessionBadGatewayError");
    // Both settled, together.
    expect(h.recorded.settled).toEqual([
      "session failed",
      "run failed: Failed to open the pty session: /bin/true: Argument list too long (os error 7)",
    ]);
  });

  it("takes the leader the daemon reports when the open's answer was lost", async () => {
    const h = harness({ open: () => Effect.fail(transportLost()), list: listedLeader });

    const exit = await create(["bash", "-lc", "sleep 600"], h);

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(h.recorded.row).toMatchObject({
      status: "running",
      daemonSessionId: LEADER.sessionId,
      daemonProcessId: LEADER.processId,
    });
    expect(h.recorded.settled).toEqual([]);
  });

  it("settles both when the answer was lost and the daemon reports no leader for the run", async () => {
    const h = harness({
      open: () => Effect.fail(transportLost()),
      list: () => Effect.succeed([]),
    });

    const exit = await create(["bash", "-lc", "true"], h);

    expect(JSON.stringify(exit)).toContain("SessionBadGatewayError");
    // Both settled, together.
    expect(h.recorded.settled).toEqual([
      "session failed",
      "run failed: Failed to open the pty session: connection closed",
    ]);
  });

  it("leaves both open when the daemon cannot say; a close then waits for it, and stops the leader once it can", async () => {
    let reachable = false;
    const h = harness({
      open: () => Effect.fail(transportLost()),
      list: (opened) => (reachable ? listedLeader(opened) : Effect.fail(transportLost())),
    });

    const exit = await create(["bash", "-lc", "sleep 600"], h);

    expect(JSON.stringify(exit)).toContain("Whether it started is unknown");
    expect(h.recorded.settled).toEqual([]);
    expect(h.recorded.row).toMatchObject({ status: "starting", daemonSessionId: null });

    // A close the daemon cannot answer changes nothing and says so: the leader may run.
    const sessionId = h.recorded.row?.id ?? "";
    const unanswered = await close(sessionId, h);
    expect(JSON.stringify(unanswered)).toContain("whether its program runs is unknown");
    expect(h.recorded.settled).toEqual([]);
    expect(h.recorded.closed).toEqual([]);
    expect(h.recorded.row).toMatchObject({ status: "starting", daemonSessionId: null });

    reachable = true;
    const closed = await close(sessionId, h);

    expect(Exit.isSuccess(closed)).toBe(true);
    expect(h.recorded.closed).toEqual([LEADER.sessionId]);
    expect(h.recorded.row).toMatchObject({
      status: "exited",
      daemonSessionId: LEADER.sessionId,
      daemonProcessId: LEADER.processId,
    });
  });
});
