import type {
  NativeBuildOwnership,
  NativeCatalogClaim,
  NativeCatalogRecord,
  NativePublicationKey,
} from "@sealant/validators";
import { Context, type Effect } from "effect";

import type {
  NativeCatalogStoreError,
  NativeRetentionPolicy,
  NativeStartableWorkspace,
} from "../shared.js";

export interface NativePublicationRetentionRepoService {
  readonly candidates: (
    scope: Pick<NativePublicationKey, "deploymentId" | "scope">,
    limit: number,
    after?: string,
  ) => Effect.Effect<ReadonlyArray<NativeCatalogRecord>, NativeCatalogStoreError>;

  /**
   * Marks a publication `retiring`, the record a removal is made from, or `undefined` when it is
   * kept. A removal already under way is resumed (`retiring` is returned as it is; a pending one
   * becomes `retiring` again) with or without a policy. A ready one is retired only under a
   * retention policy (`NativeRetentionPolicy`), checked here under its row lock, and never in a
   * Boat account whose removal was asked: that removal deletes it.
   */
  readonly retire: (
    publicationId: string,
    policy?: NativeRetentionPolicy,
  ) => Effect.Effect<NativeCatalogRecord | undefined, NativeCatalogStoreError>;

  /**
   * One page of a deployment's saved images (ready, retiring, or a removal still pending), by id:
   * what a retention pass of its Boat account looks at.
   */
  readonly images: (input: {
    readonly deploymentId: string;
    readonly limit: number;
    readonly after?: string;
  }) => Effect.Effect<ReadonlyArray<NativeCatalogRecord>, NativeCatalogStoreError>;

  /**
   * One page, by workspace id, of the workspaces whose next launch may run in this deployment's
   * Boat account and look up an image there: not archived, their latest launch's spec naming this
   * account (or none, for the install's own), and either not stopped or failed, or stopped or
   * failed at or after `stoppedSince`. A stopped Boat workspace is started again from its latest
   * launch's spec, so each row is the spec and scope that launch planned from, and the runtime it
   * resolved to: the caller keeps only the Boat ones.
   */
  readonly startable: (input: {
    readonly deploymentId: string;
    readonly stoppedSince: Date;
    readonly limit: number;
    readonly after?: string;
  }) => Effect.Effect<ReadonlyArray<NativeStartableWorkspace>, NativeCatalogStoreError>;

  /** Explicit operator withdrawal of an exact unused build, independent of cache retention. */
  readonly withdraw: (
    ownership: NativeBuildOwnership,
  ) => Effect.Effect<NativeCatalogRecord | undefined, NativeCatalogStoreError>;

  readonly removed: (claim: NativeCatalogClaim) => Effect.Effect<void, NativeCatalogStoreError>;

  /**
   * What a deployment still holds in Boat or may yet: its saved images (ready, retiring, or a
   * removal still pending) and its builds in flight (reserved, building). What a Boat account's
   * removal deletes, and waits for, before the account is gone. Oldest first.
   */
  readonly heldByDeployment: (input: {
    readonly deploymentId: string;
    readonly limit: number;
  }) => Effect.Effect<ReadonlyArray<NativeCatalogRecord>, NativeCatalogStoreError>;
}

/**
 * Which saved images a deployment keeps: the candidates and pages a retention pass reads, a
 * retirement, an operator's withdrawal, and what the deployment still holds in Boat.
 */
export class NativePublicationRetentionRepo extends Context.Service<
  NativePublicationRetentionRepo,
  NativePublicationRetentionRepoService
>()("@sealant/db/repositories/native-publications/retention/NativePublicationRetentionRepo") {}
