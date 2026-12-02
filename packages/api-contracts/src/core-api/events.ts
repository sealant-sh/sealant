/**
 * Control-plane events: the push signal behind `GET /v1/events`, a Server-Sent Events stream of
 * low-rate lifecycle changes, so a caller waiting for a workspace, run or session wakes when it
 * changes instead of polling.
 *
 * An event is a pointer, never the state: it says which record changed, and the caller reads the
 * record through the API. It carries no output, no secrets and nothing a read would not show its
 * owner. `run.status` and `session.status` carry the status the record now holds.
 * `workspace.status` carries none: a workspace's status is resolved from its launch, image build
 * and runtime records together, so the event says only that one of them moved. `run.recording`
 * says a run's record started: what the run does from then on is recorded.
 *
 * `resync` says events may have been missed: re-read whatever you are waiting on.
 *
 *  - `subscribed`: the first frame of every stream, sent once the subscription is live. Read the
 *    state you wait on after it, and no change is lost between the read and the stream.
 *  - `listen-lost`: the control plane lost its database listen; until `listen-resumed`, changes
 *    are not delivered.
 *  - `listen-resumed`: it listens again; changes made while it was not listening were not sent.
 *  - `lagged`: this stream fell so far behind the control plane's events that some were dropped
 *    before it could send them.
 *
 * On the wire each event is one SSE frame: `event:` is the event's `type`, `id:` counts the frames
 * of this stream from 1 (nothing is replayed, so a reconnect starts at `subscribed` again), and
 * `data:` is the event as JSON. A `: ping` comment keeps an idle stream open.
 */
import { Schema } from "effect";

import { PersonId } from "./person-id.js";
import { runStatusSchema } from "./runs.js";
import { sessionStatusSchema } from "./sessions.js";

const NonEmptyString = Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed());

/** Something that decides the workspace's status changed; read the workspace. */
export const workspaceStatusEventSchema = Schema.Struct({
  type: Schema.Literal("workspace.status"),
  workspaceId: NonEmptyString,
  ownerUserId: PersonId,
  /** ISO-8601: when the change was written. */
  updatedAt: Schema.String,
});
export type WorkspaceStatusEvent = typeof workspaceStatusEventSchema.Type;

/** The run's status changed to `status`. */
export const runStatusEventSchema = Schema.Struct({
  type: Schema.Literal("run.status"),
  runId: NonEmptyString,
  workspaceId: NonEmptyString,
  ownerUserId: PersonId,
  status: runStatusSchema,
  /** ISO-8601: when the change was written. */
  updatedAt: Schema.String,
});
export type RunStatusEvent = typeof runStatusEventSchema.Type;

/**
 * The run's record started: a recorder is connected to the run's runtime, and what it does from
 * now on is recorded. Sent once for each runtime a run is recorded from.
 */
export const runRecordingEventSchema = Schema.Struct({
  type: Schema.Literal("run.recording"),
  runId: NonEmptyString,
  workspaceId: NonEmptyString,
  ownerUserId: PersonId,
  /** ISO-8601: when the record started. */
  updatedAt: Schema.String,
});
export type RunRecordingEvent = typeof runRecordingEventSchema.Type;

/** The session's status changed to `status`; `exitCode` once its process exited with one. */
export const sessionStatusEventSchema = Schema.Struct({
  type: Schema.Literal("session.status"),
  sessionId: NonEmptyString,
  runId: NonEmptyString,
  workspaceId: NonEmptyString,
  ownerUserId: PersonId,
  status: sessionStatusSchema,
  exitCode: Schema.optional(Schema.Int),
  /** ISO-8601: when the change was written. */
  updatedAt: Schema.String,
});
export type SessionStatusEvent = typeof sessionStatusEventSchema.Type;

export const resyncReasonSchema = Schema.Literals([
  "subscribed",
  "listen-lost",
  "listen-resumed",
  "lagged",
]);
export type ResyncReason = typeof resyncReasonSchema.Type;

/** Events may have been missed: re-read what you wait on (see the module comment for `reason`). */
export const resyncEventSchema = Schema.Struct({
  type: Schema.Literal("resync"),
  reason: resyncReasonSchema,
});
export type ResyncEvent = typeof resyncEventSchema.Type;

/** A change to one owner's record. */
export const ownedControlPlaneEventSchema = Schema.Union([
  workspaceStatusEventSchema,
  runStatusEventSchema,
  runRecordingEventSchema,
  sessionStatusEventSchema,
]);
export type OwnedControlPlaneEvent = typeof ownedControlPlaneEventSchema.Type;

export const controlPlaneEventSchema = Schema.Union([
  workspaceStatusEventSchema,
  runStatusEventSchema,
  runRecordingEventSchema,
  sessionStatusEventSchema,
  resyncEventSchema,
]);
export type ControlPlaneEvent = typeof controlPlaneEventSchema.Type;
export type ControlPlaneEventType = ControlPlaneEvent["type"];

/**
 * `GET /v1/events`. `ownerUserId` names whose events to send, as on every owner-scoped read; a
 * service key may name any owner. Each filter given narrows the stream to the events that carry
 * that id: `workspaceId` keeps the workspace's own events and those of its runs and sessions,
 * `runId` the run's and its sessions', `sessionId` the session's. `resync` is always sent.
 */
export const controlPlaneEventsQuerySchema = Schema.Struct({
  ownerUserId: PersonId,
  workspaceId: Schema.optional(NonEmptyString),
  runId: Schema.optional(NonEmptyString),
  sessionId: Schema.optional(NonEmptyString),
});
export type ControlPlaneEventsQuery = typeof controlPlaneEventsQuerySchema.Type;

/** Whether the stream `query` opened sends `event`. */
export const controlPlaneEventMatches = (
  query: ControlPlaneEventsQuery,
  event: ControlPlaneEvent,
): boolean => {
  if (event.type === "resync") return true;
  if (event.ownerUserId !== query.ownerUserId) return false;
  if (query.workspaceId !== undefined && event.workspaceId !== query.workspaceId) return false;
  if (
    query.runId !== undefined &&
    (event.type === "workspace.status" || event.runId !== query.runId)
  )
    return false;
  if (
    query.sessionId !== undefined &&
    (event.type !== "session.status" || event.sessionId !== query.sessionId)
  )
    return false;
  return true;
};
