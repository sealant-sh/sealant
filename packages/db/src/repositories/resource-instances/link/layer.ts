import { storedWorkspaceResources } from "@sealant/validators";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../../client/service.js";
import {
  resourceDomains,
  resourceWorkspaceLinks,
  workspaceAttemptSnapshots,
  workspaceRunLinks,
  workspaceRuntimeInstances,
  workspaces,
} from "../../../schema.js";
import { withError, linkColumns, toLink, makeQueries } from "../shared.js";
import { ResourceLinkRepo } from "./service.js";

export const make: Effect.Effect<ResourceLinkRepo["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;
    const { domainState } = makeQueries(db);
    return ResourceLinkRepo.of({
      link: ({ workspaceId, resourceDomainId, worktreeKey, aliases }) =>
        withError(
          "link",
          Effect.gen(function* () {
            const state = yield* domainState(resourceDomainId);
            if (state === undefined) return { kind: "no-such-domain" } as const;
            if (state !== "active") return { kind: "domain-not-active", state } as const;
            const [domain] = yield* db
              .select({ ownerKind: resourceDomains.ownerKind })
              .from(resourceDomains)
              .where(eq(resourceDomains.id, resourceDomainId));
            if (domain?.ownerKind !== "project") return { kind: "caller-only" } as const;
            const [workspace] = yield* db
              .select({ id: workspaces.id, latestRunId: workspaces.latestRunId })
              .from(workspaces)
              .where(eq(workspaces.id, workspaceId))
              .limit(1);
            if (workspace === undefined) return { kind: "no-such-workspace" } as const;
            // Boat gives a run its resource gateway at launch or never, so a workspace created
            // without resources cannot gain them while it lives. The runtimes that attach
            // resources to a running executor (Docker, Kubernetes) do not enforce the option.
            if (workspace.latestRunId !== null) {
              const [launch] = yield* db
                .select({
                  spec: workspaceAttemptSnapshots.blueprintPayload,
                  adapter: workspaceRuntimeInstances.adapter,
                })
                .from(workspaceAttemptSnapshots)
                .leftJoin(
                  workspaceRuntimeInstances,
                  eq(workspaceRuntimeInstances.runId, workspaceAttemptSnapshots.runId),
                )
                .where(eq(workspaceAttemptSnapshots.runId, workspace.latestRunId))
                .limit(1);
              const spec = storedWorkspaceResources(launch?.spec);
              const runtime = launch?.adapter ?? spec?.family;
              if (
                spec?.resources === "none" &&
                // Boat and paired-node give a run its WireGuard resource tunnel at launch or never.
                (runtime === "boat" || runtime === "paired-node")
              )
                return { kind: "workspace-without-resources" } as const;
            }
            const [row] = yield* db
              .insert(resourceWorkspaceLinks)
              .values({ workspaceId, resourceDomainId, worktreeKey, aliases })
              .onConflictDoUpdate({
                target: resourceWorkspaceLinks.workspaceId,
                set: { worktreeKey, aliases, updatedAt: new Date() },
                setWhere: eq(resourceWorkspaceLinks.resourceDomainId, resourceDomainId),
              })
              .returning(linkColumns);
            if (row !== undefined) return { kind: "linked", link: yield* toLink(row) } as const;
            const [other] = yield* db
              .select(linkColumns)
              .from(resourceWorkspaceLinks)
              .where(eq(resourceWorkspaceLinks.workspaceId, workspaceId));
            if (other === undefined) {
              return yield* Effect.fail(new Error("The workspace's link was not found."));
            }
            return { kind: "other-domain", resourceDomainId: other.resourceDomainId } as const;
          }),
        ),
      unlink: (workspaceId) =>
        withError(
          "unlink",
          Effect.asVoid(
            db
              .delete(resourceWorkspaceLinks)
              .where(eq(resourceWorkspaceLinks.workspaceId, workspaceId)),
          ),
        ),
      links: (resourceDomainId) =>
        withError(
          "links",
          Effect.flatMap(
            db
              .select(linkColumns)
              .from(resourceWorkspaceLinks)
              .where(eq(resourceWorkspaceLinks.resourceDomainId, resourceDomainId))
              .orderBy(asc(resourceWorkspaceLinks.workspaceId)),
            (rows) => Effect.forEach(rows, toLink),
          ),
        ),
      linkOfRun: (runId) =>
        withError(
          "links",
          Effect.flatMap(
            db
              .select(linkColumns)
              .from(workspaceRunLinks)
              .innerJoin(
                resourceWorkspaceLinks,
                eq(resourceWorkspaceLinks.workspaceId, workspaceRunLinks.workspaceId),
              )
              .where(eq(workspaceRunLinks.runId, runId))
              .limit(1),
            ([row]) => (row === undefined ? Effect.succeed(undefined) : toLink(row)),
          ),
        ),
      linkedExecutors: (resourceDomainId) =>
        withError(
          "linkedExecutors",
          Effect.flatMap(
            db
              .select({ ...linkColumns, executor: workspaceRuntimeInstances.reference })
              .from(resourceWorkspaceLinks)
              .innerJoin(
                workspaceRunLinks,
                eq(workspaceRunLinks.workspaceId, resourceWorkspaceLinks.workspaceId),
              )
              .innerJoin(
                workspaceRuntimeInstances,
                eq(workspaceRuntimeInstances.runId, workspaceRunLinks.runId),
              )
              .where(
                and(
                  resourceDomainId === undefined
                    ? undefined
                    : eq(resourceWorkspaceLinks.resourceDomainId, resourceDomainId),
                  eq(workspaceRuntimeInstances.adapter, "docker"),
                  inArray(workspaceRuntimeInstances.status, ["pending", "running", "ready"]),
                  isNull(workspaceRuntimeInstances.finishedAt),
                ),
              )
              .orderBy(asc(workspaceRuntimeInstances.reference)),
            (rows) =>
              Effect.forEach(
                rows.flatMap(({ executor, ...link }) =>
                  executor === null ? [] : [{ link, executor }],
                ),
                ({ link, executor }) =>
                  Effect.map(toLink(link), (decoded) => ({ ...decoded, executor })),
              ),
          ),
        ),
      liveBoatRuns: (workspaceId) =>
        withError(
          "liveBoatRuns",
          Effect.map(
            db
              .select({ runId: workspaceRuntimeInstances.runId })
              .from(workspaceRunLinks)
              .innerJoin(
                workspaceRuntimeInstances,
                eq(workspaceRuntimeInstances.runId, workspaceRunLinks.runId),
              )
              .where(
                and(
                  eq(workspaceRunLinks.workspaceId, workspaceId),
                  eq(workspaceRuntimeInstances.adapter, "boat"),
                  inArray(workspaceRuntimeInstances.status, ["pending", "running", "ready"]),
                  isNull(workspaceRuntimeInstances.stopReason),
                  isNull(workspaceRuntimeInstances.finishedAt),
                ),
              )
              .orderBy(asc(workspaceRuntimeInstances.runId)),
            (rows) => rows.map((row) => row.runId),
          ),
        ),
    });
  },
);

export const layer: Layer.Layer<ResourceLinkRepo, never, SealantDB> = Layer.effect(
  ResourceLinkRepo,
  make,
);
