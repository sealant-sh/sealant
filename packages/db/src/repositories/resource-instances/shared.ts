/**
 * What the resource instance repositories share: the instance and link records, their error, and
 * the domain-state read more than one of them takes.
 */
import { createHash } from "node:crypto";

import {
  ResourceInstanceId,
  ResourceInstanceKey,
  ResourceReachAliases,
  type ResourceReachLevel,
  ResourceWorktreeKey,
  type ResourceInstanceSpec,
  type ResourceInstanceState,
  type ResourceInstanceStopReason,
  type ResourceInstanceVolume,
} from "@sealant/api-contracts";
import { eq, sql } from "drizzle-orm";
import { Cause, Effect, Schema } from "effect";

import { SealantDB } from "../../client/service.js";
import {
  resourceDomains,
  resourceInstances,
  resourceWorkspaceLinks,
  type ResourceDomainState,
  type ResourceInstanceDesired,
  type ResourceInstanceRow,
} from "../../schema.js";

export class ResourceInstanceRepoError extends Schema.TaggedError<ResourceInstanceRepoError>()(
  "ResourceInstanceRepoError",
  {
    operation: Schema.Literals([
      "up",
      "get",
      "list",
      "setDesired",
      "preparePurge",
      "delete",
      "recordObserved",
      "touchReached",
      "link",
      "unlink",
      "links",
      "linkedExecutors",
      "liveBoatRuns",
      "allocateNetwork",
      "releaseNetwork",
      "networks",
      "setDomainState",
      "lock",
    ]),
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

/** Reservations remain until a confirmed stop or explicit purge. */
export interface ResourceInstanceAllocation {
  readonly id: string;
  readonly use: "compute" | "volume";
  readonly name: string;
  readonly cpuMillicores: number;
  readonly memoryBytes: number;
  readonly storageBytes: number;
}

export interface ResourceInstanceRecord {
  readonly secretEnvSealed?: string | null;
  readonly secretRevision?: string | null;
  readonly allocations?: ReadonlyArray<ResourceInstanceAllocation>;
  readonly id: ResourceInstanceId;
  readonly resourceDomainId: string;
  readonly key: ResourceInstanceKey;
  readonly spec: ResourceInstanceSpec;
  readonly specDigest: string;
  readonly desired: ResourceInstanceDesired;
  /** Set exactly while `desired` is `stopped`. */
  readonly stopReason: ResourceInstanceStopReason | null;
  readonly observed: ResourceInstanceState;
  readonly observedAt: Date;
  readonly volumes: ReadonlyArray<ResourceInstanceVolume>;
  readonly startedAt: Date | null;
  readonly lastReachedAt: Date | null;
  readonly createdAt: Date;
  readonly archivedAt: Date | null;
}

/** Why `up` was asked: a launch or a wake (`use`), or a person's Start (`person`). */
export type ResourceInstanceUpCause = "use" | "person";

export type ResourceInstanceUpOutcome =
  /** Written. `desired` is `stopped` when a person stopped it and the cause was `use`. */
  | { readonly kind: "upserted"; readonly instance: ResourceInstanceRecord }
  | { readonly kind: "archived"; readonly instance: ResourceInstanceRecord }
  /** Another instance that is not archived holds this alias for the same worktree key. */
  | { readonly kind: "alias-taken" }
  | { readonly kind: "domain-not-active"; readonly state: Exclude<ResourceDomainState, "active"> }
  | { readonly kind: "no-such-domain" };

/** What is asked of an instance from now on. */
export type ResourceInstanceDesire =
  | { readonly kind: "run" }
  | { readonly kind: "stop"; readonly reason: ResourceInstanceStopReason }
  | { readonly kind: "archive" };

export interface ResourceWorkspaceLink {
  readonly workspaceId: string;
  readonly resourceDomainId: string;
  readonly worktreeKey: ResourceWorktreeKey;
  /** Alias to the level reached at; null reaches every project instance and the worktree's own. */
  readonly aliases: ResourceReachAliases | null;
}

/** A live executor of a linked workspace: the Docker container its reach network is named by. */
export interface LinkedExecutor extends ResourceWorkspaceLink {
  readonly executor: string;
}

export type ResourceWorkspaceLinkOutcome =
  | { readonly kind: "caller-only" }
  | { readonly kind: "linked"; readonly link: ResourceWorkspaceLink }
  /** The workspace is linked to another domain; nothing changed. */
  | { readonly kind: "other-domain"; readonly resourceDomainId: string }
  | { readonly kind: "no-such-workspace" }
  /**
   * The workspace was created never to be linked to resources (`runtime.resources: "none"` in its
   * stored spec) and runs on Boat, where a run is given its resource gateway and tunnel at launch
   * or never: nothing was written. A workspace recreated without the option can be linked, and
   * reaches its resources from its next start.
   */
  | { readonly kind: "workspace-without-resources" }
  | { readonly kind: "domain-not-active"; readonly state: Exclude<ResourceDomainState, "active"> }
  | { readonly kind: "no-such-domain" };

/** An IPv4 range sealant carves into equal subnets for its networks. */
export interface SubnetPool {
  readonly base: number;
  readonly bits: number;
  readonly prefix: number;
}

export type NetworkAllocation =
  | { readonly kind: "allocated"; readonly subnet: string }
  | { readonly kind: "pool-exhausted" };

export const ipv4 = (address: string): number | undefined => {
  const parts = address.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) {
    return undefined;
  }
  return parts.reduce((value, part) => value * 256 + Number(part), 0);
};

export const dotted = (value: number): string =>
  [24, 16, 8, 0].map((shift) => String(Math.floor(value / 2 ** shift) % 256)).join(".");

/** `10.231.0.0/16` carved into `/prefix` subnets. Throws on anything else: it is configuration. */
export const parseSubnetPool = (cidr: string, prefix: number): SubnetPool => {
  const [address, bitsText] = cidr.split("/");
  const base = address === undefined ? undefined : ipv4(address);
  const bits = Number(bitsText);
  if (base === undefined || !Number.isInteger(bits) || bits < 8 || bits > 30) {
    throw new Error(`${JSON.stringify(cidr)} is not an IPv4 range such as 10.231.0.0/16.`);
  }
  if (!Number.isInteger(prefix) || prefix <= bits || prefix > 29) {
    throw new Error(`A /${String(prefix)} subnet does not fit in ${cidr}.`);
  }
  if (base % 2 ** (32 - bits) !== 0) {
    throw new Error(`${cidr} has host bits set: write its network address.`);
  }
  return { base, bits, prefix };
};

export const poolSize = (pool: SubnetPool): number => 2 ** (pool.prefix - pool.bits);

export const subnetAt = (pool: SubnetPool, index: number): string =>
  `${dotted(pool.base + index * 2 ** (32 - pool.prefix))}/${String(pool.prefix)}`;

/** A JSON value with every object's keys in order, so equal values print equally. */
export const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : typeof value === "object" && value !== null
      ? Object.fromEntries(
          Object.entries(value)
            .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([key, inner]) => [key, canonical(inner)]),
        )
      : value;

/** The spec's digest: sha256 of its JSON with keys sorted, so equal specs share it. */
export const resourceInstanceSpecDigest = (
  spec: ResourceInstanceSpec,
  secretRevision?: string | null,
): string =>
  `sha256:${createHash("sha256")
    .update(JSON.stringify(canonical(secretRevision == null ? spec : { spec, secretRevision })))
    .digest("hex")}`;

export const withError = <A, E>(
  operation: ResourceInstanceRepoError["operation"],
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, ResourceInstanceRepoError> =>
  effect.pipe(
    Effect.mapError(
      (cause) =>
        new ResourceInstanceRepoError({
          operation,
          message: cause instanceof Error ? cause.message : `${operation} failed.`,
          cause,
        }),
    ),
  );

/** Whether Postgres refused a write by the named constraint, anywhere in the error's chain. */
export const namesConstraint = (error: unknown, constraint: string, depth = 0): boolean => {
  if (depth > 8 || typeof error !== "object" || error === null) return false;
  if ("constraint" in error && error.constraint === constraint) return true;
  const nested = Cause.isCause(error)
    ? error.reasons.flatMap((reason) => (Cause.isFailReason(reason) ? [reason.error] : []))
    : [...("cause" in error ? [error.cause] : []), ...("reason" in error ? [error.reason] : [])];
  return nested.some((next) => namesConstraint(next, constraint, depth + 1));
};

export const toRecord = (row: ResourceInstanceRow): ResourceInstanceRecord => ({
  id: ResourceInstanceId.make(row.id),
  secretEnvSealed: row.secretEnvSealed,
  secretRevision: row.secretRevision,
  allocations: row.allocations,
  resourceDomainId: row.resourceDomainId,
  key: ResourceInstanceKey.make(row.key),
  spec: row.spec,
  specDigest: row.specDigest,
  desired: row.desired,
  stopReason: row.stopReason ?? null,
  observed: row.observed,
  observedAt: row.observedAt,
  volumes: row.volumes,
  startedAt: row.startedAt,
  lastReachedAt: row.lastReachedAt,
  createdAt: row.createdAt,
  archivedAt: row.archivedAt,
});

export const linkColumns = {
  workspaceId: resourceWorkspaceLinks.workspaceId,
  resourceDomainId: resourceWorkspaceLinks.resourceDomainId,
  worktreeKey: resourceWorkspaceLinks.worktreeKey,
  aliases: resourceWorkspaceLinks.aliases,
};

/** A stored link, its aliases decoded; a row whose aliases do not decode fails. */
export const toLink = (row: {
  readonly workspaceId: string;
  readonly resourceDomainId: string;
  readonly worktreeKey: string;
  readonly aliases: Readonly<Record<string, ResourceReachLevel>> | null;
}): Effect.Effect<ResourceWorkspaceLink, Schema.SchemaError> =>
  Effect.map(
    row.aliases === null
      ? Effect.succeed(null)
      : Schema.decodeUnknownEffect(ResourceReachAliases)(row.aliases),
    (aliases) => ({
      workspaceId: row.workspaceId,
      resourceDomainId: row.resourceDomainId,
      worktreeKey: ResourceWorktreeKey.make(row.worktreeKey),
      aliases,
    }),
  );

/** A person's stop holds against `use`: what `up` leaves standing when it is the cause. */
export const heldByPerson = sql`${resourceInstances.desired} = 'stopped' and ${resourceInstances.stopReason}->>'kind' = 'person'`;

export const ALLOCATION_ATTEMPTS = 32;

/** Database helpers the pieces of this repository share. */
export const makeQueries = (db: SealantDB["Service"]) => {
  const domainState = (resourceDomainId: string) =>
    Effect.map(
      db
        .select({ state: resourceDomains.state })
        .from(resourceDomains)
        .where(eq(resourceDomains.id, resourceDomainId))
        .limit(1),
      ([row]) => row?.state,
    );
  return { domainState };
};
