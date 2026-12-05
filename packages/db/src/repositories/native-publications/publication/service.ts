import type {
  NativeArtifactConsumer,
  NativeCatalogClaim,
  NativeCatalogRecord,
  NativePublication,
  NativePublicationKey,
} from "@sealant/validators";
import { Context, type Effect } from "effect";

import type { NativeCatalogStoreError } from "../shared.js";

export interface NativePublicationRepoService {
  /** A new consumer may replace one completed failed build; redelivery never changes its pin. */
  readonly reserve: (
    key: NativePublicationKey,
    consumer: NativeArtifactConsumer,
  ) => Effect.Effect<NativeCatalogRecord, NativeCatalogStoreError>;

  /** Observe the active recipe reservation before repairing a legacy failed-build cause. */
  readonly getActive: (
    key: NativePublicationKey,
  ) => Effect.Effect<NativeCatalogRecord | undefined, NativeCatalogStoreError>;

  readonly get: (
    publicationId: string,
  ) => Effect.Effect<NativeCatalogRecord | undefined, NativeCatalogStoreError>;

  readonly claim: (
    publicationId: string,
    purpose: NativeCatalogClaim["purpose"],
    ttlMs: number,
  ) => Effect.Effect<NativeCatalogClaim | undefined, NativeCatalogStoreError>;

  readonly releaseClaim: (
    claim: NativeCatalogClaim,
  ) => Effect.Effect<void, NativeCatalogStoreError>;

  readonly publish: (
    claim: NativeCatalogClaim,
    publication: NativePublication,
  ) => Effect.Effect<NativeCatalogRecord, NativeCatalogStoreError>;

  /** Fence a ready publication whose provider/journal evidence no longer agrees. */
  readonly rejectReady: (
    publication: NativePublication,
    reason: string,
  ) => Effect.Effect<void, NativeCatalogStoreError>;

  readonly quarantine: (
    claim: NativeCatalogClaim,
    reason: string,
  ) => Effect.Effect<void, NativeCatalogStoreError>;

  /**
   * The wallet a publication was recorded in: `known` with the wallet (null: the key's only one),
   * `unknown`, or `unreachable`; undefined for no such publication.
   */
  readonly wallet: (
    publicationId: string,
  ) => Effect.Effect<
    | { readonly state: "known"; readonly wallet: string | null }
    | { readonly state: "unknown" | "unreachable" }
    | undefined,
    NativeCatalogStoreError
  >;
}

/**
 * A native image build's publication: its reservation, the build's claim, and the image published,
 * rejected or quarantined.
 */
export class NativePublicationRepo extends Context.Service<
  NativePublicationRepo,
  NativePublicationRepoService
>()("@sealant/db/repositories/native-publications/publication/NativePublicationRepo") {}
