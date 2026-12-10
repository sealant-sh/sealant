import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const scriptPath = fileURLToPath(new URL("./source-maps.mjs", import.meta.url));

describe("source-maps.mjs", () => {
  it("invokes @sentry/cli via its named export, warns on upload failure, and removes .map files", () => {
    const dir = mkdtempSync(join(tmpdir(), "sealant-web-sourcemaps-"));
    try {
      const jsFile = join(dir, "app.js");
      const mapFile = join(dir, "app.js.map");
      writeFileSync(jsFile, "console.log('ok');\n//# sourceMappingURL=app.js.map\n");
      writeFileSync(mapFile, JSON.stringify({ version: 3, sources: ["app.ts"], mappings: "AAAA" }));

      const result = spawnSync(process.execPath, [scriptPath, dir], {
        encoding: "utf8",
        env: {
          ...process.env,
          SENTRY_AUTH_TOKEN: "test-token",
          SENTRY_URL: "http://127.0.0.1:1",
          SENTRY_ORG: "sealant",
          SENTRY_RELEASE: "sealant-web@0.40.1",
        },
      });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).not.toContain("SentryCli.getPath is not a function");
      expect(result.stdout).toContain(
        "::warning::[source-maps] sentry-cli sourcemaps upload failed",
      );
      expect(result.stdout).toContain("[source-maps] removed 1 source map(s) from dist/client.");
      expect(existsSync(mapFile)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
