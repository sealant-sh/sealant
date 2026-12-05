/**
 * What the Boat account repositories share: their records, their error, and the statements more
 * than one of them runs.
 */
import { createHash } from "node:crypto";

import { and, eq, inArray, isNotNull, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { Effect, Schema } from "effect";

import { SealantDB } from "../../client/service.js";
import {
  boatAccounts,
  boatInstall,
  boatKeyProofs,
  type BoatAccountRow,
} from "../../schema/boat-accounts.js";
import { boatRuns } from "../../schema/boat-runs.js";
import { nativePublications } from "../../schema/native-publications.js";
import { inWallet } from "../boat-wallets.js";

/** Safe failure codes: never the key, its ciphertext or a provider body. */
export class BoatAccountStoreError extends Schema.TaggedError<BoatAccountStoreError>()(
  "BoatAccountStoreError",
  {
    code: Schema.Literals([
      "unavailable",
      "invalid-record",
      "not-found",
      "removing",
      "stale-revision",
      "proof-outstanding",
    ]),
  },
) {
  override get message(): string {
    return `Boat account store: ${this.code}`;
  }
}

export type Failing<A> = Effect.Effect<A, BoatAccountStoreError>;

/** A stored Boat account as every read but the key's own returns it: never the key. */
export interface BoatAccountRecord {
  readonly id: string;
  readonly label: string;
  /** The `sealant-deployment` label of every VM and saved image sealant makes under the key. */
  readonly deploymentId: string;
  /** The `sealant-owner` of every saved image sealant builds under the key. */
  readonly builderOwner: string;
  readonly keyRevision: number;
  /** The Boat organization the account bills (`X-Boat-Org`); null: none named. */
  readonly organization: string | null;
  /**
   * What the key is, as a check observed it: `personal` (always pinned once resolved),
   * `organization` (one wallet: no pin), or null: not observed.
   */
  readonly keyKind: "personal" | "organization" | null;
  readonly createdAt: Date;
  readonly keyRotatedAt: Date | null;
  readonly removalRequestedAt: Date | null;
  readonly removedAt: Date | null;
}

/** The account's sealed key, for the one process step that opens it into a client. */
export interface BoatAccountSealedKey {
  readonly sealedKey: string;
  readonly keyId: string;
  readonly keyRevision: number;
  /** The Boat organization every request for the account names; null: none. */
  readonly organization: string | null;
  /** What the key is (`personal`, `organization`), or null: not observed. */
  readonly keyKind: string | null;
}

/** A key's last check report as stored: Boat's observations, never the key. */
export interface BoatKeyReportRecord {
  /** A stored account's id, or `default` for the install's own env key. */
  readonly account: string;
  readonly report: unknown;
  readonly observedAt: Date;
}

/** What one worker said it does for Boat, and when. */
export interface BoatLaunchReportRecord {
  /** The worker's id (`WORKER_ID`). */
  readonly worker: string;
  /** It launches Boat workspaces: its Boat adapter is registered. */
  readonly launches: boolean;
  /** It has the install's own Boat key, so a workspace that names no stored account can run. */
  readonly defaultAccount: boolean;
  /** It has the resource gateway, so a Boat workspace can reach its project's resources. */
  readonly resourceGateway: boolean;
  readonly observedAt: Date;
}

/** What a removal request found: done, or refused for what the account still has in Boat. */
export type BoatAccountRemovalRequest =
  | { readonly kind: "requested"; readonly account: BoatAccountRecord }
  | {
      readonly kind: "in-use";
      /** Runs whose VM Boat may still have under the key: no absence committed. */
      readonly liveRuns: number;
      /** Saved images sealant is building in the account right now. */
      readonly buildsInFlight: number;
    };

/**
 * What a request to change the organization an account bills found. `unchanged`: it names that
 * one already. `changed`: it names the new one from now on; its saved images stay recorded in the
 * wallet they were made in, and the worker removes them there. `in-use`: it has a run whose VM Boat
 * may hold, a run still being settled, an image build in flight or being cleaned up, or a full
 * check Boat may hold something of, each in the wallet it names now; nothing was changed.
 */
/** `account`: the stored account as it is now; absent for the install's own key. */
export type BoatAccountOrganizationChange = {
  readonly kind: "unchanged" | "changed";
  readonly account?: BoatAccountRecord;
};

/**
 * Whose objects: a stored account's, or the install's own key's (runs with no account, images of
 * its deployment, full checks of `default`).
 */
export type BoatWalletOwner =
  | { readonly accountId: string }
  | { readonly install: { readonly deploymentId: string } };

/**
 * One thing sealant made in Boat, as a request about it names it: a VM, a saved image, a VM's
 * deletion, a run (its create, before its VM is on record), or an image build.
 */
export type BoatObjectRef =
  | { readonly sandbox: string }
  | { readonly snapshot: string }
  | { readonly deletion: string }
  | { readonly run: string }
  | { readonly publication: string };

/**
 * The wallet a request about an object names: the one recorded for it (`known`; null: none, the
 * key's only wallet), not known yet (`unknown`: made before sealant recorded wallets), in none of
 * the wallets the key can bill (`unreachable`: never asked about again), or nothing of the owner's
 * names it (`unrecorded`: it is asked about in the wallet the owner creates in now).
 */
export type BoatObjectWallet =
  | { readonly kind: "known"; readonly wallet: string | null }
  | { readonly kind: "unknown" }
  | { readonly kind: "unreachable" }
  | { readonly kind: "unrecorded" };

/** What an owner made in Boat that is in none of the wallets its key can bill. */
export interface BoatUnreachableObjects {
  readonly savedImages: readonly string[];
  readonly runs: readonly string[];
  readonly builds: readonly string[];
}

/**
 * What an owner may hold in Boat whose wallet sealant does not know, and what an earlier build
 * recorded unreachable that Boat's answers can settle now (`relook`).
 */
export interface BoatUnknownObjects {
  /** Runs Boat may hold a VM for; `sandboxId` null: a create whose VM is not on record yet. */
  readonly liveRuns: readonly { readonly runId: string; readonly sandboxId: string | null }[];
  /** Saved images, by snapshot name. */
  readonly images: readonly { readonly publicationId: string; readonly name: string }[];
  /** Image builds in flight or being cleaned up, by publication id. */
  readonly builds: readonly string[];
  /** Full checks Boat may hold a VM (by id, when known) or a snapshot of. */
  readonly proofs: readonly {
    readonly id: string;
    readonly sandboxId: string | null;
    readonly snapshotName: string | null;
  }[];
  /**
   * Rows recorded unreachable, looked at again under a complete wallet list: saved images not
   * removed, image builds Boat may still hold something of, and runs whose VM Boat had reported
   * past creation (a 404 for one never reported is not absence, `boat_runs`).
   */
  readonly relook: {
    readonly images: readonly { readonly publicationId: string; readonly name: string }[];
    readonly builds: readonly string[];
    readonly runs: readonly { readonly runId: string; readonly sandboxId: string }[];
  };
}

/**
 * Where sealant found an owner's objects, and the pin to give it. `wallet` null with `found`: the key's
 * only wallet. `unreachable`: Boat's answer placed it in none of the key's wallets without proving it
 * gone. `gone`: a key of the account that made it read it by id under every wallet of a complete
 * list and Boat has it under none, which proves it gone, since Boat answers a read by id whichever
 * wallet is named: an image is then recorded removed, and a run recorded unreachable is recorded
 * not found (`relook`).
 */
export interface BoatWalletResolution {
  readonly runs: readonly (
    | { readonly runId: string; readonly wallet: string | null }
    | { readonly runId: string; readonly unreachable: true }
    | { readonly runId: string; readonly gone: true }
  )[];
  readonly images: readonly (
    | { readonly publicationId: string; readonly wallet: string | null }
    | { readonly publicationId: string; readonly unreachable: true }
    | { readonly publicationId: string; readonly gone: true }
  )[];
  /** Image builds recorded unreachable to look at again: their wallet becomes unknown. */
  readonly builds?: readonly string[];
  readonly proofs: readonly (
    | { readonly id: string; readonly wallet: string | null }
    | { readonly id: string; readonly unreachable: true }
  )[];
  /**
   * The pin: an organization's id or `personal` for a personal key, null for an organization's.
   * Given only when every run Boat may hold a VM for was found in that wallet.
   */
  readonly pin?: {
    readonly organization: string | null;
    /** What the key is; null: Boat did not show it (the pin stands for either). */
    readonly keyKind: "personal" | "organization" | null;
  };
}

/** The deployment label every VM and image of the account carries, from its id alone. */
export const boatAccountDeploymentId = (accountId: string) => `boat-account-${accountId}`;

/**
 * The builder owner of the account's saved images, from its id alone: a UUID (the builder accepts
 * only one) that no other account can have.
 */
export const boatAccountBuilderOwner = (accountId: string) => {
  const hex = createHash("sha256")
    .update(`sealant-boat-account-builder-owner:${accountId}`)
    .digest("hex");
  // RFC 9562 version 8 (custom), variant 10xx.
  const variant = ((Number.parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

export const record = (row: BoatAccountRow): BoatAccountRecord => ({
  id: row.id,
  label: row.label,
  deploymentId: row.deploymentId,
  builderOwner: row.builderOwner,
  keyRevision: row.keyRevision,
  organization: row.boatOrganization,
  keyKind: row.keyKind === "personal" || row.keyKind === "organization" ? row.keyKind : null,
  createdAt: row.createdAt,
  keyRotatedAt: row.keyRotatedAt,
  removalRequestedAt: row.removalRequestedAt,
  removedAt: row.removedAt,
});

/**
 * The account's full checks of its key that Boat may still hold something of: unfinished, or
 * finished with their cleanup pending (`boat_key_proofs`).
 */
export const proofOutstanding = (id: string) =>
  sql`select 1 from ${boatKeyProofs} where ${boatKeyProofs.account} = ${id} and (${boatKeyProofs.finishedAt} is null or ${boatKeyProofs.cleanupPending}) and ${boatKeyProofs.boatWalletState} <> 'unreachable'`;

/** Saved images Boat may hold of a deployment: in use, retiring, or their removal pending. */
export const heldImage = sql`(${nativePublications.state} in ('ready','retiring') or (${nativePublications.state} = 'quarantined' and ${nativePublications.reason} = 'native-removal-pending'))`;

/** Image builds Boat may hold a VM or a save of: queued, building, or their cleanup pending. */
export const imageBuildInFlight = sql`(${nativePublications.state} in ('reserved','building') or (${nativePublications.state} = 'quarantined' and ${nativePublications.reason} like 'native-cleanup-pending-%')) and ${nativePublications.boatWalletState} <> 'unreachable'`;

/** A saved image recorded unreachable that Boat may still hold: looked at again (`relook`). */
export const unreachableImage = sql`${nativePublications.boatWalletState} = 'unreachable' and ${nativePublications.state} not in ('removed','superseded')`;

/** An image build recorded unreachable whose VM or save Boat may still hold. */
export const unreachableBuild = sql`${nativePublications.boatWalletState} = 'unreachable' and (${nativePublications.state} in ('reserved','building') or (${nativePublications.state} = 'quarantined' and ${nativePublications.reason} like 'native-cleanup-pending-%'))`;

/**
 * A run recorded unreachable whose VM Boat had reported past creation: a 404 for it under every
 * wallet is Boat's word that the VM is gone (`boat_runs`).
 */
export const unreachableSeenRun = sql`${boatRuns.absentBasis} = 'unreachable' and ${boatRuns.sandboxId} is not null and ${boatRuns.createdSeenAt} is not null`;

/** A saved image Boat's answers prove gone: recorded removed, wherever its wallet stood. */
export const goneImage = {
  state: "removed",
  generation: sql`${nativePublications.generation} + 1`,
  claimToken: null,
  claimUntil: null,
  claimPurpose: null,
} as const;

/** The rows a gone image's record changes: a saved image Boat may have held. */
export const goneImageRow = sql`${nativePublications.publication} is not null and ${nativePublications.state} in ('ready','retiring','quarantined')`;

/** The runs of an owner: a stored account's, or the install's own (no account). */
export const ownedRuns = (owner: BoatWalletOwner) =>
  "accountId" in owner ? eq(boatRuns.accountId, owner.accountId) : isNull(boatRuns.accountId);

/** The account a full check of the owner's key is recorded under. */
export const proofAccount = (owner: BoatWalletOwner) =>
  "accountId" in owner ? owner.accountId : "default";

/** A run whose VM Boat has in none of the key's wallets: absent on that basis, never asked again. */
export const unreachableRun = {
  boatWallet: null,
  boatWalletState: "unreachable",
  absentAt: sql`now()`,
  absentBasis: "unreachable",
  heldReason: null,
  conflictingSandboxes: [],
  sealedLaunch: null,
  sealedExchange: null,
} as const;

/** A saved image's snapshot name, as its publication records it. */
export const publicationName = sql<
  string | null
>`${nativePublications.publication}->'snapshot'->'identity'->>'name'`;

export const boundary = <A, E>(effect: Effect.Effect<A, E>): Failing<A> =>
  effect.pipe(
    Effect.mapError((error) =>
      error instanceof BoatAccountStoreError
        ? error
        : new BoatAccountStoreError({ code: "unavailable" }),
    ),
  );

export const outstandingProof = or(
  isNull(boatKeyProofs.finishedAt),
  eq(boatKeyProofs.cleanupPending, true),
);

/** Database helpers the pieces of this repository share. */
export const makeQueries = (db: SealantDB["Service"]) => {
  const ownerDeployment = (owner: BoatWalletOwner) =>
    Effect.gen(function* () {
      if ("install" in owner) return owner.install.deploymentId;
      const [row] = yield* db
        .select({ deploymentId: boatAccounts.deploymentId })
        .from(boatAccounts)
        .where(eq(boatAccounts.id, owner.accountId));
      if (row === undefined)
        return yield* Effect.fail(new BoatAccountStoreError({ code: "not-found" }));
      return row.deploymentId;
    });

  /**
   * The owner's row, locked `for update` (the row a run's or an image's reservation reads `for
   * share`), with the wallet it creates in now.
   */
  const lockOwner = (owner: BoatWalletOwner) =>
    Effect.gen(function* () {
      if ("accountId" in owner) {
        const [row] = yield* db
          .select()
          .from(boatAccounts)
          .where(eq(boatAccounts.id, owner.accountId))
          .for("update");
        if (row === undefined || row.removedAt !== null)
          return yield* Effect.fail(new BoatAccountStoreError({ code: "not-found" }));
        return { row, organization: row.boatOrganization, keyKind: row.keyKind } as const;
      }
      yield* db.insert(boatInstall).values({ id: "install" }).onConflictDoNothing();
      const [row] = yield* db
        .select()
        .from(boatInstall)
        .where(eq(boatInstall.id, "install"))
        .for("update");
      if (row === undefined)
        return yield* Effect.fail(new BoatAccountStoreError({ code: "unavailable" }));
      return { row: undefined, organization: row.organization, keyKind: row.keyKind } as const;
    });

  /**
   * Records the wallet an image of unknown wallet was found in. If its recipe already has an image
   * there (one a launch built after the account was pinned), the found one is a saved image nobody
   * will launch from: it is recorded there as retiring, and removed under that wallet by the
   * removal retention runs. A build found there beside another is left as it is. Run under the
   * owner's row, which a reservation reads `for share`, so no image is reserved meanwhile.
   */
  const locateImage = (
    where: SQL | undefined,
    wallet: string | null,
    from: readonly ("unknown" | "unreachable")[] = ["unknown"],
  ) =>
    Effect.gen(function* () {
      const rows = yield* db
        .select({
          id: nativePublications.id,
          keyHash: nativePublications.keyHash,
          saved: isNotNull(nativePublications.publication),
        })
        .from(nativePublications)
        .where(and(where, inArray(nativePublications.boatWalletState, [...from])));
      for (const row of rows) {
        const [taken] = yield* db
          .select({ id: nativePublications.id })
          .from(nativePublications)
          .where(
            and(
              eq(nativePublications.keyHash, row.keyHash),
              ne(nativePublications.id, row.id),
              sql`${nativePublications.state} not in ('removed','superseded','retiring')`,
              inWallet(nativePublications, wallet),
            ),
          )
          .limit(1);
        if (taken !== undefined && !row.saved) continue;
        yield* db
          .update(nativePublications)
          .set({
            boatWallet: wallet,
            boatWalletState: "known",
            ...(taken === undefined
              ? {}
              : {
                  state: "retiring",
                  generation: sql`${nativePublications.generation} + 1`,
                  claimToken: null,
                  claimUntil: null,
                  claimPurpose: null,
                }),
          })
          .where(
            and(
              eq(nativePublications.id, row.id),
              inArray(nativePublications.boatWalletState, [...from]),
            ),
          );
      }
    });
  return { ownerDeployment, lockOwner, locateImage };
};
