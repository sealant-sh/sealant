import { type NativeCatalogStoreError } from "@sealant/db";
import {
  type NativeArtifactConsumer,
  type NativeBuildOwnership,
  type NativeConsumerState,
  type NativePublication,
  type NativePublicationKey,
  type WorkspaceBlueprint,
} from "@sealant/validators";
import { Context, Effect, Schema } from "effect";

import type { IBoatSnapshotBuilder } from "../builder.js";
import {
  nativeCommandFailureSchema,
  nativeFailureSummary,
  nativeIdentityMismatchSchema,
  nativeProviderFailureSchema,
  safeNativeFailures,
  type NativeCommandFailure,
  type NativeIdentityMismatch,
  type NativeProviderFailure,
} from "../command-diagnostics.js";

/** A pending or failed acquisition keeps its exact durable reservation and consumer pin. */
export class NativeCatalogError extends Schema.TaggedError<NativeCatalogError>()(
  "NativeCatalogError",
  {
    code: Schema.Literals([
      "publication-pending",
      "publication-quarantined",
      "publication-build-attempts-exhausted",
      "publication-build-replaced",
      "mechanism-failed",
      "invalid-input",
    ]),
    publicationId: Schema.optional(Schema.String),
    detail: Schema.optional(Schema.String),
    commandFailure: Schema.optional(nativeCommandFailureSchema),
    providerFailure: Schema.optional(nativeProviderFailureSchema),
    /** On `native-snapshot-identity-mismatch`: the fields Boat's saved snapshot differs in. */
    identityMismatch: Schema.optional(nativeIdentityMismatchSchema),
  },
) {
  /** The details are held only in their bounded, redacted form (`safeNativeFailures`). */
  constructor(props: {
    readonly code: NativeCatalogErrorCode;
    readonly publicationId?: string | undefined;
    readonly detail?: string | undefined;
    readonly commandFailure?: NativeCommandFailure | undefined;
    readonly providerFailure?: NativeProviderFailure | undefined;
    readonly identityMismatch?: NativeIdentityMismatch | undefined;
  }) {
    super({
      code: props.code,
      ...(props.publicationId === undefined ? {} : { publicationId: props.publicationId }),
      ...(props.detail === undefined ? {} : { detail: props.detail }),
      ...safeNativeFailures(props),
    });
  }

  override get message(): string {
    return `Native catalog: ${this.code}${this.code === "publication-build-attempts-exhausted" ? "; this environment build failed twice. Fix the recorded cause before trying a changed environment" : ""}${this.detail === undefined ? "" : ` (${this.detail})`}${nativeFailureSummary(this)}`;
  }
}

export type NativeCatalogErrorCode =
  | "publication-pending"
  | "publication-quarantined"
  | "publication-build-attempts-exhausted"
  | "publication-build-replaced"
  | "mechanism-failed"
  | "invalid-input";

/** Store failures remain distinct from provider/journal observations. */
export type NativeCatalogFailure = NativeCatalogError | NativeCatalogStoreError;

/** The later public caller must authorize this scope before calling the internal catalog. */
export interface NativeAcquireInput {
  readonly scope: NativePublicationKey["scope"];
  readonly consumer: NativeArtifactConsumer;
  readonly spec: WorkspaceBlueprint;
}

/** A bounded sweep reports every unresolved item so callers can schedule another observation. */
export interface NativeCatalogSweep {
  readonly entries: ReadonlyArray<{
    readonly id: string;
    readonly outcome: "updated" | "skipped" | "obligation";
    readonly code: string;
  }>;
  readonly next?: string;
}

/** Environment publications only. Private recovery snapshots have no publication path here. */
export interface BoatNativeCatalogService {
  readonly acquire: (
    input: NativeAcquireInput,
  ) => Effect.Effect<NativePublication, NativeCatalogFailure>;
  readonly markConsumer: (
    consumer: NativeArtifactConsumer,
    publicationId: string,
    state: Exclude<NativeConsumerState, "released">,
  ) => Effect.Effect<void, NativeCatalogStoreError>;
  readonly release: (
    consumer: NativeArtifactConsumer,
    publicationId: string,
  ) => Effect.Effect<void, NativeCatalogStoreError>;
  /** Operator withdrawal is exact, refuses every live pin, and uses the original build journal. */
  readonly withdraw: (ownership: NativeBuildOwnership) => Effect.Effect<void, NativeCatalogFailure>;
  /**
   * One page of this account's retention: each saved image no workspace can use any more is
   * removed (`NativeRetentionPolicy`). The keys still wanted are what this sealant plans, now, for
   * the latest launch of every Boat workspace that can still start in the account (`startsOnBoat`):
   * not archived, and live, or stopped or failed at or after `stoppedSince`. An image is also kept while a run holds it,
   * while a build of its scope is queued or running, and until nothing has used it since
   * `unusedSince`. If any of those specs cannot be planned, nothing is removed.
   */
  readonly reap: (input: {
    readonly stoppedSince: Date;
    readonly unusedSince: Date;
    readonly limit: number;
    readonly after?: string;
  }) => Effect.Effect<NativeCatalogSweep, NativeCatalogFailure>;
  readonly reconcile: (input: {
    readonly limit: number;
    readonly after?: string;
  }) => Effect.Effect<NativeCatalogSweep, NativeCatalogFailure>;
  /** One publication's reconciliation, as `reconcile` does it for each journal it reads. */
  readonly reconcilePublication?: (
    publicationId: string,
  ) => Effect.Effect<string | undefined, NativeCatalogFailure>;
}

/** Owns publication policy; the builder owns native mechanism and the repository owns transactions. */
export class BoatNativeCatalog extends Context.Service<
  BoatNativeCatalog,
  BoatNativeCatalogService
>()("@sealant/workspaces/images/boat/catalog/BoatNativeCatalog") {}

/**
 * Which catalog this is: its deployment, its private builder and the wallet the builder names. The
 * code that opens a catalog provides it with `Layer.succeed`, without ambient config.
 */
export interface BoatNativeCatalogOptions {
  readonly deploymentId: string;
  readonly builder: IBoatSnapshotBuilder;
  /**
   * The Boat wallet the builder's client names on every request (`X-Boat-Org`; null: none, the
   * key's only wallet). The catalog builds, verifies and removes only images recorded in it: Boat
   * not finding an image is evidence it is gone only when the request named the wallet the image
   * was made in. Absent: an install with no wallets to tell apart (tests); nothing is skipped.
   * `build`: the one image build of that id whose wallet is not known yet, its builder's client
   * finding it (`BoatAccountDirectory.buildApi`).
   */
  readonly wallet?: string | null | { readonly build: string };
}

/** The catalog's {@link BoatNativeCatalogOptions}, provided by whoever opens the catalog. */
export class BoatNativeCatalogTarget extends Context.Service<
  BoatNativeCatalogTarget,
  BoatNativeCatalogOptions
>()("@sealant/workspaces/images/boat/catalog/BoatNativeCatalogTarget") {}
