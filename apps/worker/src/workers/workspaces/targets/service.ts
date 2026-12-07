import type {
  createLiveMicrovmApi,
  MicrovmEndpointTokens,
  PairedNodeResourceTunnelManagerService,
  PairedNodeRuntimeAdapterService,
  targetDerivationOptionsFromEnv,
} from "@sealant/workspaces";
import { Context } from "effect";

/** How this worker reaches a workspace's daemon, per runtime family and per caller. */
export interface WorkspaceTargetsService {
  /**
   * How exec jobs and the telemetry worker reach a run's daemon: nothing extra for Docker, client
   * mTLS for Kubernetes (sealantd's secure WebSocket frontend), a bearer token for Cloudflare,
   * the bearer token plus minted endpoint tokens for MicroVMs, and a Boat run's current control.
   */
  readonly targetOptions: ReturnType<typeof targetDerivationOptionsFromEnv>;
  /**
   * How this worker's own drains reach a daemon that is stopping or never became ready: a stop, a
   * reaper, the recovery sweep and the exit reconciler ask such a run for its FINAL flush, which
   * `targetOptions` refuses to open.
   */
  readonly drainTargetOptions: ReturnType<typeof targetDerivationOptionsFromEnv>;
  /**
   * The MicroVM control API and its endpoint-token cache, where the worker runs MicroVMs: the
   * adapter and this worker's control connections share them.
   */
  readonly microvm:
    | {
        readonly api: ReturnType<typeof createLiveMicrovmApi>;
        readonly tokens: MicrovmEndpointTokens;
      }
    | undefined;
  /**
   * Paired-node runtime adapter wired over the internal bridge to the API's live `NodeWssHub`,
   * when both `SEALANT_INTERNAL_API_URL` and `SEALANT_INTERNAL_NODE_BRIDGE_TOKEN` are configured.
   */
  readonly pairedNode: PairedNodeRuntimeAdapterService | undefined;
  /**
   * Authoritative worker-side paired-node WireGuard-over-WSS resource tunnel manager, wired into
   * both `pairedNode`'s launch/stop/recover lifecycle and the worker's internal tunnel control routes.
   */
  readonly pairedNodeTunnelManager: PairedNodeResourceTunnelManagerService | undefined;
}

/** Read once at start from the worker's settings and its Boat. */
export class WorkspaceTargets extends Context.Service<WorkspaceTargets, WorkspaceTargetsService>()(
  "@sealant/worker/workers/workspaces/targets/WorkspaceTargets",
) {}
