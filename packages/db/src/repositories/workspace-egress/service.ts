import { type BrokeredSecret, type NetworkPolicy } from "@sealant/api-contracts";
import { Context, Effect, Schema } from "effect";

import {
  type WorkspaceEgressPolicy,
  type WorkspaceEgressProxy,
  type WorkspaceEgressProxyNetwork,
  type WorkspaceEgressRevocation,
} from "../../schema/workspace-egress.js";

/** Store errors never carry SQL, sealed values or key material. */
export class WorkspaceEgressRepoError extends Schema.TaggedError<WorkspaceEgressRepoError>()(
  "WorkspaceEgressRepoError",
  {
    operation: Schema.String,
    message: Schema.String,
  },
) {}

/** The revocations a policy at `revocationWatermark` must carry: everything stored up to it. */
export interface WorkspaceEgressTombstones {
  readonly revocationWatermark: number;
  readonly revokedSecretIds: readonly string[];
  readonly revokedHosts: readonly string[];
  readonly revokedAll: boolean;
}

export const tombstonesOf = (
  revocationWatermark: number,
  revocations: readonly WorkspaceEgressRevocation[],
): WorkspaceEgressTombstones => ({
  revocationWatermark,
  revokedSecretIds: [
    ...new Set(revocations.flatMap((r) => (r.kind === "secret" && r.target ? [r.target] : []))),
  ],
  revokedHosts: [
    ...new Set(revocations.flatMap((r) => (r.kind === "host" && r.target ? [r.target] : []))),
  ],
  revokedAll: revocations.some((r) => r.kind === "all"),
});

/** A run's proxy to keep alive: its row, and the workspace policy and revocations behind it. */
export interface LiveWorkspaceEgressProxy {
  readonly proxy: WorkspaceEgressProxy;
  readonly policy: WorkspaceEgressPolicy | undefined;
}

export interface WorkspaceEgressRepoService {
  readonly getPolicy: (
    workspaceId: string,
  ) => Effect.Effect<WorkspaceEgressPolicy | undefined, WorkspaceEgressRepoError>;
  /**
   * Pin `networkPolicy` and `brokeredSecrets` for the workspace, replacing what it had (its
   * revocations stay). `brokeredValuesSealed` replaces the sealed values too: null when there are
   * no brokered secrets. The watermark stays, except past a revocation of every grant at it,
   * which the policy moves past so its own grants are not cleared with the old ones.
   */
  readonly putPolicy: (input: {
    readonly workspaceId: string;
    readonly networkPolicy: NetworkPolicy | undefined;
    readonly brokeredSecrets: readonly BrokeredSecret[];
    readonly brokeredValuesSealed: string | undefined;
    readonly encryptionKeyId: string | undefined;
  }) => Effect.Effect<WorkspaceEgressPolicy, WorkspaceEgressRepoError>;
  /**
   * Store a revocation durably under the workspace's next watermark, before anything is told:
   * one row per secret id and host (and one for `all`), in one transaction with the bump.
   */
  readonly revoke: (input: {
    readonly workspaceId: string;
    readonly secretIds: readonly string[];
    readonly hosts: readonly string[];
    readonly all: boolean;
  }) => Effect.Effect<WorkspaceEgressTombstones, WorkspaceEgressRepoError>;
  /** Every revocation the workspace holds, oldest first. */
  readonly listRevocations: (
    workspaceId: string,
  ) => Effect.Effect<readonly WorkspaceEgressRevocation[], WorkspaceEgressRepoError>;
  /** The tombstones as of the workspace's current watermark. */
  readonly tombstones: (
    workspaceId: string,
  ) => Effect.Effect<WorkspaceEgressTombstones, WorkspaceEgressRepoError>;
  /**
   * The run's proxy row, created with this CA when the run has none: a launch delivered again
   * finds the row its first delivery wrote and keeps that CA (`created: false`), so a proxy
   * restarted under it presents the same certificate the workspace already trusts.
   */
  readonly ensureProxy: (input: {
    readonly runId: string;
    readonly workspaceId: string;
    readonly proxyContainer: string;
    readonly adminSocketPath: string;
    readonly caCertPem: string;
    readonly caKeySealed: string;
    readonly encryptionKeyId: string;
    readonly caNotAfter: Date;
  }) => Effect.Effect<
    { readonly proxy: WorkspaceEgressProxy; readonly created: boolean },
    WorkspaceEgressRepoError
  >;
  readonly recordProxyNetwork: (
    runId: string,
    network: WorkspaceEgressProxyNetwork,
  ) => Effect.Effect<void, WorkspaceEgressRepoError>;
  readonly getProxy: (
    runId: string,
  ) => Effect.Effect<WorkspaceEgressProxy | undefined, WorkspaceEgressRepoError>;
  /**
   * What the proxy confirmed taking. Never moves the confirmed watermark backwards: a slow
   * confirmation of an older push does not hide a newer revocation still unconfirmed.
   */
  readonly confirmProxy: (input: {
    readonly runId: string;
    readonly policyHash: string | undefined;
    /** The policy revision of the document the proxy took (a revocation alone carries none). */
    readonly policyRevision?: number | undefined;
    readonly revocationWatermark: number;
  }) => Effect.Effect<void, WorkspaceEgressRepoError>;
  /** The proxy of each workspace's current run whose executor is up. */
  readonly listLiveProxies: () => Effect.Effect<
    readonly LiveWorkspaceEgressProxy[],
    WorkspaceEgressRepoError
  >;
}

export class WorkspaceEgressRepo extends Context.Service<
  WorkspaceEgressRepo,
  WorkspaceEgressRepoService
>()("@sealant/db/repositories/workspace-egress/WorkspaceEgressRepo") {}
