import type {
  ResourceInstanceId,
  ResourceInstanceBusyError,
  ResourceInstanceKey,
  ResourceInstanceSpec,
  ResourceInstanceState,
  ResourceInstanceVolume,
} from "@sealant/api-contracts";
import { Context, type Effect } from "effect";

import type { ResourceDomainState } from "../../../schema.js";
import type {
  ResourceInstanceRepoError,
  ResourceInstanceAllocation,
  ResourceInstanceRecord,
  ResourceInstanceUpCause,
  ResourceInstanceUpOutcome,
  ResourceInstanceDesire,
} from "../shared.js";

export interface ResourceInstanceRepoService {
  /** Fence retries as archived and scrub sealed env before irreversible provider deletion. */
  readonly preparePurge: (
    id: ResourceInstanceId,
  ) => Effect.Effect<ResourceInstanceRecord | undefined, ResourceInstanceRepoError>;

  /** Only after provider deletion, in the transaction releasing its allocations. */
  readonly delete: (id: ResourceInstanceId) => Effect.Effect<void, ResourceInstanceRepoError>;

  /**
   * Session advisory lock across provider I/O, without holding a database transaction open. The
   * lock is taken and released uninterruptibly; `effect` runs as interruptible as the caller, so a
   * caller whose work must not stop half-way makes it uninterruptible itself.
   */
  readonly withLock: <A, E, R>(
    key: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | ResourceInstanceRepoError | ResourceInstanceBusyError, R>;

  /** Commit admission ledger changes together with the instance accounting record. */
  readonly transaction: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | ResourceInstanceRepoError, R>;

  /**
   * Create the instance by key, or update its spec. `person` asks it to run and clears a stop;
   * `use` asks it to run unless a person stopped it. An archived key stays archived.
   */
  readonly up: (input: {
    readonly resourceDomainId: string;
    readonly key: ResourceInstanceKey;
    readonly spec: ResourceInstanceSpec;
    readonly cause: ResourceInstanceUpCause;
    readonly secrets?: { readonly sealed: string; readonly revision: string };
  }) => Effect.Effect<ResourceInstanceUpOutcome, ResourceInstanceRepoError>;

  readonly get: (
    resourceDomainId: string,
    key: ResourceInstanceKey,
  ) => Effect.Effect<ResourceInstanceRecord | undefined, ResourceInstanceRepoError>;

  /** The domain's instances, by key: the archived ones, or the ones that are not. */
  readonly list: (
    resourceDomainId: string,
    options: { readonly archived: boolean },
  ) => Effect.Effect<ReadonlyArray<ResourceInstanceRecord>, ResourceInstanceRepoError>;

  /** Every instance that is not archived, of every domain: the reconciler's input. */
  readonly listLive: () => Effect.Effect<
    ReadonlyArray<ResourceInstanceRecord>,
    ResourceInstanceRepoError
  >;

  /** Never moves an archived instance; answers the row as it is after, if it exists. */
  readonly setDesired: (
    id: ResourceInstanceId,
    desire: ResourceInstanceDesire,
  ) => Effect.Effect<ResourceInstanceRecord | undefined, ResourceInstanceRepoError>;

  /** What the runtime saw. A start that answered its ready check names `startedAt`. */
  readonly recordObserved: (
    id: ResourceInstanceId,
    observed: ResourceInstanceState,
    extra?: {
      readonly startedAt?: Date;
      readonly volumes?: ReadonlyArray<ResourceInstanceVolume>;
      readonly allocations?: ReadonlyArray<ResourceInstanceAllocation>;
    },
  ) => Effect.Effect<void, ResourceInstanceRepoError>;

  readonly touchReached: (
    ids: ReadonlyArray<ResourceInstanceId>,
    at: Date,
  ) => Effect.Effect<void, ResourceInstanceRepoError>;

  readonly setDomainState: (
    resourceDomainId: string,
    state: ResourceDomainState,
  ) => Effect.Effect<void, ResourceInstanceRepoError>;
}

/**
 * A resource domain's instances: bringing one up, its desired and observed state, its lock, and
 * its purge.
 */
export class ResourceInstanceRepo extends Context.Service<
  ResourceInstanceRepo,
  ResourceInstanceRepoService
>()("@sealant/db/repositories/resource-instances/instance/ResourceInstanceRepo") {}
