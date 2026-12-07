import { timingSafeEqual } from "node:crypto";

/**
 * Service principals — trusted products (Mend) that act on behalf of any owner.
 *
 * `SEALANT_SERVICE_KEYS` holds comma-separated bearer secrets. When at least one is configured the
 * control plane is CLOSED: every `/v1` request must authenticate, and a service key is the only
 * credential that may assert an arbitrary `ownerUserId` (the payload/query field every owned
 * endpoint already carries — nothing about the contract shapes changes). The two other
 * credentials keep their narrower meaning: scoped user access tokens authenticate the session
 * surface on their own (a paired phone never holds a service key), and the SSH gateway routes
 * keep their shared secret.
 *
 * Without keys the process refuses to start ({@link resolveAuthPosture}). The one exception is
 * explicit and development-only: `SEALANT_ALLOW_OPEN_API=true` outside `NODE_ENV=production`
 * serves the open pre-auth model, for a control plane on a developer's loopback.
 *
 * Matching is constant-time per key; keys never appear in logs or responses.
 */
import { BudgetExceededError, PersonId } from "@sealant/api-contracts";
import { Context, Effect, Option, Schema } from "effect";
import {
  HttpMiddleware,
  HttpServerRequest,
  HttpServerResponse,
  type HttpServerResponse as HttpServerResponseType,
} from "effect/http";

import {
  makeRateWindow,
  bearerSubject,
  budgetMessage,
  rateDecision,
  type RateWindow,
} from "./budgets.js";

export interface ServicePrincipals {
  /** True when the deployment requires authentication on the control plane. */
  readonly enabled: boolean;
  /** Whether the presented bearer secret is one of the configured service keys. */
  readonly matches: (secret: string) => boolean;
  /** Which key matched, as its position in the list: a stable subject that is never the secret. */
  readonly indexOf: (secret: string) => number | undefined;
}

export const parseServiceKeys = (raw: string | undefined): ReadonlyArray<string> =>
  raw === undefined
    ? []
    : raw
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0);

export const makeServicePrincipals = (raw: string | undefined): ServicePrincipals => {
  const keys = parseServiceKeys(raw).map((key) => Buffer.from(key, "utf8"));
  const indexOf = (secret: string): number | undefined => {
    const candidate = Buffer.from(secret, "utf8");
    // Compare against EVERY key so the time taken does not reveal which one (if any) matched.
    let matched: number | undefined;
    keys.forEach((key, index) => {
      if (key.length === candidate.length && timingSafeEqual(key, candidate)) {
        matched ??= index;
      }
    });
    return matched;
  };
  return {
    enabled: keys.length > 0,
    matches: (secret) => indexOf(secret) !== undefined,
    indexOf,
  };
};

/** How this process authenticates `/v1`, or why it must not start. */
export type AuthPosture =
  | { readonly kind: "closed" }
  | { readonly kind: "open" }
  | { readonly kind: "refused"; readonly message: string };

/**
 * Fail closed (CORE-01). Service keys close the control plane. Without them the only way to start
 * is the explicit development exception, and a production process never takes it: a missing
 * secret in a deployment must stop the rollout, not publish every owner's workspaces.
 */
export const resolveAuthPosture = (input: {
  readonly serviceKeys: string | undefined;
  readonly nodeEnv: "development" | "test" | "production";
  readonly allowOpenApi: boolean;
}): AuthPosture => {
  if (parseServiceKeys(input.serviceKeys).length > 0) return { kind: "closed" };
  if (input.nodeEnv === "production") {
    return {
      kind: "refused",
      message: input.allowOpenApi
        ? "SEALANT_SERVICE_KEYS is unset and SEALANT_ALLOW_OPEN_API is not honoured with NODE_ENV=production. Set SEALANT_SERVICE_KEYS to one or more comma-separated secrets and give one to each trusted caller."
        : "SEALANT_SERVICE_KEYS is unset. Set it to one or more comma-separated secrets and give one to each trusted caller (the web app: CORE_API_SERVICE_KEY; an SDK client: apiKey).",
    };
  }
  if (!input.allowOpenApi) {
    return {
      kind: "refused",
      message:
        "SEALANT_SERVICE_KEYS is unset. Set it, or for a control plane on your own loopback set SEALANT_ALLOW_OPEN_API=true (development only: every /v1 route is then served without a credential).",
    };
  }
  return { kind: "open" };
};

/**
 * Who the transport gate admitted (CORE-03). Handlers read it to narrow what a credential may do;
 * none of them widens on it.
 *
 * - `service`: a service key. A trusted product, acting for the owner it names on every call.
 * - `gateway`: the SSH gateway's shared secret. A separate, narrower authority than a service key:
 *   it resolves keys and targets, and records the interactive runs of the sessions it carries.
 *   It can not create workspaces, read records or touch another harness's runs.
 * - `bearer`: some bearer on the session surface; the session handlers validate it themselves.
 * - `open`: the development exception, no credential.
 * - `none`: the default outside a request (unit tests of module functions).
 */
export type RequestPrincipal =
  | { readonly kind: "service" }
  | { readonly kind: "gateway" }
  | { readonly kind: "internal-node-bridge" }
  | { readonly kind: "bearer" }
  | { readonly kind: "open" }
  | { readonly kind: "none" };

export const CurrentPrincipal = Context.Reference<RequestPrincipal>(
  "@sealant/api/services/service-principals/CurrentPrincipal",
  { defaultValue: () => ({ kind: "none" }) },
);

/**
 * Whether the principal may act for any owner: a service key, or the open development mode. An
 * allowlist, so `none` (no gate ran), the gateway, a bearer and any kind added later are refused.
 */
export const actsForAnyOwner = (principal: RequestPrincipal): boolean =>
  principal.kind === "service" || principal.kind === "open";

/**
 * Fails with `refuse()` unless the current principal acts for any owner ({@link actsForAnyOwner}).
 * Every route that needs a service key goes through this one guard, so none of them can fail open.
 */
export const requireServiceKeyOr = <E>(refuse: () => E): Effect.Effect<void, E> =>
  Effect.gen(function* () {
    if (!actsForAnyOwner(yield* CurrentPrincipal)) return yield* Effect.fail(refuse());
  });

/** The bearer secret a request presents: the `Authorization` header, or `?token=` for WebSockets. */
export const bearerSecretOf = (input: {
  readonly authorization: string | undefined;
  readonly queryToken: string | null;
}): string | undefined => {
  const header = input.authorization?.trim();
  if (header !== undefined && header.length > 0) {
    const match = /^Bearer\s+(.+)$/i.exec(header);
    return match?.[1]?.trim();
  }
  const token = input.queryToken?.trim();
  return token === undefined || token.length === 0 ? undefined : token;
};

/** Routes that never require a credential: liveness, readiness and the generated docs. */
const isPublicPath = (pathname: string): boolean =>
  pathname === "/" ||
  pathname === "/healthz" ||
  pathname === "/readyz" ||
  pathname === "/openapi.json" ||
  pathname === "/docs" ||
  pathname.startsWith("/docs/");

/**
 * GitHub delivers webhooks with no bearer it could be given. The delivery's HMAC signature is the
 * credential, and the handler verifies it (and answers 503 without a configured secret) before it
 * reads the payload. Exactly this method and path, nothing under it.
 */
const isSignedWebhook = (method: string, pathname: string): boolean =>
  method === "POST" && pathname === "/v1/github/webhooks";

/**
 * Single-use pairing code exchange (`mend node pair`, ADR 0030). Carries no service key; the
 * handler atomically validates and consumes the 5-minute pairing code (and answers 401 otherwise).
 */
const isNodePairingExchange = (method: string, pathname: string): boolean =>
  method === "POST" && pathname === "/v1/nodes/pairings/exchange";

/**
 * Paired compute node outbound WSS (`mend node up`, ADR 0030). Authenticated strictly via an
 * `Authorization: Bearer` node token validated by `NodePairingService.authenticateNodeToken`.
 */
const isNodeConnectRoute = (method: string, pathname: string): boolean =>
  method === "GET" && pathname === "/v1/nodes/connect";

/**
 * Authenticated read-only OCI image pull proxy for paired compute nodes (ADR 0030, SLNT-1583).
 * Authenticated strictly via `Authorization: Bearer <node-token>` (never `?token=`).
 */
const isNodeImagePullRoute = (method: string, pathname: string): boolean =>
  method === "GET" && /^\/v1\/nodes\/images\/[^/]+\/(?:manifest|archive)$/.test(pathname);

/**
 * Internal worker <-> API bridge routes for paired compute nodes (ADR 0030, SLNT-1583).
 * Strictly authenticated by `x-sealant-internal-token` (constant-time match against
 * `SEALANT_INTERNAL_NODE_BRIDGE_TOKEN`), even when open dev mode is enabled.
 */
export const isInternalNodeBridgeRoute = (method: string, pathname: string): boolean =>
  (method === "GET" && pathname === "/internal/nodes/events") ||
  (method === "GET" && /^\/internal\/nodes\/[^/]+\/connection$/.test(pathname)) ||
  (method === "POST" && /^\/internal\/nodes\/[^/]+\/rpc$/.test(pathname)) ||
  (method === "GET" && /^\/internal\/nodes\/[^/]+\/streams$/.test(pathname)) ||
  (method === "POST" && /^\/internal\/nodes\/[^/]+\/resource-tunnels\/reserve$/.test(pathname)) ||
  (method === "GET" && /^\/internal\/nodes\/[^/]+\/resource-tunnels$/.test(pathname));

/** The session surface: a scoped user access token is a complete credential here. */
const isSessionSurface = (pathname: string): boolean =>
  pathname.startsWith("/v1/sessions") || /^\/v1\/workspaces\/[^/]+\/forward$/.test(pathname);

const refusesAfterUpgrade = (pathname: string): boolean =>
  /^\/v1\/workspaces\/[^/]+\/forward\/v2$/.test(pathname);

export type Admission =
  | { readonly kind: "admitted"; readonly principal: RequestPrincipal }
  | { readonly kind: "unauthorized"; readonly message: string }
  | {
      readonly kind: "budget-exceeded";
      readonly message: string;
      readonly error: BudgetExceededError;
    };

export const ForwardAdmission = Context.Reference<
  (secret: string | undefined, ownerUserId?: string) => Admission
>("@sealant/api/services/service-principals/ForwardAdmission", {
  defaultValue: () => () => ({
    kind: "unauthorized",
    message: "This route is served only behind the authentication gate.",
  }),
});

/** A request that reached an owner's budget check without passing the authentication gate. */
export interface UngatedRequest {
  readonly kind: "ungated";
  readonly message: string;
}

/** Why a request is refused before its work: its budget is spent, or it never passed the gate. */
export type OwnerAdmissionRefusal = BudgetExceededError | UngatedRequest;

/** Admits every owner without counting: the open deployment, public paths and signed webhooks. */
export const admitEveryOwner = (): OwnerAdmissionRefusal | undefined => undefined;

/**
 * Request-local service-key scope check. The authentication gate installs it for every request it
 * lets through; a request it never saw is refused, so a route served without the gate cannot skip
 * the budget.
 */
export const RequestOwnerAdmission = Context.Reference<
  (ownerUserId: string | undefined) => OwnerAdmissionRefusal | undefined
>("@sealant/api/services/service-principals/RequestOwnerAdmission", {
  defaultValue: () => (): OwnerAdmissionRefusal => ({
    kind: "ungated",
    message: "This route is served only behind the authentication gate.",
  }),
});

/** The same typed response for transport and raw-route admission. */
export const requestBudgetResponse = (
  error: BudgetExceededError,
): HttpServerResponseType.HttpServerResponse =>
  HttpServerResponse.jsonUnsafe(error, {
    status: 429,
    headers: { "retry-after": String(error.retryAfterSeconds) },
  });

/** The response for a refused admission: 429 for a spent budget, 401 for an ungated request. */
export const ownerRefusalResponse = (
  refusal: OwnerAdmissionRefusal,
): HttpServerResponseType.HttpServerResponse =>
  refusal instanceof BudgetExceededError
    ? requestBudgetResponse(refusal)
    : HttpServerResponse.jsonUnsafe(
        { _tag: "UnauthorizedError", message: refusal.message },
        { status: 401 },
      );

/** Raw routes call this before lookups or reading a streaming body. */
export const admitRawRequest = (ownerUserId?: string) =>
  Effect.map(RequestOwnerAdmission, (admit) => {
    const refusal = admit(ownerUserId);
    return refusal === undefined ? undefined : ownerRefusalResponse(refusal);
  });

/**
 * What the SSH gateway's shared secret reaches: key and target resolution (whose handlers check
 * the secret again), and the run recorder, `POST /v1/runs` and `PATCH /v1/runs/:runId`, where the
 * handlers hold a gateway principal to interactive SSH runs.
 */
export const isGatewayRoute = (method: string, pathname: string): boolean =>
  (method === "POST" && pathname === "/v1/ssh-keys/resolve-principal") ||
  (method === "GET" && /^\/v1\/workspaces\/[^/]+\/ssh-target$/.test(pathname)) ||
  (method === "POST" && (pathname === "/v1/runs" || pathname === "/v1/runs/")) ||
  (method === "PATCH" && /^\/v1\/runs\/[^/]+$/.test(pathname));

const secretMatches = (provided: string, expected: string): boolean => {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * Transport-level gate. Lets a request through when the deployment is open (development only), the path is public, a
 * service key is presented, a gateway route carries its shared secret, or the session surface
 * carries SOME bearer (the session handlers then validate it as a user access token — and reject
 * it if it is neither a user token nor a service key). Everything else is 401.
 */
/** Default per-source-IP budget for unauthenticated `POST /v1/nodes/pairings/exchange`. */
const DEFAULT_NODE_PAIRING_EXCHANGE_RPM = 30;

/** The per-credential request budget (CORE-04); omitted, no request is counted. */
export interface PrincipalRateLimit {
  readonly window: RateWindow;
  readonly requestsPerMinute: number;
  readonly now?: () => number;
  readonly ownerRequestsPerMinute?: number;
  readonly unownedRequestsPerMinute?: number;
  readonly interactiveReservePercent?: number;
  readonly nodePairingExchangeRequestsPerMinute?: number;
}

const budgetError = (
  refused: Extract<ReturnType<typeof rateDecision>, { allowed: false }>,
  bucket: "key" | "principal" | "owner" | "unowned",
) =>
  new BudgetExceededError({
    message: budgetMessage(refused),
    budget: refused.budget,
    limit: refused.limit,
    retryAfterSeconds: refused.retryAfterSeconds,
    refusal: { phase: "before-work", bucket },
  });

export const servicePrincipalMiddleware = (
  principals: ServicePrincipals,
  /** `WORKSPACE_SSH_GATEWAY_TOKEN`; without one no request is a gateway's. */
  gatewayToken?: string,
  rateLimit?: PrincipalRateLimit,
  /** `SEALANT_INTERNAL_NODE_BRIDGE_TOKEN`; authenticates internal worker <-> API node bridge. */
  internalNodeBridgeToken?: string,
) => {
  // One bounded scoped map per configured key keeps overflow from coupling different keys.
  const scopedWindows = new Map<number, { owners: RateWindow; unowned: RateWindow }>();
  // Dedicated bounded sliding window for unauthenticated pairing code exchange (SLNT-1582).
  const pairingExchangeWindow = makeRateWindow();
  return HttpMiddleware.make((app) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const interactive = request.headers["x-sealant-request-priority"] === "interactive";
      const effectiveLimit = (limit: number) =>
        limit <= 0 || interactive
          ? limit
          : Math.max(
              1,
              Math.floor(limit * (1 - (rateLimit?.interactiveReservePercent ?? 0) / 100)),
            );
      const refusedBudget = (subject: string, keyIndex?: number) => {
        if (rateLimit === undefined) return undefined;
        const decision = rateDecision(
          rateLimit.window,
          "principalRequestsPerMinute",
          subject,
          keyIndex === undefined
            ? rateLimit.requestsPerMinute
            : effectiveLimit(rateLimit.requestsPerMinute),
          (rateLimit.now ?? Date.now)(),
        );
        return decision.allowed ? undefined : decision;
      };
      const ownerAdmission = (keyIndex: number) => (ownerUserId: string | undefined) => {
        if (rateLimit === undefined) return undefined;
        let windows = scopedWindows.get(keyIndex);
        if (windows === undefined) {
          windows = { owners: makeRateWindow(), unowned: makeRateWindow() };
          scopedWindows.set(keyIndex, windows);
        }
        const owner = Schema.is(PersonId)(ownerUserId) ? ownerUserId : undefined;
        const owned = owner !== undefined;
        const decision = rateDecision(
          owned ? windows.owners : windows.unowned,
          owned ? "serviceOwnerRequestsPerMinute" : "serviceUnownedRequestsPerMinute",
          owned ? `service:${keyIndex}:owner:${owner}` : `service:${keyIndex}:unowned`,
          effectiveLimit(
            (owned ? rateLimit.ownerRequestsPerMinute : rateLimit.unownedRequestsPerMinute) ?? 0,
          ),
          (rateLimit.now ?? Date.now)(),
        );
        return decision.allowed ? undefined : budgetError(decision, owned ? "owner" : "unowned");
      };
      const as = (principal: RequestPrincipal, subject: string, keyIndex?: number) => {
        const refused = refusedBudget(subject, keyIndex);
        if (refused !== undefined) {
          return Effect.succeed(
            requestBudgetResponse(
              budgetError(refused, keyIndex === undefined ? "principal" : "key"),
            ),
          );
        }
        return app.pipe(
          Effect.provideService(CurrentPrincipal, principal),
          Effect.provideService(
            RequestOwnerAdmission,
            keyIndex === undefined ? admitEveryOwner : ownerAdmission(keyIndex),
          ),
        );
      };
      const admit = (
        principal: RequestPrincipal,
        subject: string,
        keyIndex?: number,
        ownerUserId?: string,
      ): Admission => {
        const refused = refusedBudget(subject, keyIndex);
        const error =
          refused === undefined
            ? keyIndex === undefined
              ? undefined
              : ownerAdmission(keyIndex)(ownerUserId)
            : budgetError(refused, keyIndex === undefined ? "principal" : "key");
        return error === undefined
          ? { kind: "admitted", principal }
          : { kind: "budget-exceeded", message: error.message, error };
      };
      const url = new URL(request.url, "http://localhost");
      const pathname = url.pathname;
      if (refusesAfterUpgrade(pathname)) {
        return yield* app.pipe(
          Effect.provideService(ForwardAdmission, (secret, ownerUserId) => {
            if (!principals.enabled) return admit({ kind: "open" }, "open");
            if (secret === undefined) {
              return {
                kind: "unauthorized",
                message:
                  "This control plane requires authentication: present a service key or a user access token.",
              };
            }
            const keyIndex = principals.indexOf(secret);
            return keyIndex === undefined
              ? admit({ kind: "bearer" }, bearerSubject(secret))
              : admit({ kind: "service" }, `service:${keyIndex}`, keyIndex, ownerUserId);
          }),
        );
      }
      // Unauthenticated pairing code exchange (`POST /v1/nodes/pairings/exchange`) is always
      // rate-limited per source IP with its own independent default, even in open-dev mode or when
      // general credential rate limiting is disabled (`requestsPerMinute: 0`).
      if (isNodePairingExchange(request.method, pathname)) {
        const exchangeLimit =
          rateLimit?.nodePairingExchangeRequestsPerMinute ?? DEFAULT_NODE_PAIRING_EXCHANGE_RPM;
        const remote = Option.getOrElse(request.remoteAddress, () => "unknown");
        const decision = rateDecision(
          pairingExchangeWindow,
          "principalRequestsPerMinute",
          `node-pairing-exchange:${remote}`,
          exchangeLimit,
          (rateLimit?.now ?? Date.now)(),
        );
        if (!decision.allowed) {
          return requestBudgetResponse(budgetError(decision, "principal"));
        }
        return yield* app.pipe(Effect.provideService(RequestOwnerAdmission, admitEveryOwner));
      }
      // Internal worker <-> API node bridge routes ALWAYS fail closed on the dedicated internal
      // token (even when open dev mode is enabled); never reachable by service keys or browsers.
      if (isInternalNodeBridgeRoute(request.method, pathname)) {
        const presentedInternal = request.headers["x-sealant-internal-token"];
        if (
          typeof presentedInternal === "string" &&
          internalNodeBridgeToken !== undefined &&
          internalNodeBridgeToken.length > 0 &&
          secretMatches(presentedInternal, internalNodeBridgeToken)
        ) {
          return yield* app.pipe(
            Effect.provideService(CurrentPrincipal, { kind: "internal-node-bridge" }),
            Effect.provideService(RequestOwnerAdmission, admitEveryOwner),
          );
        }
        return HttpServerResponse.jsonUnsafe(
          {
            _tag: "UnauthorizedError",
            message: "Internal node bridge route requires a valid x-sealant-internal-token.",
          },
          { status: 401 },
        );
      }
      if (!principals.enabled) return yield* as({ kind: "open" }, "open");
      // CORS preflight carries no credential by design; the cors middleware answers it. Public
      // paths and signed webhooks belong to no owner, so no owner budget is counted for them.
      const ungated = app.pipe(Effect.provideService(RequestOwnerAdmission, admitEveryOwner));
      if (request.method === "OPTIONS") return yield* ungated;
      if (isPublicPath(pathname)) return yield* ungated;
      if (isSignedWebhook(request.method, pathname)) return yield* ungated;
      const secret = bearerSecretOf({
        authorization: request.headers["authorization"],
        // A query string ends up in proxy and access logs. It is read only where a client cannot
        // set a header (browser WebSocket and EventSource on the session surface), so a service
        // key is never accepted from a URL anywhere else.
        queryToken: isSessionSurface(pathname) ? url.searchParams.get("token") : null,
      });
      const keyIndex = secret === undefined ? undefined : principals.indexOf(secret);
      if (keyIndex !== undefined)
        return yield* as({ kind: "service" }, `service:${keyIndex}`, keyIndex);
      // The gateway's secret is verified here, not merely noticed: its presence used to be enough
      // to pass the gate, which was sound only while every gateway route re-checked it.
      const presented = request.headers["x-sealant-gateway-token"];
      if (
        typeof presented === "string" &&
        gatewayToken !== undefined &&
        gatewayToken.length > 0 &&
        secretMatches(presented, gatewayToken) &&
        isGatewayRoute(request.method, pathname)
      ) {
        // Key lookups are what an SSH client asks for before it has logged in, so anyone who can
        // reach the gateway's port can cost them. They are budgeted apart: spending that budget
        // refuses new logins and never the channel and recording checks of connections already in.
        return yield* as(
          { kind: "gateway" },
          pathname === "/v1/ssh-keys/resolve-principal" ? "gateway:keys" : "gateway",
        );
      }
      if (
        secret !== undefined &&
        (isSessionSurface(pathname) ||
          isNodeConnectRoute(request.method, pathname) ||
          isNodeImagePullRoute(request.method, pathname))
      ) {
        return yield* as({ kind: "bearer" }, bearerSubject(secret));
      }
      const response: HttpServerResponseType.HttpServerResponse = HttpServerResponse.jsonUnsafe(
        {
          _tag: "UnauthorizedError",
          message:
            secret === undefined
              ? "This control plane requires authentication: present a service key as a bearer token."
              : "Unknown service key.",
        },
        { status: 401 },
      );
      return response;
    }),
  );
};
