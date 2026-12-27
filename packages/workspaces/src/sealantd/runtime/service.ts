import { Duplex } from "node:stream";

import type { ExecutorOrigin } from "@sealant/db";
import { type Channel } from "@sealant/runtime-client";
import {
  CaptureClass as WireCaptureClass,
  type Capabilities,
  type CaptureReplanned,
  CaptureRepositoryOutcome as WireRepositoryOutcome,
  type CaptureRepositoryReplanned,
  type CaptureStatusReport,
  type EventEnvelope,
  type ExecAccepted,
  type HealthReport,
} from "@sealant/runtime-protocol";
import { Context, Effect, Schema, Stream } from "effect";
import type * as Scope from "effect/Scope";

import type { DaemonProcessId, DaemonSessionId, DaemonSignal } from "../signals.js";

export {
  FORWARD_BINDING_REFUSALS,
  FORWARD_CONNECT_REASONS,
  type ForwardBindingRefusal,
  type ForwardConnectReason,
} from "@sealant/runtime-protocol";

export const FORWARD_OWNER_CAPABILITY = "forward.owner";

/** A daemon that takes `events.replaySpooled` names this capability. */
export const SPOOL_REPLAY_CAPABILITY = "events.spool-replay.v1";

export { LIVE_ACK_CAPABILITY, SPOOL_ACK_CAPABILITY } from "@sealant/runtime-client";

// ---------------------------------------------------------------------------------------------
// Targets
// ---------------------------------------------------------------------------------------------

/**
 * Addresses a single sealantd instance for a transport to reach. The shape is a discriminated union
 * so additional transports (ssh-gateway, k8s exec) can introduce their own variants without widening
 * the docker case.
 */
export type SealantTarget =
  | {
      readonly kind: "docker-exec";
      /** Container id or name to `docker exec` into. */
      readonly containerId: string;
      /** Absolute path of the control socket inside the container. */
      readonly socketPath: string;
    }
  | {
      readonly kind: "unix-socket";
      /** Absolute path of a control socket exposed on this host. */
      readonly socketPath: string;
    }
  | {
      /**
       * A WebSocket control frontend carrying the exact length-prefixed protobuf byte stream as
       * binary messages. Two authentication shapes, at least one REQUIRED — an unauthenticated
       * control connection is never opened:
       *
       *  - `tls`: client mTLS against sealantd's native `wss://…/control` frontend (Kubernetes,
       *    cluster-internal CA).
       *  - `auth`: a bearer token presented on the upgrade request, for endpoints where a trusted
       *    intermediary terminates auth before the daemon (the Cloudflare bridge Worker); the
       *    server certificate verifies against public PKI (or `tls.caPath` when also set).
       */
      readonly kind: "websocket";
      /** `wss://<service>.<namespace>.svc:<port>/control`, or the bridge's control URL. */
      readonly url: string;
      readonly tls?: SealantWebSocketClientTls | undefined;
      readonly auth?: { readonly bearerToken: string } | undefined;
      /**
       * Per-connection material minted at open time, for endpoints fronted by a platform proxy
       * that authenticates every connection with a short-lived credential of its own (AWS Lambda
       * MicroVMs: a ≤ 60-minute endpoint token carried as WebSocket subprotocols). Called once per
       * `open`; its failure fails the open. Runtime owners may also return explicit daemon
       * `auth` and a refreshed URL. Extra headers alone never authorize a connection.
       */
      readonly prepare?: Effect.Effect<WebSocketConnectMaterial, ConnectMaterialError> | undefined;
    }
  | {
      /**
       * A runtime-provided scoped Node `Duplex` byte stream (e.g. a multiplexed `control` stream
       * over `NodeWssHub` to a paired personal compute node, ADR 0030).
       */
      readonly kind: "duplex";
      /** Stable non-secret identity for connection pooling (`node://<nodeId>/<resourceId>`). */
      readonly identity: string;
      /** Opens the scoped `Duplex` carrying the daemon's protobuf stream. */
      readonly open: Effect.Effect<Duplex, ConnectMaterialError, Scope.Scope>;
    };

/** Runtime-owned connection material, refreshed for one WebSocket upgrade. */
export interface WebSocketConnectMaterial {
  /** A refreshed hosted endpoint and explicit daemon authority supplied by its runtime owner. */
  readonly url?: string;
  readonly auth?: { readonly bearerToken: string };
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly protocols?: readonly string[] | undefined;
}

/** Client-side mTLS material for the `websocket` target: PEM file paths, read at open time. */
export interface SealantWebSocketClientTls {
  /** CA bundle that signed the workspace server certificate. */
  readonly caPath: string;
  /** Control-plane client certificate (must carry the `clientAuth` EKU). */
  readonly certPath: string;
  readonly keyPath: string;
  /** Overrides SNI/verification name; defaults to the URL host. */
  readonly servername?: string;
}

// ---------------------------------------------------------------------------------------------
// Errors (Schema.TaggedError — matches packages/db + source-integrations idiom)
// ---------------------------------------------------------------------------------------------

/** Operations surfaced on the typed error channel, kept constrained for consistent metadata. */
const sealantOperationSchema = Schema.Literals([
  "open",
  "connect",
  "health",
  "capabilities",
  "exec",
  "execAttached",
  "writeStdin",
  "closeStdin",
  "signalProcess",
  "signalSession",
  "shutdown",
  "events",
  "replaySpooledEvents",
  "claimSpooledEvents",
  "ackSpooledEvents",
  "ackLiveEvents",
  "openSession",
  "closeSession",
  "resizePty",
  "listSessions",
  "writeSessionInput",
  "attachSession",
  "readSessionOutput",
  "openForward",
  "closeForward",
  "bindMount",
  "captureFlush",
  "captureStatus",
  "captureReplan",
  "dotfilesApply",
]);

export type SealantOperation = typeof sealantOperationSchema.Type;

/** The closed set of forward targets: workspace loopback, or the dind sidecar's alias. */
export type SealantForwardHost = "127.0.0.1" | "localhost" | "docker";

/**
 * Forward transport: a TCP byte stream (default), or connected UDP where one
 * channel frame is exactly one datagram — the conduit is message-framed end
 * to end, so boundaries survive the whole relay.
 */
export type SealantForwardProtocol = "tcp" | "udp";

/** Failure opening/holding the underlying transport (spawn failure, child exit, stream error). */
/**
 * A target's per-connection material (`prepare`) could not be had: the runtime owner refused the
 * run or could not reach what mints it. `message` never carries the material.
 */
export class ConnectMaterialError extends Schema.TaggedError<ConnectMaterialError>()(
  "ConnectMaterialError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

export class TransportError extends Schema.TaggedError<TransportError>()("TransportError", {
  operation: sealantOperationSchema,
  message: Schema.String,
  cause: Schema.Defect(),
  /** HTTP status of a refused WebSocket upgrade. */
  status: Schema.optional(Schema.Number),
  /** The refusing frontend's classified reason (`{"error": code}`), never free text. */
  reason: Schema.optional(Schema.String),
}) {}

export class SealantForwardBindingUnsupported extends Schema.TaggedError<SealantForwardBindingUnsupported>()(
  "SealantForwardBindingUnsupported",
  { ownerSessionId: Schema.String },
) {}

/** A typed control error returned by the daemon (wraps the SDK's `SealantError`). */
export class SealantControlError extends Schema.TaggedError<SealantControlError>()(
  "SealantControlError",
  {
    operation: sealantOperationSchema,
    /** Stable daemon error code (numeric `ControlErrorCode`). */
    code: Schema.Number,
    message: Schema.String,
    detailJson: Schema.optional(Schema.String),
  },
) {}

/** Any other unexpected defect crossing the SDK boundary, kept on the typed channel. */
export class SealantUnexpectedError extends Schema.TaggedError<SealantUnexpectedError>()(
  "SealantUnexpectedError",
  {
    operation: sealantOperationSchema,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

/**
 * A followed session output journal stopped short of the session's end: the connection or the
 * attach channel went away, or the daemon reported the attachment fell behind its retained
 * journal. Nothing after the last record was lost from the journal; follow again from the next
 * sequence.
 */
export class SealantSessionOutputCut extends Schema.TaggedError<SealantSessionOutputCut>()(
  "SealantSessionOutputCut",
  {
    sessionId: Schema.String,
    reason: Schema.String,
  },
) {}

export const sealantErrorSchema = Schema.Union([
  TransportError,
  SealantControlError,
  SealantUnexpectedError,
]);

/**
 * The daemon's capture status after a flush (wire `CaptureStatusReport`), with JSON-safe numbers:
 * `pending` and `fenced` are what a caller gates on before letting an executor go away.
 */
export interface CaptureFlushReport {
  readonly epoch: number;
  readonly worktreeId: string;
  readonly headN?: number | undefined;
  readonly pending: number;
  readonly stagedBytes: number;
  readonly uploadedObjects: number;
  readonly uploadedBytes: number;
  readonly registered: number;
  readonly fenced: boolean;
  readonly paused: boolean;
  readonly lastSnapUnixMs?: number | undefined;
  /**
   * Capture classes the registrar refused for the session's byte quota: nothing of these ships
   * until the next epoch or `capture.replan`. Non-empty means work is NOT being saved.
   */
  readonly refused: readonly CaptureClassName[];
  /**
   * The agreed FINAL semantics (sealantd `capture.flush` kind FINAL): true only when the daemon
   * quiesced every managed process, then snapshotted the small AND bulk classes, and registered
   * everything. The ONLY proof a capture-sourced executor may go away: `pending === 0` alone is
   * not (a daemon that never snapshotted bulk reports an empty queue). Absent from every daemon
   * that predates the field, which a consumer reads as not complete.
   */
  readonly complete?: boolean | undefined;
  /** Bytes staged on the executor that no upload has taken yet (sealantd `pending_bytes`). */
  readonly pendingBytes?: number | undefined;
  /** Of `pending`, the bulk captures still uploading (sealantd `pending_bulk`). */
  readonly pendingBulk?: number | undefined;
  /**
   * Why the last final flush is not complete (sealantd `incomplete_reason`): `not-final`,
   * `in-progress`, `processes-remain`, `sweep-unavailable`, `snapshot-failed`, `unreadable`,
   * `fenced`, `conflict`, `deadline`, `ship-failed`, `pending`, `sealing` (nothing pending, the
   * chain's seal not yet acknowledged: ask for FINAL again), `changed` (the disk changed after
   * the final flush's snap: not saved, ask for FINAL again), `store-fidelity` (the store cannot
   * hold every manifest feature the daemon writes: a FINAL never completes there), `internal`.
   * A class whose last
   * snap failed (`snaps`) is `snapshot-failed` too. A repository's root (`roots`) can also say
   * `unavailable` (no engine runs on it, and its disk may hold work) or `not_a_repository` (the
   * path holds something else, which fails no flush). Absent when complete, or from a daemon that
   * predates it. Every reason is not saved; only `complete: true` is.
   */
  readonly incompleteReason?: string | undefined;
  /**
   * Paths the last snap of each class could not read, summed over both classes (sealantd
   * `unreadable`). Never taken as deleted: an automatic snap carries the last captured content
   * forward, a final snap fails instead.
   */
  readonly unreadable?: number | undefined;
  /** Of `unreadable`, the paths whose last captured content was carried forward (`carried`). */
  readonly carried?: number | undefined;
  /**
   * The first unreadable paths, virtual (`tree/<path>`, `.git/<path>`, `harness/<path>`), small
   * class first (sealantd `unreadable_paths`, at most 20). Absent when none are reported.
   */
  readonly unreadablePaths?: readonly string[] | undefined;
  /**
   * A capture the registrar refused to register that the executor is working through
   * (`missing-objects`, `unrestorable`; sealantd `register_refused`). Nothing is dropped: its
   * objects are uploaded again and it is rebuilt from disk.
   */
  readonly registerRefused?: string | undefined;
  /** That refused capture's chain position (`register_refused_n`). */
  readonly registerRefusedN?: number | undefined;
  /** The first keys the registrar named as missing (`register_missing`, at most 20). */
  readonly registerMissing?: readonly string[] | undefined;
  /** Register refusals the daemon has seen since it started (`register_refusals`). */
  readonly registerRefusals?: number | undefined;
  /** The refused capture waits to be rebuilt from disk; nothing behind it registers first. */
  readonly repairing?: boolean | undefined;
  /**
   * A bulk build is in progress (`bulk_building`): its capture is not queued yet, so `pending`
   * does not count it. A drain is not done while this is true.
   */
  readonly bulkBuilding?: boolean | undefined;
  /**
   * Each captured class's snaps (sealantd `snaps`, `CaptureClassSnaps`): how many failed, and
   * the last one's error while it fails. A snap that fails stages nothing: what changed since the
   * last capture is on the executor's disk only. Absent from a daemon that predates it.
   */
  readonly snaps?: readonly CaptureClassSnaps[] | undefined;
  /**
   * Derived from `snaps` for consumers that read one error: the error of the class that has been
   * failing longest. Present means the executor's newest work is NOT being captured, whatever
   * `pending` says. Absent while no class's last snap failed.
   */
  readonly lastSnapError?: string | undefined;
  /** Derived from `snaps`: when the earliest current run of failed snaps began (Unix ms). */
  readonly snapFailingSinceUnixMs?: number | undefined;
  /** Derived from `snaps`: failed snaps of every class since the daemon started. */
  readonly snapsFailed?: number | undefined;
  /**
   * Where in the executor's own history this answer was made (decision 17): its epoch, launch,
   * boot, boot generation and an observation number that only grows within the boot, with the
   * capture head. sealant
   * orders and supersedes evidence by it, never by its own clocks (`statusSupersedes`). Absent
   * from a daemon that predates the stamp: such answers cannot be ordered by position, and
   * evidence nothing else orders fails closed.
   */
  readonly origin?: ExecutorOrigin | undefined;
  /**
   * A capture step running past its bound (sealantd `overdue`, 31): what is running, since when,
   * for how long and against which bound. Present only while a step is past its bound; absent
   * from a daemon that predates it. Reported so a stuck capture is visible while it is stuck; it
   * is not a verdict — the step's own limit kills it and the snap fails (`snaps`).
   */
  readonly overdue?: CaptureOverdue | undefined;
  /**
   * The executor booted under an owner map (sealantd `owner_map`, 32). False from a daemon that
   * predates it.
   */
  readonly ownerMap?: boolean | undefined;
  /**
   * Every root the executor captures, the main one first, when the session holds repositories
   * (sealantd ADR-0016, `roots` 33). The report's own `pending`, `pendingBulk`, `pendingBytes` and
   * `stagedBytes` are then sums over them, `refused`, `bulkBuilding` and `repairing` hold for any of
   * them, and `complete` needs every one. Everything else is the main root's: read what a repository
   * uploaded, or why its snaps fail, from its own entry. Absent with a main root alone, and from a
   * daemon that predates it.
   */
  readonly roots?: readonly CaptureRootReport[] | undefined;
}

/** One capture root of a session that holds repositories (wire `CaptureRootStatus`). */
export interface CaptureRootReport {
  /** The repository's name; empty for the main root. */
  readonly name: string;
  /** The root, absolute. */
  readonly path: string;
  /** The root's own status, at its position in its own order. */
  readonly status: Omit<CaptureFlushReport, "roots">;
}

/** The roots of `report` that are repositories; none when the session holds a main root alone. */
export const repositoryRoots = (
  report: Pick<CaptureFlushReport, "roots">,
): readonly CaptureRootReport[] => (report.roots ?? []).filter((root) => root.name !== "");

/**
 * What every root of the executor has shipped since its daemon started. The report's own counters
 * are the main root's alone, so a large repository uploading would read as no progress.
 */
export const captureShipped = (
  report: CaptureFlushReport,
): Pick<CaptureFlushReport, "uploadedObjects" | "uploadedBytes" | "registered"> =>
  repositoryRoots(report).reduce(
    (sum, { status }) => ({
      uploadedObjects: sum.uploadedObjects + status.uploadedObjects,
      uploadedBytes: sum.uploadedBytes + status.uploadedBytes,
      registered: sum.registered + status.registered,
    }),
    {
      uploadedObjects: report.uploadedObjects,
      uploadedBytes: report.uploadedBytes,
      registered: report.registered,
    },
  );

/** A capture step past its bound (wire `CaptureOverdue`). */
export interface CaptureOverdue {
  /** What is running, outermost first, `›`-separated (`small snap › git cat-file --batch-check`). */
  readonly step: string;
  /** When it started, Unix ms (display only: evidence is ordered by `origin`). */
  readonly startedUnixMs: number;
  /** How long it had been running when the answer was computed, ms. */
  readonly runningMs: number;
  /** How long it is expected to take at most, ms. */
  readonly boundMs: number;
}

/** One capture class's snaps (wire `CaptureClassSnaps`). */
export interface CaptureClassSnaps {
  readonly class: CaptureClassName;
  /** Snaps of this class that failed since the daemon started. */
  readonly snapsFailed: number;
  /** The last snap's error, while the last snap failed; absent once one succeeds. */
  readonly lastSnapError?: string | undefined;
  /** When the current run of failed snaps began (Unix ms), while the last snap failed. */
  readonly snapFailingSinceUnixMs?: number | undefined;
}

/**
 * The flat snap-failure fields derived from `snaps`: the error of the class failing longest (a
 * failing class that reports no start counts as the newest), the earliest start, and the sum of
 * failed snaps. Absent `snaps` derives nothing. Exported for the drain and tests.
 */
export const snapFailureSummary = (
  snaps: readonly CaptureClassSnaps[] | undefined,
): Pick<CaptureFlushReport, "lastSnapError" | "snapFailingSinceUnixMs" | "snapsFailed"> => {
  if (snaps === undefined) {
    return {};
  }
  const snapsFailed = snaps.reduce((sum, entry) => sum + entry.snapsFailed, 0);
  let longest: CaptureClassSnaps | undefined;
  for (const entry of snaps) {
    if (entry.lastSnapError === undefined) {
      continue;
    }
    const since = entry.snapFailingSinceUnixMs ?? Number.POSITIVE_INFINITY;
    const longestSince = longest?.snapFailingSinceUnixMs ?? Number.POSITIVE_INFINITY;
    if (longest === undefined || since < longestSince) {
      longest = entry;
    }
  }
  const earliest = snaps.reduce<number | undefined>(
    (min, entry) =>
      entry.lastSnapError === undefined || entry.snapFailingSinceUnixMs === undefined
        ? min
        : min === undefined
          ? entry.snapFailingSinceUnixMs
          : Math.min(min, entry.snapFailingSinceUnixMs),
    undefined,
  );
  return {
    snapsFailed,
    ...(longest?.lastSnapError === undefined ? {} : { lastSnapError: longest.lastSnapError }),
    ...(earliest === undefined ? {} : { snapFailingSinceUnixMs: earliest }),
  };
};

/**
 * What a `capture.flush` asks for. `final`: this executor is ending — the daemon stops admitting
 * processes, terminates and awaits every managed one, snapshots both classes, then ships until
 * nothing is pending, and reports `complete`. `suspend`: today's meaning (checkpoint / handoff;
 * processes keep running).
 *
 * After a final flush the daemon refuses exec, sessions, sftp, execution starts, binds and
 * replans for good: the executor is never reused, and whatever must be read from it is read
 * before.
 *
 * Sent as the wire's `CaptureFlushArgs { kind = 1, deadline_ms = 2, grace_ms = 3 }` (sealantd
 * 0.19.0). A daemon before 0.19.0 reads the message as empty and runs its only flush, whatever
 * `kind` says.
 */
export interface CaptureFlushRequest {
  readonly kind: "final" | "suspend";
  /** How long the daemon may take (wire `deadline_ms`). */
  readonly deadlineMs?: number;
  /**
   * Final only: how long managed processes get between SIGTERM and SIGKILL (wire `grace_ms`),
   * counted inside `deadlineMs`.
   */
  readonly graceMs?: number;
}

/** A capture class as the control plane names it (wire `CaptureClass`). */
export type CaptureClassName = "small" | "bulk";

const captureClassName = (value: WireCaptureClass): CaptureClassName | undefined =>
  value === WireCaptureClass.SMALL ? "small" : value === WireCaptureClass.BULK ? "bulk" : undefined;

/** Wire → report: uint64 fields arrive as bigint and become JSON-safe numbers. Exported for tests. */
export const captureFlushReportFromWire = (report: CaptureStatusReport): CaptureFlushReport => ({
  ...rootReportFromWire(report),
  ...(report.roots.length === 0
    ? {}
    : {
        roots: report.roots.flatMap((root) =>
          root.status === undefined
            ? []
            : [{ name: root.name, path: root.path, status: rootReportFromWire(root.status) }],
        ),
      }),
});

/** One root's own status: every field but `roots`, which only the whole answer carries. */
const rootReportFromWire = (report: CaptureStatusReport): Omit<CaptureFlushReport, "roots"> => ({
  epoch: Number(report.epoch),
  worktreeId: report.worktreeId,
  ...(report.headN === undefined ? {} : { headN: Number(report.headN) }),
  pending: Number(report.pending),
  stagedBytes: Number(report.stagedBytes),
  uploadedObjects: Number(report.uploadedObjects),
  uploadedBytes: Number(report.uploadedBytes),
  registered: Number(report.registered),
  fenced: report.fenced,
  paused: report.paused,
  ...(report.lastSnapUnixMs === undefined ? {} : { lastSnapUnixMs: Number(report.lastSnapUnixMs) }),
  refused: report.refused.flatMap((value) => {
    const name = captureClassName(value);
    return name === undefined ? [] : [name];
  }),
  // Fields a newer daemon reports (sealantd 13-31, the origin stamp and `overdue` included). One
  // structural reader for every path (status, flush, a lost FINAL read again): a typed helper that
  // names fields one by one drops what it forgets (review 11: origin). The pinned wire
  // type does not declare them, so they are read structurally: a 0.18.2 message never carries
  // them and they stay absent (complete = unknown).
  ...optionalWireFields(report),
});

const wireCount = (value: unknown): number | undefined =>
  typeof value === "bigint" || typeof value === "number" ? Number(value) : undefined;

const wireText = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const wireTexts = (value: unknown): readonly string[] | undefined => {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const texts = value.filter((item): item is string => typeof item === "string");
  return texts.length === 0 ? undefined : texts;
};

/** A field `report` carries, read structurally; `undefined` when it does not carry it. */
const wireField = (report: object, key: string): unknown =>
  key in report ? Reflect.get(report, key) : undefined;

type OptionalWireField =
  | "complete"
  | "pendingBytes"
  | "pendingBulk"
  | "incompleteReason"
  | "unreadable"
  | "carried"
  | "unreadablePaths"
  | "registerRefused"
  | "registerRefusedN"
  | "registerMissing"
  | "registerRefusals"
  | "repairing"
  | "bulkBuilding"
  | "snaps"
  | "lastSnapError"
  | "snapFailingSinceUnixMs"
  | "snapsFailed"
  | "origin"
  | "overdue"
  | "ownerMap";

/** One wire `CaptureClassSnaps`, read structurally; `undefined` for an unknown class. */
const wireClassSnaps = (value: unknown): CaptureClassSnaps | undefined => {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const classValue = wireField(value, "class");
  const name =
    classValue === WireCaptureClass.SMALL
      ? "small"
      : classValue === WireCaptureClass.BULK
        ? "bulk"
        : undefined;
  if (name === undefined) {
    return undefined;
  }
  const lastSnapError = wireText(wireField(value, "lastSnapError"));
  const snapFailingSinceUnixMs = wireCount(wireField(value, "snapFailingSinceUnixMs"));
  return {
    class: name,
    snapsFailed: wireCount(wireField(value, "snapsFailed")) ?? 0,
    ...(lastSnapError === undefined ? {} : { lastSnapError }),
    ...(snapFailingSinceUnixMs === undefined ? {} : { snapFailingSinceUnixMs }),
  };
};

/** Wire `snaps` (26); absent when the message does not carry it or carries no known class. */
const wireSnaps = (value: unknown): readonly CaptureClassSnaps[] | undefined => {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const snaps = value.flatMap((item) => {
    const entry = wireClassSnaps(item);
    return entry === undefined ? [] : [entry];
  });
  return snaps.length === 0 ? undefined : snaps;
};

/**
 * Every CaptureStatusReport field past the pinned wire (sealantd 13–31), read structurally: a
 * field the message does not carry stays absent, never a default. The flat snap-failure fields
 * are derived from `snaps`.
 */
const optionalWireFields = (report: object): Pick<CaptureFlushReport, OptionalWireField> => {
  const complete = wireField(report, "complete");
  const repairing = wireField(report, "repairing");
  const bulkBuilding = wireField(report, "bulkBuilding");
  const ownerMap = wireField(report, "ownerMap");
  const pendingBytes = wireCount(wireField(report, "pendingBytes"));
  const pendingBulk = wireCount(wireField(report, "pendingBulk"));
  const unreadable = wireCount(wireField(report, "unreadable"));
  const carried = wireCount(wireField(report, "carried"));
  const registerRefusedN = wireCount(wireField(report, "registerRefusedN"));
  const registerRefusals = wireCount(wireField(report, "registerRefusals"));
  const snaps = wireSnaps(wireField(report, "snaps"));
  const incompleteReason = wireText(wireField(report, "incompleteReason"));
  const registerRefused = wireText(wireField(report, "registerRefused"));
  const unreadablePaths = wireTexts(wireField(report, "unreadablePaths"));
  const registerMissing = wireTexts(wireField(report, "registerMissing"));
  return {
    ...(typeof complete === "boolean" ? { complete } : {}),
    ...(pendingBytes === undefined ? {} : { pendingBytes }),
    ...(pendingBulk === undefined ? {} : { pendingBulk }),
    ...(incompleteReason === undefined ? {} : { incompleteReason }),
    ...(unreadable === undefined ? {} : { unreadable }),
    ...(carried === undefined ? {} : { carried }),
    ...(unreadablePaths === undefined ? {} : { unreadablePaths }),
    ...(registerRefused === undefined ? {} : { registerRefused }),
    ...(registerRefusedN === undefined ? {} : { registerRefusedN }),
    ...(registerMissing === undefined ? {} : { registerMissing }),
    ...(registerRefusals === undefined ? {} : { registerRefusals }),
    ...(typeof repairing === "boolean" ? { repairing } : {}),
    ...(typeof bulkBuilding === "boolean" ? { bulkBuilding } : {}),
    ...(snaps === undefined ? {} : { snaps }),
    ...snapFailureSummary(snaps),
    ...wireOrigin(report),
    ...wireOverdue(wireField(report, "overdue")),
    ...(typeof ownerMap === "boolean" ? { ownerMap } : {}),
  };
};

/**
 * Wire `overdue` (31): a capture step past its bound. Every field or none: a message that names
 * no step, or lacks any figure, reports nothing overdue.
 */
const wireOverdue = (value: unknown): Pick<CaptureFlushReport, "overdue"> => {
  if (typeof value !== "object" || value === null) {
    return {};
  }
  const step = wireText(wireField(value, "step"));
  const startedUnixMs = wireCount(wireField(value, "startedUnixMs"));
  const runningMs = wireCount(wireField(value, "runningMs"));
  const boundMs = wireCount(wireField(value, "boundMs"));
  if (
    step === undefined ||
    startedUnixMs === undefined ||
    runningMs === undefined ||
    boundMs === undefined
  ) {
    return {};
  }
  return { overdue: { step, startedUnixMs, runningMs, boundMs } };
};

/**
 * The executor-origin stamp a newer daemon puts on every status and FINAL answer (decision 17):
 * wire `launch` (27), `boot_id` (28), `boot_generation` (29) and `observation` (30), with the
 * report's own `epoch` and `head_n`. A stamp missing any of them orders nothing and is dropped.
 */
const wireOrigin = (report: object): Pick<CaptureFlushReport, "origin"> => {
  const epoch = wireCount(wireField(report, "epoch"));
  const launch = wireText(wireField(report, "launch"));
  const bootId = wireText(wireField(report, "bootId"));
  const bootGeneration = wireCount(wireField(report, "bootGeneration"));
  const observation = wireCount(wireField(report, "observation"));
  const headN = wireCount(wireField(report, "headN"));
  if (
    epoch === undefined ||
    launch === undefined ||
    bootId === undefined ||
    bootGeneration === undefined ||
    observation === undefined
  ) {
    return {};
  }
  return {
    origin: {
      epoch,
      launch,
      bootId,
      bootGeneration,
      observation,
      ...(headN === undefined ? {} : { headN }),
    },
  };
};

/**
 * The daemon's answer to `capture.replan` (wire `CaptureReplanned`), with JSON-safe numbers: the
 * worktree and epoch the executor now captures under, and what the delta materialise touched.
 * `unchanged` is the idempotent case (the plan answered the worktree and epoch already in force).
 */
export interface CaptureReplanReport {
  readonly worktreeId: string;
  readonly epoch: number;
  readonly headN?: number | undefined;
  readonly headCaptureId?: string | undefined;
  readonly filesWritten: number;
  readonly bytesWritten: number;
  readonly filesSkipped: number;
  readonly bytesSkipped: number;
  readonly removed: number;
  readonly unchanged: boolean;
  /**
   * What the re-plan did with each repository the plan names, and each it no longer does (sealantd
   * ADR-0016). The fields above are the main root's. One that failed fails neither the re-plan nor
   * another root. Absent when there is none, and from a daemon that predates it.
   */
  readonly repositories?: readonly CaptureRepositoryReplan[] | undefined;
}

/**
 * What a re-plan did with a repository (wire `CaptureRepositoryOutcome`). `unknown`: a newer daemon
 * said something this control plane cannot name.
 */
export type CaptureRepositoryOutcomeName =
  | "unchanged"
  | "materialised"
  | "adopted"
  | "resumed"
  | "stopped"
  | "failed"
  | "unknown";

/** One repository's part of a re-plan (wire `CaptureRepositoryReplanned`). */
export interface CaptureRepositoryReplan {
  readonly name: string;
  /** The root, absolute. */
  readonly path: string;
  readonly worktreeId: string;
  /** The lease epoch the plan names for it. */
  readonly epoch: number;
  readonly outcome: CaptureRepositoryOutcomeName;
  /** The capture it stands on: the head materialised, or the checkpoint an adopt staged. */
  readonly headN?: number | undefined;
  readonly headCaptureId?: string | undefined;
  /**
   * Why it `failed`: `not_a_repository`, `invalid_repository`, `store_unfit`, `restore_failed` or
   * `snapshot_failed`.
   */
  readonly errorCode?: string | undefined;
  /** The error in words. */
  readonly error?: string | undefined;
}

const repositoryOutcomeName = (value: WireRepositoryOutcome): CaptureRepositoryOutcomeName => {
  switch (value) {
    case WireRepositoryOutcome.UNCHANGED:
      return "unchanged";
    case WireRepositoryOutcome.MATERIALISED:
      return "materialised";
    case WireRepositoryOutcome.ADOPTED:
      return "adopted";
    case WireRepositoryOutcome.RESUMED:
      return "resumed";
    case WireRepositoryOutcome.STOPPED:
      return "stopped";
    case WireRepositoryOutcome.FAILED:
      return "failed";
    // proto3 enums are open: a newer daemon's value arrives as its number.
    case WireRepositoryOutcome.UNSPECIFIED:
    default:
      return "unknown";
  }
};

const repositoryReplanFromWire = (
  repository: CaptureRepositoryReplanned,
): CaptureRepositoryReplan => ({
  name: repository.name,
  path: repository.path,
  worktreeId: repository.worktreeId,
  epoch: Number(repository.epoch),
  outcome: repositoryOutcomeName(repository.outcome),
  ...(repository.headN === undefined ? {} : { headN: Number(repository.headN) }),
  ...(repository.headCaptureId === undefined ? {} : { headCaptureId: repository.headCaptureId }),
  ...(repository.errorCode === undefined ? {} : { errorCode: repository.errorCode }),
  ...(repository.error === undefined ? {} : { error: repository.error }),
});

/** Wire → report: uint64 fields arrive as bigint and become JSON-safe numbers. Exported for tests. */
export const captureReplanReportFromWire = (report: CaptureReplanned): CaptureReplanReport => ({
  worktreeId: report.worktreeId,
  epoch: Number(report.epoch),
  ...(report.headN === undefined ? {} : { headN: Number(report.headN) }),
  ...(report.headCaptureId === undefined ? {} : { headCaptureId: report.headCaptureId }),
  filesWritten: Number(report.filesWritten),
  bytesWritten: Number(report.bytesWritten),
  filesSkipped: Number(report.filesSkipped),
  bytesSkipped: Number(report.bytesSkipped),
  removed: Number(report.removed),
  unchanged: report.unchanged,
  ...(report.repositories.length === 0
    ? {}
    : { repositories: report.repositories.map(repositoryReplanFromWire) }),
});

/** Union of everything that can fail on a `SealantRuntime`/`SealantSession` Effect. */
export type SealantError = typeof sealantErrorSchema.Type;

// ---------------------------------------------------------------------------------------------
// Transport seam
// ---------------------------------------------------------------------------------------------

/**
 * Pluggable control-channel transport. `open` yields a `Duplex` carrying the raw, length-prefixed
 * protobuf control frames (NOT a PTY: framing is binary). The returned Duplex is `Scope`-bound — its
 * finalizer tears the underlying child/socket down.
 */
export interface SealantTransportService {
  readonly open: (target: SealantTarget) => Effect.Effect<Duplex, TransportError, Scope.Scope>;
}

export class SealantTransport extends Context.Service<SealantTransport, SealantTransportService>()(
  "@sealant/workspaces/sealantd/runtime/SealantTransport",
) {}

// ---------------------------------------------------------------------------------------------
// Runtime service
// ---------------------------------------------------------------------------------------------

/** Options accepted by `SealantSession.exec` (mirrors the SDK's `ExecOptions`). */
export interface SealantExecOptions {
  readonly executable: string;
  readonly args?: readonly string[];
  readonly executionId?: string;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly stdin?: boolean;
  readonly timeoutMillis?: number;
  readonly background?: boolean;
  /**
   * Run the process as this Linux user (a login name or a decimal uid; sealantd 0.20's
   * `ExecArgs.user`, capability `exec.user`). Only a daemon that reports `exec.user` knows the
   * field: an older one ignores it and would run the process as root, so a caller checks the
   * capability first (`liveProcessUserChannel`). Absent: the daemon's own user, as before.
   */
  readonly user?: string;
}

/** How an attached process ended: the daemon's `StreamEnd` for its channel. */
export interface SealantAttachedExit {
  readonly exitCode?: number | undefined;
  readonly signal?: number | undefined;
  readonly error?: string | undefined;
}

/** A process started with {@link SealantSession.execAttached}. */
export interface SealantAttachedProcess {
  readonly processId: string;
  /** stdout and stderr together, raw, in the order the process wrote them; ends at its exit. */
  readonly output: Stream.Stream<Uint8Array, SealantError>;
  /** How it ended, once its output has ended; fails when the channel was lost instead. */
  readonly exit: Effect.Effect<SealantAttachedExit, SealantError>;
}

/** Options for opening a PTY session (mirrors the daemon's `OpenSessionArgs`). */
/**
 * How a session's leader is wired: a pseudoterminal (interactive shells, TUIs) or plain stdio
 * pipes with no tty (protocol processes such as JSON-RPC servers — stdout is the recorded output,
 * stderr is recorded as diagnostics only, `writeSessionInput` feeds stdin, resize is rejected).
 */
export type SealantSessionMode = "pty" | "pipe";

export interface SealantOpenSessionOptions {
  /** The run id, threaded as the daemon execution id so the session's events attribute to it. */
  readonly executionId?: string;
  /** The program the session runs (defaults to the daemon's configured shell, `/bin/bash`). */
  readonly shell?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly cols: number;
  readonly rows: number;
  readonly term?: string;
  /** Leader wiring; defaults to `pty`. */
  readonly mode?: SealantSessionMode;
  /** Run the leader as this Linux user (`OpenSessionArgs.user`; see `SealantExecOptions.user`). */
  readonly user?: string;
}

/**
 * A person's dotfiles applied into their home, as their user (sealantd's `dotfiles.apply`, Mend's
 * ADR 0016 decision 11): `user` is a login name or a decimal uid (never root; the daemon refuses
 * it), its passwd home the target. At least one of `repository` and `archiveDir`; the repository
 * applies first, as at boot. Nothing here carries a credential: a repository is cloned with none.
 */
export interface SealantDotfilesApplyArgs {
  readonly user: string;
  readonly repository?: {
    readonly url: string;
    /** Branch or ref; absent clones the remote's default branch. */
    readonly reference?: string;
    readonly manager?: "auto" | "chezmoi" | "stow" | "copy";
    readonly target?: "home" | "config";
    readonly bootstrap: boolean;
    readonly bootstrapCommand?: string;
  };
  /** A directory of staged archives (`manifest.json` and `<index>.tar.gz`). */
  readonly archiveDir?: string;
  /** The execution the bootstrap's process belongs to (the run that records it). */
  readonly executionId?: string;
}

/** The daemon's answer: every file is applied; the bootstraps, if any, run as one process. */
export interface SealantDotfilesApplied {
  /** The login name applied as. */
  readonly user: string;
  /** The home applied into (the user's passwd home). */
  readonly home: string;
  /** The bootstrap process, started as the user; absent when no tree had one to run. */
  readonly bootstrap?: { readonly processId: string; readonly pid: number };
}

/** The daemon's accepted-session handle. */
export interface SealantSessionOpened {
  readonly sessionId: string;
  readonly processId: string;
  readonly pid: number;
}

/** One live PTY session as reported by `listSessions`. */
export interface SealantSessionSummary {
  readonly sessionId: string;
  readonly processId: string;
  readonly pid: number;
  readonly cols: number;
  readonly rows: number;
  readonly mode: SealantSessionMode;
  readonly executionId?: string;
}

/** How a session's leader ended, as the daemon reports it. */
export interface SealantSessionExit {
  readonly exitCode?: number;
  readonly signal?: number;
}

/** A session's output journal cursors (sealantd `readSessionOutput`). */
export interface SealantSessionOutputWindow {
  /** The oldest sequence the journal still holds; the output before it was rotated out. */
  readonly firstAvailableSequence: bigint;
  /** The sequence the journal's next record takes. */
  readonly nextSequence: bigint;
  /** Present once the leader exited. */
  readonly exit?: SealantSessionExit;
}

/**
 * One element of a followed session output journal: a record, records the journal no longer
 * held, or the session's end.
 */
export type SealantSessionOutput =
  | {
      readonly kind: "output";
      /** The record's journal sequence, as sealantd stamped it: from 0 for the session's life. */
      readonly sequence: bigint;
      readonly data: Uint8Array;
    }
  | {
      /**
       * The records from `from` up to before `to` were rotated out of the journal before they
       * could be sent. The next record, if any, is `to`.
       */
      readonly kind: "skipped";
      readonly from: bigint;
      readonly to: bigint;
    }
  | ({ readonly kind: "exited" } & SealantSessionExit);

/**
 * A live, connected control session against one sealantd instance. All methods are
 * exception-free: failures land on the typed `SealantError` channel. The session's lifetime is the
 * `Scope` it was opened in — when that scope closes, the client and transport are released.
 */
export interface SealantSession {
  /** Round-trips a health probe; proves the control channel is live. */
  readonly health: Effect.Effect<HealthReport, SealantError>;
  /** Returns the daemon's advertised capabilities. */
  readonly capabilities: Effect.Effect<Capabilities, SealantError>;
  /** Starts a process; resolves with the accepted handle (processId, pid, ...). */
  readonly exec: (options: SealantExecOptions) => Effect.Effect<ExecAccepted, SealantError>;
  /**
   * Starts a process whose stdout and stderr come back over a channel of their own (sealantd's
   * exec-attach): every byte as the process wrote it, never redacted, never dropped, then how it
   * exited. For internal reads and scripts that must be byte-exact; what it carries is
   * never recorded, so a caller must never log it. Everything else uses {@link SealantSession.exec},
   * whose recorded output is masked. With `stdin`, the caller feeds it with
   * {@link SealantSession.writeStdin} and {@link SealantSession.closeStdin} by the process id, which
   * every daemon takes for an attached process; sealantd records none of it.
   */
  readonly execAttached: (
    options: Omit<SealantExecOptions, "background" | "user">,
  ) => Effect.Effect<SealantAttachedProcess, SealantError>;
  /** Writes bytes to a process's stdin. */
  readonly writeStdin: (processId: string, data: Uint8Array) => Effect.Effect<void, SealantError>;
  /** Half-close a process's stdin so `base64 -d`-style readers see EOF. */
  readonly closeStdin: (processId: string) => Effect.Effect<void, SealantError>;
  /**
   * Delivers a signal to a process sealantd started with `exec`. A session's leader is not one:
   * signal it with {@link SealantSession.signalSession}.
   */
  readonly signalProcess: (
    processId: DaemonProcessId,
    signal: DaemonSignal,
  ) => Effect.Effect<void, SealantError>;
  /** Delivers a signal to a session's leader (sealantd's `SignalSession`). */
  readonly signalSession: (
    sessionId: DaemonSessionId,
    signal: DaemonSignal,
  ) => Effect.Effect<void, SealantError>;
  /**
   * Opens a PTY-backed session. The session is DAEMON-OWNED, not connection-owned: it keeps
   * running when this control connection closes (only stream *attachments* are connection-scoped),
   * which is what lets the control plane drive sessions over short-lived per-request connections.
   */
  readonly openSession: (
    options: SealantOpenSessionOptions,
  ) => Effect.Effect<SealantSessionOpened, SealantError>;
  /** Closes a PTY session (hangs up the terminal; the daemon reaps the process group). */
  readonly closeSession: (sessionId: string) => Effect.Effect<void, SealantError>;
  /** Resizes a session's PTY. */
  readonly resizePty: (
    sessionId: string,
    cols: number,
    rows: number,
  ) => Effect.Effect<void, SealantError>;
  /** Lists the live PTY sessions on this daemon. */
  readonly listSessions: Effect.Effect<readonly SealantSessionSummary[], SealantError>;
  /** Writes keystrokes to a session's PTY input. */
  readonly writeSessionInput: (
    sessionId: string,
    data: Uint8Array,
  ) => Effect.Effect<void, SealantError>;
  /**
   * Where a session's output journal stands: the oldest sequence it still holds and the one its
   * next record takes. Answers for a running session and for an exited one the daemon still keeps.
   */
  readonly sessionOutputWindow: (
    sessionId: string,
  ) => Effect.Effect<SealantSessionOutputWindow, SealantError>;
  /**
   * The session's output journal from `fromSequence`, record by record, each with the journal
   * sequence sealantd stamped on it: replay of what the journal holds, then live output, then one
   * `Exited` once the leader exited and every record before it was sent. A record before
   * `fromSequence` is never sent; one after the journal's end waits until it is written.
   *
   * Records the journal had rotated away before they were sent, whether before the first record
   * (a `fromSequence` older than the journal) or between two, come as one `Skipped` naming them,
   * never as a silent jump. The stream fails with {@link SealantSessionOutputCut} when it stops
   * short of `Exited` (the connection or the attachment went away): following again from the next
   * sequence resumes it. The attachment lives on this connection and ends with the stream.
   */
  readonly followSessionOutput: (
    sessionId: string,
    fromSequence: bigint,
  ) => Stream.Stream<SealantSessionOutput, SealantError | SealantSessionOutputCut>;
  /**
   * Opens a raw TCP (or connected-UDP) forward INSIDE the workspace and returns its byte
   * channel. The target host is a CLOSED workspace-private set — the
   * container's own loopback, or `docker`: the workspace-scoped dind
   * sidecar's network alias, where inner `docker compose` publishes its
   * ports. Never an arbitrary host: that would be an in-container SSRF
   * primitive. Like an attach, the channel is CONNECTION-scoped: dropping
   * this control connection reaps the forward's socket and pumps daemon-side.
   */
  readonly openForward: (
    port: number,
    host?: SealantForwardHost,
    protocol?: SealantForwardProtocol,
  ) => Effect.Effect<{ readonly channelId: string; readonly channel: Channel }, SealantError>;
  /** Closes a forward explicitly — cheaper than waiting for connection teardown. */
  readonly closeForward: (channelId: string) => Effect.Effect<void, SealantError>;
  /**
   * Points a bindable mount's path at a subdirectory of its root (sealantd ADR-0014); an empty
   * subpath unbinds. The daemon validates the target and records the bind for its own restarts.
   */
  readonly bindMount: (mountPath: string, subpath: string) => Effect.Effect<void, SealantError>;
  /**
   * Capture, then ship and register everything staged (sealantd ADR-0015 `capture.flush`, the
   * suspend/terminate hook). `request.kind` says whether the executor is ending (`final`) or not
   * (`suspend`, the default); see `CaptureFlushRequest` for what the pinned wire sends. Only
   * answers on a capture-sourced workspace (`SEALANT_WORKSPACE_SOURCE=capture`).
   */
  readonly captureFlush: (
    request?: CaptureFlushRequest,
  ) => Effect.Effect<CaptureFlushReport, SealantError>;
  /**
   * The daemon's capture status (`capture.status`) without flushing: what a drain polls between
   * flushes to see the queue empty (`pending === 0`) or stop moving. Only answers on a
   * capture-sourced workspace.
   */
  readonly captureStatus: () => Effect.Effect<CaptureFlushReport, SealantError>;
  /**
   * Re-plan the capture (sealantd 0.15 `capture.replan`, the claim hook): the daemon asks the
   * session channel for its plan again with no worktree named, delta-materialises the answered
   * plan over what is on disk, rebases its staging identity onto the answered worktree and epoch,
   * drops foreign queue entries and lifts the fence. Idempotent (`unchanged: true`). Only answers
   * on a capture-sourced workspace.
   */
  readonly captureReplan: () => Effect.Effect<CaptureReplanReport, SealantError>;
  /**
   * Apply a person's dotfiles into their home, as their user (`dotfiles.apply`, sealantd 0.20):
   * answers once every file is applied; the bootstraps (`./install.sh`) then run as one managed
   * process of the user, whose events carry `executionId`. Only a daemon whose capabilities name
   * `dotfiles.user` knows the command.
   */
  readonly dotfilesApply: (
    args: SealantDotfilesApplyArgs,
  ) => Effect.Effect<SealantDotfilesApplied, SealantError>;
  /** Asks the daemon to shut down gracefully. */
  readonly shutdown: (graceMillis?: number) => Effect.Effect<void, SealantError>;
  /**
   * Telemetry as an Effect `Stream`. Adapts the SDK's async-iterator (`client.events()`); the SDK
   * ends the iterator on `client.close()`, which becomes normal stream completion here. Each run
   * reads on from where the connection's last run stopped: an event received from connect on,
   * while nobody reads (an exec that exits before its caller waits), waits for the next run.
   */
  readonly events: Stream.Stream<EventEnvelope, SealantError>;
  /**
   * Has sealantd send this connection, through {@link SealantSession.events}, the spooled events
   * no client received, and answers how many. sealantd counts them delivered once they are sent.
   * Only a daemon whose capabilities name {@link SPOOL_REPLAY_CAPABILITY} knows the command.
   */
  readonly replaySpooledEvents: Effect.Effect<number, SealantError>;
  /**
   * {@link SealantSession.replaySpooledEvents}, except that sealantd keeps the events spooled, and
   * sends them to no other connection, until this one calls
   * {@link SealantSession.ackSpooledEvents}; a connection that closes first hands them back. Only
   * a daemon whose capabilities name {@link SPOOL_ACK_CAPABILITY} knows the command.
   *
   * With `liveAck`, on a daemon that names {@link LIVE_ACK_CAPABILITY}, the live events sealantd
   * sends this connection from then on stay spooled too, until
   * {@link SealantSession.ackLiveEvents} says they are stored; an older daemon ignores it.
   */
  readonly claimSpooledEvents: (options?: {
    readonly liveAck?: boolean;
  }) => Effect.Effect<number, SealantError>;
  /** The events this connection claimed are stored: sealantd may delete them. */
  readonly ackSpooledEvents: Effect.Effect<void, SealantError>;
  /**
   * Every live event this connection read with a sequence up to `throughSequence` is stored:
   * sealantd may delete them. For a connection that claimed with `liveAck`; where the connection
   * lost events since its last ack, the ack says so and sealantd keeps them for the next claim.
   * Only a daemon whose capabilities name {@link LIVE_ACK_CAPABILITY} knows the command.
   */
  readonly ackLiveEvents: (throughSequence: bigint) => Effect.Effect<void, SealantError>;
  /**
   * How many events {@link SealantSession.events} had yielded once every event sealantd sent this
   * connection before the call had been yielded. Answers when the reader next finds no event
   * waiting, so it waits for as long as nobody reads `events` or they never stop coming.
   */
  readonly eventsReadThrough: Effect.Effect<bigint>;
  /**
   * Succeeds once the control connection has gone, from either end: the daemon or the transport
   * closed it, or the scope released it. What tells a connection that reads no events (a muted
   * one's {@link SealantSession.events} ends at once) that it is no longer usable.
   */
  readonly closed: Effect.Effect<void>;
}

/** Options for {@link SealantRuntimeService.connect}. */
export interface SealantConnectOptions {
  /**
   * Nothing reads this connection's {@link SealantSession.events}: sealantd stops sending them
   * (`events.mute.v1`), and the session's `events` ends at once. For a connection that only makes
   * requests and opens channels; one that waits on events (an exec's exit) must not set it.
   */
  readonly muteEvents?: boolean;
}

/**
 * How far sealantd may run ahead of a channel's reader on every output channel a session opens (an
 * attach, a forward, an attached exec): `channel.output-window.v1`. A slow reader then holds back
 * only its own channel, and the bytes waiting for it stay within this, rather than growing to the
 * channel's unread-bytes cap and failing there. 2 MiB keeps a 1 Gbit/s link with a 15 ms round trip
 * busy. A daemon without the capability sends as before.
 */
export const SEALANTD_OUTPUT_WINDOW_BYTES = 2 * 1024 * 1024;

/** The runtime service: opens scoped sessions over whichever `SealantTransport` is provided. */
export interface SealantRuntimeService {
  /**
   * Opens the transport, builds a `SealantClient`, and registers a finalizer (via
   * `Effect.acquireRelease`) that closes the client. Resource-safe: closing the `Scope` releases the
   * client and the transport child in reverse order.
   */
  readonly connect: (
    target: SealantTarget,
    options?: SealantConnectOptions,
  ) => Effect.Effect<SealantSession, SealantError, Scope.Scope>;
  readonly openForwardConnection: (
    target: SealantTarget,
    options: SealantForwardConnectionOptions,
  ) => Effect.Effect<
    SealantForwardConnection,
    SealantError | SealantForwardBindingUnsupported,
    Scope.Scope
  >;
}

export interface SealantForwardConnectionOptions {
  readonly host: SealantForwardHost;
  readonly port: number;
  readonly highWaterMarkBytes: number;
  readonly ownerSessionId?: string;
}

export type SealantForwardClose =
  | { readonly kind: "remote"; readonly end: { readonly error?: string | undefined } }
  | { readonly kind: "local" }
  | { readonly kind: "error"; readonly error: Error };

export interface SealantForwardChannel extends AsyncIterable<Uint8Array> {
  /** False once the connection's outbound buffer is full; the bytes are queued all the same. */
  write(data: Uint8Array): boolean;
  readonly isOutboundClosed: boolean;
  drained(): Promise<void>;
  end(): void;
  destroy(): void;
  readonly closed: Promise<SealantForwardClose>;
}

export type SealantForwardBound =
  | { readonly kind: "port" }
  | { readonly kind: "session"; readonly daemonSessionId: string };

export interface SealantForwardConnection {
  readonly channel: SealantForwardChannel;
  readonly bound: SealantForwardBound;
}

export class SealantRuntime extends Context.Service<SealantRuntime, SealantRuntimeService>()(
  "@sealant/workspaces/sealantd/runtime/SealantRuntime",
) {}
