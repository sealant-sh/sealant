/**
 * The repositories of a capture session, as its channel answers them on `plan.get` (sealantd
 * ADR-0016 "Repository roots"). The session channel is the caller's own service (a capture source's
 * `endpoint`), so sealant never answers a plan: this is the contract the channel writes to and
 * sealantd reads, in the wire's own names.
 *
 * - **Answer `repositories` only to a daemon that reads them** ({@link planReadsRepositories}). One
 *   that does not ignores the field and captures the main root alone.
 * - **Each repository is a worktree of its own.** Its uploads, registers and heartbeats carry its own
 *   `worktree_id` and `epoch`, on the session's one token.
 * - **A path is one of two places**: `<working directory>/<name>` for a repository of a
 *   multi-repository project, or `<workspace root>/repos/<name>` for one added to the session. A boot
 *   refuses a plan that names another, or names a path or a worktree id twice (the main worktree's
 *   included).
 * - **With a repository under the working directory, the main root is no Git repository.** The
 *   captures it registers have a git section that names nothing (`packs: []`, `refs: {}`,
 *   `head: ""`). Hand such a head only to a daemon that reads repositories. An executor that booted
 *   without them holds a Git repository there and cannot be re-planned into one, so plan them from a
 *   standby's first boot.
 */
import { Schema } from "effect";

/** What a daemon that captures repositories lists in `plan.get`'s `manifest_features`. */
export const CAPTURE_REPOSITORIES_FEATURE = "repositories";

/** Whether the daemon asking for this plan captures repositories: answer them only when it does. */
export const planReadsRepositories = (request: {
  readonly manifest_features?: ReadonlyArray<string> | null | undefined;
}): boolean => request.manifest_features?.includes(CAPTURE_REPOSITORIES_FEATURE) ?? false;

/** A repository's name: one directory name, as the daemon accepts it. */
export const PLAN_REPOSITORY_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

const Text = Schema.String.check(Schema.isNonEmpty());
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** A Git remote the repository should have. One built from a head has none otherwise. */
export const planRemoteSchema = Schema.Struct({ name: Text, url: Text });
export type PlanRemote = typeof planRemoteSchema.Type;

/** A chain's newest capture: what the daemon restores. */
export const planHeadSchema = Schema.Struct({
  n: Count,
  capture_id: Text,
  manifest_key: Text,
  /** The capture's manifest, as it was registered. */
  manifest: Schema.Unknown,
});
export type PlanHead = typeof planHeadSchema.Type;

/** One entry of the plan's `repositories`. */
export const planRepositorySchema = Schema.Struct({
  /** The directory name: the last component of `path`. */
  name: Schema.String.check(Schema.isPattern(PLAN_REPOSITORY_NAME_PATTERN)),
  /** The root, absolute: `<working directory>/<name>` or `<workspace root>/repos/<name>`. */
  path: Schema.String.check(Schema.isStartingWith("/")),
  worktree_id: Text,
  /** The lease epoch this executor holds on the repository's worktree. */
  epoch: Count,
  /** What to restore; `null` while nothing is registered yet. */
  head: Schema.NullOr(planHeadSchema),
  /** Object key → presigned GET URL, for what the head needs. */
  get_urls: Schema.Record(Schema.String, Schema.String),
  /**
   * What to do with a repository already at `path` that the daemon does not capture yet.
   * `materialise` brings it to `head`; `adopt` keeps it as it is and registers it as the chain's
   * next capture. An empty path gets the head either way.
   */
  existing: Schema.Literals(["materialise", "adopt"]),
  remotes: Schema.optional(Schema.Array(planRemoteSchema)),
}).check(
  Schema.makeFilter((repository) =>
    repository.path.endsWith(`/${repository.name}`)
      ? undefined
      : `path must end in the repository's name (/${repository.name})`,
  ),
);
export type PlanRepository = typeof planRepositorySchema.Type;

/**
 * What ADR-0016 adds to a `plan.get` answer. Absent when the session has no repositories, or the
 * daemon does not read them: the plan then reads as it did before.
 */
export const planRepositoriesSchema = Schema.Struct({
  repositories: Schema.optional(Schema.Array(planRepositorySchema)),
});
export type PlanRepositories = typeof planRepositoriesSchema.Type;
