/**
 * A route's 500 carries the sentence the route wrote, never the failure's own message. A failed
 * query's message is Drizzle's `Failed query: <sql>\nparams: <values>`, which a repository copies
 * into its error, so copying that again would hand the caller the SQL and every value bound to it.
 * The server's log keeps the whole failure.
 */
import { afterAll, describe, expect, it } from "@effect/vitest";
import { SshKeyInternalServerError } from "@sealant/api-contracts";
import { SshKeyRepo, SshKeyRepoUnexpectedError, type SshKeyRepoService } from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import { Cause, Effect, Layer, Logger } from "effect";

import { serveControlPlane } from "./control-plane.fixture.js";
import { internalErrors } from "./internal-error.js";
import { SshKeysHandlers } from "./ssh-keys/ssh-keys.http-api.js";

const SQL = 'select "id", "public_key" from "ssh_keys" where "owner_user_id" = $1';
const PARAM = "usr_param_value_7f3a";

/** What an `SshKeyRepo` read fails with when Postgres refuses the query, as the repo builds it. */
const queryFailure = () => {
  const driverError = new Error(`Failed query: ${SQL}\nparams: ${PARAM}`, {
    cause: Object.assign(new Error("canceling statement due to statement timeout"), {
      code: "57014",
    }),
  });
  return new SshKeyRepoUnexpectedError({
    operation: "listSshKeysByOwner",
    message: driverError.message,
    cause: driverError,
  });
};

const failingRepo = Layer.succeed(
  SshKeyRepo,
  fakeService<SshKeyRepoService>({ listSshKeysByOwner: () => Effect.fail(queryFailure()) }),
);

const { handler, dispose } = serveControlPlane({
  groups: ["sshKeys"],
  handlers: SshKeysHandlers,
  provides: failingRepo,
});
afterAll(() => dispose());

describe("a route whose query fails", () => {
  it("answers 500 with the route's own sentence, naming no SQL and no parameter", async () => {
    const response = await handler(new Request(`http://localhost/v1/ssh-keys?ownerUserId=usr_a`));
    const body = await response.text();

    expect(response.status).toBe(500);
    expect(JSON.parse(body)).toMatchObject({
      _tag: "SshKeyInternalServerError",
      message: "Failed to list SSH keys.",
    });
    expect(body).not.toContain("Failed query");
    expect(body).not.toContain("ssh_keys");
    expect(body).not.toContain(PARAM);
  });
});

describe("internalErrors", () => {
  it.effect("logs the failure with its cause and fails with only the route's sentence", () =>
    Effect.gen(function* () {
      const logged: Array<{ readonly message: unknown; readonly cause: Cause.Cause<unknown> }> = [];
      const capture = Logger.make(({ message, cause }) => {
        logged.push({ message, cause });
      });
      const { withInternalError } = internalErrors(
        (message) => new SshKeyInternalServerError({ message }),
      );

      const failure = yield* withInternalError(
        Effect.fail(queryFailure()),
        "Failed to list SSH keys.",
      ).pipe(Effect.flip, Effect.provide(Logger.layer([capture])));

      expect(failure).toEqual(
        new SshKeyInternalServerError({ message: "Failed to list SSH keys." }),
      );
      expect(logged).toHaveLength(1);
      expect(logged[0]?.message).toEqual(["Failed to list SSH keys."]);
      const loggedError = Cause.squash(logged[0]?.cause ?? Cause.empty);
      expect(loggedError).toBeInstanceOf(SshKeyRepoUnexpectedError);
      expect(loggedError).toMatchObject({ message: expect.stringContaining(PARAM) });
    }),
  );
});
