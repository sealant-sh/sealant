import { describe, expect, it } from "vitest";

import { listWorkspacesResponseSchema } from "./workspaces.js";

describe("listWorkspacesResponseSchema", () => {
  it("accepts a retained workspace, whose executor is kept for recovery", () => {
    const parsed = listWorkspacesResponseSchema.safeParse({
      items: [
        {
          workspaceId: "ws_1",
          name: "kept",
          ownerUserId: "user_1",
          status: "retained",
          runtime: {
            adapter: "boat",
            resourceId: "vm_1",
            reference: "vm_1",
            status: "retained",
          },
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
        },
      ],
    });

    expect(parsed.success).toBe(true);
  });
});
