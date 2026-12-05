import { type ResourceWorkspaceLink } from "@sealant/db";
import { type BoatExecutionTarget } from "@sealant/validators";
import { Context, Effect, Schema } from "effect";

import { type BoatTunnel, type BoatTunnelEndpoint } from "../../resources/boat-tunnel.js";
import type { ResourceSubnets } from "../../resources/docker-resource-runtime.js";
import { type BoatGuestNetworkReceipt } from "../../runtime/boat/execution/shared.js";
import {
  boatLaunchSummary,
  type BoatLaunchDiagnostic,
  BoatLaunchDiagnosticField,
} from "../../runtime/boat/launch-diagnostics.js";

/** Safe per-entry failures retain every reservation; they never carry transport or key data. */
export class BoatResourcesError extends Schema.TaggedError<BoatResourcesError>()(
  "BoatResourcesError",
  {
    code: Schema.Literals(["pending", "held", "binding-conflict", "unavailable"]),
    diagnostic: Schema.optional(BoatLaunchDiagnosticField),
  },
) {
  override get message(): string {
    return `Boat resource reconciliation: ${this.code}${boatLaunchSummary(this.diagnostic)}`;
  }
}

/** Current configuration acknowledgement only. No execution permit or readiness is produced. */
export interface BoatResourcesReceipt {
  readonly gateway: BoatTunnelEndpoint;
  readonly guest: BoatGuestNetworkReceipt;
}

/**
 * The sweep entries an operator should hear about: a run whose resources are held or unavailable.
 * A run launched without resources has nothing to configure, so it is never one of them; reporting
 * it would list every such run on every pass and bury a tunnel that really is held.
 */
export const boatResourceObligations = (
  entries: BoatResourcesSweep["entries"],
): BoatResourcesSweep["entries"] =>
  entries.filter(
    (entry) => !["configured", "closed", "pending", "no-resources"].includes(entry.outcome),
  );

/** What one visit of a run found. `no-resources`: launched without resources, nothing to configure. */
export type BoatResourcesOutcome =
  | "configured"
  | "closed"
  | "pending"
  | "held"
  | "unavailable"
  | "no-resources";

/** One bounded page; failures advance the cursor without resetting any durable intent. */
export interface BoatResourcesPage {
  readonly entries: readonly {
    readonly runId: string;
    readonly outcome: BoatResourcesOutcome;
  }[];
  readonly next?: string;
}

/** One tick: a page of every allocation and, when asked for, the page of live runs before it. */
export interface BoatResourcesSweep extends BoatResourcesPage {
  readonly live?: BoatResourcesPage;
}

/**
 * The bounds on configuring runs outside a launch. Every tick visits `livePage` live runs, so
 * with N of them each is visited every ceil(N / livePage) ticks whatever the deployment's history.
 * At most `concurrency` runs are configured at once across the sweep's two pages and link jobs,
 * each for at most `entryTimeoutMs`; link jobs take at most `linkJobs` of those turns, so a burst
 * of links leaves the sweep, which shares the worker's tick with allocation and close work, at
 * least the rest.
 */
export const BOAT_RESOURCE_PASS = {
  livePage: 20,
  concurrency: 4,
  linkJobs: 2,
  entryTimeoutMs: 120_000,
} as const;

/** What a worker's start pass did: the live runs whose carrier it ensured. */
export interface BoatCarriersReopened {
  readonly runIds: readonly string[];
}

/**
 * The start pass's bounds. Live runs are read a page at a time, carriers are opened a few at a
 * time and each waits for its first attempt to connect before the next one starts, at most
 * `settleMs`, so a restart does not send every upgrade to Boat's hosted proxy at once.
 */
export const BOAT_CARRIER_REOPEN = { page: 100, concurrency: 4, settleMs: 15_000 } as const;

/** Reconciles existing installed executions only, never allocation, staging or launch. */
export class BoatResources extends Context.Service<
  BoatResources,
  {
    readonly prepare: (
      target: BoatExecutionTarget,
    ) => Effect.Effect<BoatResourcesReceipt, BoatResourcesError>;
    /**
     * One page of every allocation the deployment ever had: a live run is configured, an ended one
     * reported closed or held and its carrier released.
     *
     * With `live`, a page of the live runs that have a tunnel on this gateway host is configured
     * first, by its own cursor, so how soon a live run's link is applied does not depend on how
     * many runs have ended. A run that page visited is not configured again by this call: the
     * page of every allocation reports the outcome it had.
     */
    readonly reconcile: (input: {
      readonly limit: number;
      readonly after?: string;
      readonly live?: { readonly limit: number; readonly after?: string };
    }) => Effect.Effect<BoatResourcesSweep, BoatResourcesError>;
    /**
     * Configure one run now, as the sweep does when its cursor reaches it: for a link written or
     * removed while the run is live. It waits for a configuration of the same run in flight, then
     * runs again, since that one may have read the link before the change. It releases nothing:
     * a run that is stopping, ended, launched without resources or not this deployment's is left
     * as it is, and so is every run on a deployment with no resource gateway.
     */
    readonly apply: (runId: string) => Effect.Effect<BoatResourcesOutcome>;
    /**
     * At worker start: ensure the carrier of every live run with a tunnel on this gateway host,
     * and nothing else. The sweep opens a carrier only as it configures the run, a page of live
     * runs a tick; this pass reads every live run at once. It configures no gateway or guest
     * and releases nothing: the sweep still owns both. Nothing to do without a gateway.
     */
    readonly reopenCarriers: () => Effect.Effect<BoatCarriersReopened, BoatResourcesError>;
    /** Used only for resource idle accounting. Generic Docker convergence must not own Boat networks. */
    readonly reach: () => Effect.Effect<readonly ResourceWorkspaceLink[], BoatResourcesError>;
  }
>()("@sealant/workspaces/worker/boat-resources/BoatResources") {}

/** The Docker host a deployment's resource gateways run on, and where this worker reaches it. */
export interface BoatGatewayHost {
  /** Stable operator host identity, never inferred from a container. */
  readonly hostId: string;
  readonly tunnel: BoatTunnel;
  readonly subnets: ResourceSubnets;
  /**
   * Where this worker reaches the gateways' published WireGuard ports. sealant carries every
   * tunnel over the agent's `/sealant/tunnel` WebSocket and relays it here, so no VM dials the
   * gateway's host and that host needs no inbound port.
   */
  readonly relay: { readonly host: string };
}

/**
 * This deployment's Boat resource host. `gateway` is absent on a deployment with no resource
 * gateway: it serves only runs launched without resources (`resources: "none"` on the run's row),
 * configures nothing, and leaves any tunnel another deployment shape recorded in custody.
 */
export class BoatResourcesHost extends Context.Service<
  BoatResourcesHost,
  {
    readonly deploymentId: string;
    readonly gateway?: BoatGatewayHost;
  }
>()("@sealant/workspaces/worker/boat-resources/BoatResourcesHost") {}
