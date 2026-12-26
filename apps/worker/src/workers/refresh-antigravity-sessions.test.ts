import { ANTIGRAVITY_SESSION_REFRESH_HORIZON_MS } from "@sealant/credentials";
import { describe, expect, it } from "vitest";

import { ANTIGRAVITY_SESSION_REFRESH_INTERVAL_MS } from "./refresh-antigravity-sessions.js";

describe("antigravity keep-fresh sweeper", () => {
  it("looks at a login more than once inside its refresh window", () => {
    expect(ANTIGRAVITY_SESSION_REFRESH_INTERVAL_MS).toBeLessThan(
      ANTIGRAVITY_SESSION_REFRESH_HORIZON_MS,
    );
  });
});
