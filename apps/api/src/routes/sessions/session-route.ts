/**
 * What the raw session routes (the attach socket and the output stream) do before they serve: the
 * request budget, the caller and the session, refused the way the contract's routes refuse.
 */
import {
  RequestRefusedError,
  SessionBadRequestError,
  SessionForbiddenError,
  SessionNotFoundError,
  SessionUnauthorizedError,
} from "@sealant/api-contracts";
import type { AccessTokenScope, WorkspaceSession } from "@sealant/db";
import { Effect } from "effect";
import { HttpRouter, type HttpServerRequest, HttpServerResponse } from "effect/http";

import { admitRawRequest } from "../../services/service-principals.js";
import { authorize, requireSession, type SessionPrincipal } from "./sessions.module.js";

export type SessionRouteAdmission =
  | { readonly _tag: "Refused"; readonly response: HttpServerResponse.HttpServerResponse }
  | {
      readonly _tag: "Admitted";
      readonly session: WorkspaceSession;
      readonly principal: SessionPrincipal;
      readonly url: URL;
    };

const refused = (status: number, message: string): SessionRouteAdmission => ({
  _tag: "Refused",
  response: HttpServerResponse.text(message, { status }),
});

const statusOf = (error: unknown): number =>
  error instanceof SessionUnauthorizedError
    ? 401
    : error instanceof SessionForbiddenError
      ? 403
      : error instanceof SessionNotFoundError
        ? 404
        : error instanceof SessionBadRequestError || error instanceof RequestRefusedError
          ? 400
          : 500;

/**
 * Admits a request for `/v1/sessions/:sessionId/...` holding `requiredScope`. The bearer is the
 * `Authorization` header, else `?token=`, which a browser `EventSource` or `WebSocket` (they cannot
 * send headers) and older SDKs use; `?ownerUserId=` names the owner a service key acts for.
 */
export const admitSessionRoute = Effect.fnUntraced(function* (
  request: HttpServerRequest.HttpServerRequest,
  requiredScope: AccessTokenScope,
) {
  const url = new URL(request.url, "http://localhost");
  const ownerUserId = url.searchParams.get("ownerUserId") ?? undefined;
  const budgetRefusal = yield* admitRawRequest(ownerUserId);
  if (budgetRefusal !== undefined) {
    return { _tag: "Refused", response: budgetRefusal } satisfies SessionRouteAdmission;
  }

  const params = yield* HttpRouter.params;
  const sessionId = params["sessionId"];
  if (sessionId === undefined) return refused(400, "missing sessionId");

  const queryToken = url.searchParams.get("token");
  const authorization =
    request.headers["authorization"] ?? (queryToken === null ? undefined : `Bearer ${queryToken}`);
  return yield* authorize({
    headers: authorization === undefined ? {} : { authorization },
    requiredScope,
    assertedOwnerUserId: ownerUserId,
  }).pipe(
    Effect.flatMap((principal) =>
      Effect.map(
        requireSession(sessionId, principal),
        (session): SessionRouteAdmission => ({ _tag: "Admitted", session, principal, url }),
      ),
    ),
    Effect.catch((error) => Effect.succeed(refused(statusOf(error), error.message))),
  );
});

/** Whether `principal` may type into, resize or signal a session: `session:input`. */
export const mayDriveSession = (principal: SessionPrincipal): boolean =>
  principal.tokenScopes === undefined || principal.tokenScopes.includes("session:input");

/**
 * A sequence cursor from the query string: absent, or a decimal integer of at least 0. `null`
 * when present but malformed.
 */
export const parseCursor = (raw: string | null | undefined): bigint | undefined | null => {
  if (raw === null || raw === undefined) return undefined;
  return /^\d+$/.test(raw) ? BigInt(raw) : null;
};
