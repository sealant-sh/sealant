import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { Schema } from "effect";
import { describe, expect, it } from "vitest";

const composePath = fileURLToPath(new URL("../../../compose.selfhost.yaml", import.meta.url));

const renderedComposeSchema = Schema.Struct({
  services: Schema.Struct({
    api: Schema.Struct({
      environment: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
      user: Schema.String,
      cap_drop: Schema.Array(Schema.String),
      security_opt: Schema.Array(Schema.String),
      volumes: Schema.Array(
        Schema.Struct({
          type: Schema.String,
          source: Schema.String,
          target: Schema.String,
          read_only: Schema.Boolean,
        }),
      ),
    }),
    web: Schema.Struct({ environment: Schema.Record(Schema.String, Schema.NullOr(Schema.String)) }),
  }),
});

describe("self-host API control socket access", () => {
  // Shells out to `docker compose config`; a cold CLI on a loaded CI runner has taken over 7 s.
  it(
    "renders the least-privilege access required for persisted control sockets",
    { timeout: 60_000 },
    () => {
      const rendered = execFileSync(
        "docker",
        ["compose", "-f", composePath, "config", "--format", "json"],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            BETTER_AUTH_SECRET: "test-better-auth-secret-at-least-32-characters",
            WORKSPACE_SSH_GATEWAY_TOKEN: "test-workspace-ssh-gateway-token",
            SEALANT_WEB_SERVICE_KEY: "test-web-service-key",
            SEALANT_SERVICE_KEYS: "test-mend-service-key",
          },
        },
      );
      const compose = Schema.decodeUnknownSync(renderedComposeSchema)(JSON.parse(rendered));

      // The API holds every service key; the web app presents its own and no other.
      expect(compose.services.api.environment["SEALANT_SERVICE_KEYS"]).toBe(
        "test-web-service-key,test-mend-service-key",
      );
      expect(compose.services.web.environment["CORE_API_SERVICE_KEY"]).toBe("test-web-service-key");
      expect(compose.services.api.user).toBe("0:0");
      expect(compose.services.api.cap_drop).toEqual(["ALL"]);
      expect(compose.services.api.security_opt).toEqual(["no-new-privileges:true"]);
      expect(compose.services.api.volumes).toContainEqual({
        type: "bind",
        source: "/run/sealant/sockets",
        target: "/run/sealant/sockets",
        read_only: true,
      });
      expect(compose.services.api.volumes).not.toContainEqual(
        expect.objectContaining({ target: "/var/run/docker.sock" }),
      );
    },
  );
});
