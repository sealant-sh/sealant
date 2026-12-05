import {
  type ResourceDomainBudgetDimension,
  type ResourceDomainOwnerKind,
} from "@sealant/api-contracts";
import { Context, Effect, Schema } from "effect";

import { type ResourceDomainAllocation, type ResourceDomainMemberState } from "../../schema.js";

export class ResourceDomainRepoError extends Schema.TaggedError<ResourceDomainRepoError>()(
  "ResourceDomainRepoError",
  {
    operation: Schema.Literals([
      "ensure",
      "get",
      "canUseImages",
      "decideMember",
      "getMember",
      "listMembers",
      "getBudget",
      "setBudget",
      "admit",
      "record",
    ]),
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export interface ResourceDomainRecord {
  readonly ownerKind?: ResourceDomainOwnerKind;
  readonly id: string;
  readonly key: string;
  readonly createdAt: Date;
}

export interface ResourceDomainMemberRecord {
  readonly userId: string;
  readonly state: ResourceDomainMemberState;
  readonly version: number;
  readonly updatedAt: Date;
}

/** A grant (`member`) or a revoke (`revoked`) of one person in one domain. */
export interface ResourceDomainMemberDecision {
  readonly resourceDomainId: string;
  readonly userId: string;
  readonly state: ResourceDomainMemberState;
  /** The application's own version of this decision, rising with each decision it makes. */
  readonly version: number;
}

export type ResourceDomainMemberOutcome =
  | { readonly kind: "decided"; readonly member: ResourceDomainMemberRecord }
  /** A newer decision stands, or one of this version with the other state; it is unchanged. */
  | { readonly kind: "stale"; readonly current: ResourceDomainMemberRecord }
  | { readonly kind: "no-such-person" };

export type ResourceDomainMemberLookup =
  | { readonly kind: "found"; readonly member: ResourceDomainMemberRecord }
  | { readonly kind: "no-decision" }
  | { readonly kind: "no-such-person" };

/** Ceilings, not measurements, one per dimension: zero allows nothing; there is no unlimited. */
export type ResourceDomainBudget = { readonly [D in ResourceDomainBudgetDimension]: number };

/**
 * What the domain's allocations that are not released hold. `used` is what is confirmed to exist
 * (in use or archived), `reserved` what is admitted and not yet confirmed; both count. Storage is
 * each volume's data and unused protection reserve plus every backup (`resourceDomainAllocations`).
 * `archivedBytes` is archived volumes' data, and `protectionBytes` what backups hold.
 */
export interface ResourceDomainCharge {
  readonly used: ResourceDomainBudget;
  readonly reserved: ResourceDomainBudget;
  readonly archivedBytes: number;
  readonly protectionBytes: number;
}

export interface ResourceDomainBudgetRecord {
  readonly budget: ResourceDomainBudget;
  readonly revision: number;
  readonly charge: ResourceDomainCharge;
}

export interface ResourceDomainRepoService {
  /** Read-only image reuse authorization. All missing or inactive cases are nondisclosing. */
  readonly canUseImages: (
    domainId: string,
    ownerUserId: string,
  ) => Effect.Effect<boolean, ResourceDomainRepoError>;
  /**
   * The domain with this key, created on the first call, with `budget` (none: all zero).
   * Concurrent calls with one key answer one domain: the unique key decides the race, and exactly
   * one call reports `created`. A later call never changes the budget: naming another answers
   * `budget-differs` with the domain and its budget's revision.
   */
  readonly ensure: (
    key: string,
    budget?: ResourceDomainBudget,
    ownerKind?: ResourceDomainOwnerKind,
  ) => Effect.Effect<
    | { readonly kind: "owner-differs"; readonly domain: ResourceDomainRecord }
    | { readonly kind: "ensured"; readonly domain: ResourceDomainRecord; readonly created: boolean }
    | {
        readonly kind: "budget-differs";
        readonly domain: ResourceDomainRecord;
        readonly revision: number;
      },
    ResourceDomainRepoError
  >;
  readonly get: (
    id: string,
  ) => Effect.Effect<ResourceDomainRecord | undefined, ResourceDomainRepoError>;
  /**
   * Record one person's decision, by the rule on `resourceDomainMembers`. The write is one
   * statement that replaces the row only under a lower version, so whatever the order decisions
   * arrive in, and however often each is retried, the highest version stands.
   */
  readonly decideMember: (
    decision: ResourceDomainMemberDecision,
  ) => Effect.Effect<ResourceDomainMemberOutcome, ResourceDomainRepoError>;
  /** One person's decision in the domain, or why there is none. */
  readonly getMember: (
    resourceDomainId: string,
    userId: string,
  ) => Effect.Effect<ResourceDomainMemberLookup, ResourceDomainRepoError>;
  /**
   * A page of the people with a decision in the domain, revoked ones included, by user id after
   * `after`. `next` is the last user id of a page with more after it.
   */
  readonly listMembers: (input: {
    readonly resourceDomainId: string;
    readonly after?: string;
    readonly limit: number;
  }) => Effect.Effect<
    { readonly members: ReadonlyArray<ResourceDomainMemberRecord>; readonly next?: string },
    ResourceDomainRepoError
  >;
  /** The budget and what the domain holds of it, read in one statement: one snapshot. */
  readonly getBudget: (
    resourceDomainId: string,
  ) => Effect.Effect<ResourceDomainBudgetRecord | undefined, ResourceDomainRepoError>;
  /**
   * Replace the budget if its revision is still `revision`, and answer the budget it wrote with
   * the charge read while it holds the row. A retry of a change whose answer was lost (the next
   * revision holds this very budget) answers `set` again; anything newer answers `stale`.
   * Changing a budget changes no allocation.
   */
  readonly setBudget: (input: {
    readonly resourceDomainId: string;
    readonly revision: number;
    readonly budget: ResourceDomainBudget;
  }) => Effect.Effect<
    | { readonly kind: "set"; readonly record: ResourceDomainBudgetRecord }
    | { readonly kind: "stale"; readonly revision: number }
    | { readonly kind: "no-such-domain" },
    ResourceDomainRepoError
  >;
  readonly admit: ResourceDomainAdmissionService["admit"];
  readonly record: ResourceDomainAdmissionService["record"];
}

/** What an admission asks to hold. See `resourceDomainAllocations` for each use. */
export type ResourceDomainAdmissionRequest =
  | {
      readonly use: "compute";
      readonly objectKey: string;
      readonly cpuMillicores: number;
      readonly memoryBytes: number;
    }
  | {
      readonly use: "volume";
      readonly objectKey: string;
      readonly storageBytes: number;
      /** Reserved with the volume for its backups and snapshots, which draw on it first. */
      readonly protectionBytes: number;
    }
  | {
      readonly use: "protection";
      readonly objectKey: string;
      /** The volume this backs up: one the domain holds, archived or not. */
      readonly sourceObjectKey: string;
      readonly protectionBytes: number;
    };

export type ResourceDomainAllocationRecord = ResourceDomainAllocation;

export type ResourceDomainAdmission =
  /** Held from now on. `replayed`: this operation was admitted before, and charged then. */
  | {
      readonly kind: "admitted";
      readonly allocation: ResourceDomainAllocationRecord;
      readonly replayed: boolean;
    }
  /**
   * `used + reserved + requested > limit` in `dimension`, where `requested` is what the admission
   * would add: a backup's bytes beyond its volume's unused reserve.
   */
  | {
      readonly kind: "over-budget";
      readonly dimension: ResourceDomainBudgetDimension;
      readonly used: number;
      readonly reserved: number;
      readonly requested: number;
      readonly limit: number;
    }
  | {
      readonly kind: "refused";
      readonly reason:
        | "invalid-amount"
        | "domain-not-active"
        | "operation-key-reused"
        | "operation-released"
        | "object-held"
        | "no-source-volume";
    }
  | { readonly kind: "no-such-domain" };

/**
 * What the runtime confirmed about an allocation's object. Only these move a row, so nothing is
 * released on a guess: compute on a confirmed stop, storage on a confirmed purge.
 */
export type ResourceDomainAllocationEvent = "created" | "archived" | "stopped" | "purged";

export type ResourceDomainAllocationOutcome =
  /** The allocation is in the event's state now, whether this call or an earlier one moved it. */
  | { readonly kind: "recorded"; readonly allocation: ResourceDomainAllocationRecord }
  /** The event does not apply to this allocation's use or state; nothing changed. */
  | { readonly kind: "refused"; readonly allocation: ResourceDomainAllocationRecord }
  | { readonly kind: "no-such-allocation" };

/** `admit` and `record` hold the domain row; any other isolation would read sums it cannot see. */
export const RESOURCE_DOMAIN_ADMISSION_ISOLATION =
  "Resource domain admission runs only at READ COMMITTED: a snapshot older than the domain's lock would miss allocations committed while it waited.";

/** Admission and allocation events, each under the domain row's lock (`admit`, `record`). */
export interface ResourceDomainAdmissionService {
  /**
   * Admit one operation. It holds the domain row (`FOR NO KEY UPDATE`, so inserts that reference
   * the domain, such as a member grant, do not wait) until its transaction commits: admissions and
   * events on every server queue for it, and each reads the sums the last one left. Inside a
   * caller's `DatabaseTransaction` the allocation commits with the caller's writes, and the hold
   * lasts until then. It runs only at READ COMMITTED and fails otherwise. Only an active domain
   * admits new work; any domain admits a backup of a volume it holds, within its budget. A backup
   * draws first on its volume's unused reserve. An amount that is not a safe integer, or a volume
   * whose data and reserve add up to more than one, is `invalid-amount`.
   */
  readonly admit: (input: {
    readonly resourceDomainId: string;
    readonly operationKey: string;
    readonly request: ResourceDomainAdmissionRequest;
  }) => Effect.Effect<ResourceDomainAdmission, ResourceDomainRepoError>;
  /**
   * Record what the runtime confirmed, under the same lock as `admit`, taken first, so an event
   * and an admission never interleave. Purging a volume releases its data and unused reserve; its
   * backups stay charged until each is purged. READ COMMITTED only, as `admit`.
   */
  readonly record: (input: {
    readonly resourceDomainId: string;
    readonly allocationId: string;
    readonly event: ResourceDomainAllocationEvent;
  }) => Effect.Effect<ResourceDomainAllocationOutcome, ResourceDomainRepoError>;
}

export class ResourceDomainRepo extends Context.Service<
  ResourceDomainRepo,
  ResourceDomainRepoService
>()("@sealant/db/repositories/resource-domains/ResourceDomainRepo") {}
