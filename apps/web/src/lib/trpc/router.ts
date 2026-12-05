import {
  connectedAccountIdParamsSchema,
  connectedAccountSummarySchema,
  connectAccountRequestSchema,
  createWorkspaceRequestSchema,
  createSshKeyRequestSchema,
  githubInstallationIdParamsSchema,
  githubInstallationRepositoriesQuerySchema,
  githubInstallationsQuerySchema,
  importGitHubInstallationRequestSchema,
  importGitHubInstallationResponseSchema,
  listGitHubInstallationRepositoriesResponseSchema,
  listGitHubInstallationsResponseSchema,
  listRunsQuerySchema,
  listWorkspaceAttemptsQuerySchema,
  listWorkspaceEventsQuerySchema,
  listConnectedAccountsResponseSchema,
  listProfileCredentialBindingsResponseSchema,
  listProfilesResponseSchema,
  listWorkspacesQuerySchema,
  listSshKeysResponseSchema,
  renameWorkspaceRequestSchema,
  runEventParamsSchema,
  runIdParamsSchema,
  runScrollbackQuerySchema,
  runTimelineQuerySchema,
  renameWorkspaceResponseSchema,
  resolvePackageQuerySchema,
  resolvePackageResponseSchema,
  workspaceIdParamsSchema,
  setProfileCredentialBindingRequestSchema,
  setupStateResponseSchema,
  sshKeyIdParamsSchema,
  sshKeySummarySchema,
  syncGitHubInstallationQuerySchema,
  syncGitHubInstallationResponseSchema,
} from "@sealant/validators";
import { TrimmedNonEmpty } from "@sealant/validators/schema";
import { TRPCError } from "@trpc/server";
import { Schema, Struct } from "effect";

import { CoreApiHttpError, type CoreApiClient } from "@/lib/api/core-api-client";
import {
  getManifest,
  getRegistry,
  getRepositoryTags,
  listRegistries,
  listRepositories,
} from "@/lib/api/registry-service";

import { protectedProcedure, publicProcedure, router } from "./trpc";

/** A shared Effect schema as the Standard Schema tRPC validates a procedure's input or output with. */
const trpcSchema = Schema.toStandardSchemaV1;

const registryIdSchema = Schema.Struct({
  registryId: TrimmedNonEmpty,
});

const registryRepositorySchema = Schema.Struct({
  ...registryIdSchema.fields,
  repository: TrimmedNonEmpty,
});

const registryManifestSchema = Schema.Struct({
  ...registryRepositorySchema.fields,
  reference: TrimmedNonEmpty,
});

const listGitHubInstallationsForSessionSchema = githubInstallationsQuerySchema.mapFields(
  Struct.omit(["userId"]),
);

const listGitHubInstallationRepositoriesForSessionSchema = Schema.Struct({
  ...githubInstallationIdParamsSchema.fields,
  ...Struct.omit(githubInstallationRepositoriesQuerySchema.fields, ["userId"]),
});

const importGitHubInstallationForSessionSchema = importGitHubInstallationRequestSchema.mapFields(
  Struct.omit(["userId"]),
);

const syncGitHubInstallationForSessionSchema = Schema.Struct({
  ...githubInstallationIdParamsSchema.fields,
  ...Struct.omit(syncGitHubInstallationQuerySchema.fields, ["userId"]),
});

const listOwnedWorkspacesInputSchema = listWorkspacesQuerySchema.mapFields(
  Struct.omit(["ownerUserId"]),
);

const workspaceAttemptsInputSchema = Schema.Struct({
  ...workspaceIdParamsSchema.fields,
  limit: listWorkspaceAttemptsQuerySchema.fields.limit,
});

const workspaceEventsInputSchema = Schema.Struct({
  ...workspaceIdParamsSchema.fields,
  limit: listWorkspaceEventsQuerySchema.fields.limit,
});

const createWorkspaceForSessionSchema = createWorkspaceRequestSchema.mapFields(
  Struct.omit(["ownerUserId"]),
);

const renameWorkspaceInputSchema = Schema.Struct({
  ...workspaceIdParamsSchema.fields,
  ...renameWorkspaceRequestSchema.fields,
});

const createSshKeyForSessionSchema = createSshKeyRequestSchema.mapFields(
  Struct.omit(["ownerUserId"]),
);

const runTimelineInputSchema = Schema.Struct({
  ...runIdParamsSchema.fields,
  ...runTimelineQuerySchema.fields,
});

const runScrollbackInputSchema = Schema.Struct({
  ...runIdParamsSchema.fields,
  ...runScrollbackQuerySchema.fields,
});

/**
 * The sealant API is an unauthenticated internal boundary (it trusts its callers), so per-user
 * scoping is enforced HERE: every run read loads the run and matches its owner against the
 * session before serving record data. A foreign or missing run is NOT_FOUND either way, so run
 * ids don't leak existence across users.
 */
const requireOwnedRun = async (coreApi: CoreApiClient, userId: string, runId: string) => {
  let run;
  try {
    run = await coreApi.runs.byId({ runId });
  } catch (error) {
    if (error instanceof CoreApiHttpError && error.status === 404) {
      throw new TRPCError({ code: "NOT_FOUND", message: `Run not found: ${runId}` });
    }
    throw error;
  }
  if (run.ownerUserId !== userId) {
    throw new TRPCError({ code: "NOT_FOUND", message: `Run not found: ${runId}` });
  }
  return run;
};

const setProfileCredentialBindingForSessionSchema =
  setProfileCredentialBindingRequestSchema.mapFields(Struct.omit(["ownerUserId"]));

const profileIdInputSchema = Schema.Struct({
  profileId: TrimmedNonEmpty,
});

export const appRouter = router({
  auth: router({
    session: publicProcedure.query(async ({ ctx }) => {
      return ctx.session;
    }),
    protectedSession: protectedProcedure.query(async ({ ctx }) => {
      return ctx.session;
    }),
  }),
  setup: router({
    // Public: pre-auth route gating decides between /login and the first-run /setup wizard.
    state: publicProcedure.output(trpcSchema(setupStateResponseSchema)).query(async ({ ctx }) => {
      return ctx.coreApi.system.setupState();
    }),
  }),
  registry: router({
    list: protectedProcedure.query(async () => {
      return listRegistries();
    }),
    byId: protectedProcedure.input(trpcSchema(registryIdSchema)).query(async ({ input }) => {
      return getRegistry(input.registryId);
    }),
    repositories: protectedProcedure
      .input(trpcSchema(registryIdSchema))
      .query(async ({ input }) => {
        return listRepositories(input.registryId);
      }),
    tags: protectedProcedure
      .input(trpcSchema(registryRepositorySchema))
      .query(async ({ input }) => {
        return getRepositoryTags(input.registryId, input.repository);
      }),
    manifest: protectedProcedure
      .input(trpcSchema(registryManifestSchema))
      .query(async ({ input }) => {
        return getManifest(input.registryId, input.repository, input.reference);
      }),
  }),
  package: router({
    resolve: protectedProcedure
      .input(trpcSchema(resolvePackageQuerySchema))
      .output(trpcSchema(resolvePackageResponseSchema))
      .query(async ({ ctx, input }) => {
        return ctx.coreApi.packages.resolve(input);
      }),
  }),
  github: router({
    installations: protectedProcedure
      .input(trpcSchema(Schema.UndefinedOr(listGitHubInstallationsForSessionSchema)))
      .output(trpcSchema(listGitHubInstallationsResponseSchema))
      .query(async ({ ctx }) => {
        return ctx.coreApi.github.installations({
          userId: ctx.session.user.id,
        });
      }),
    installationRepositories: protectedProcedure
      .input(trpcSchema(listGitHubInstallationRepositoriesForSessionSchema))
      .output(trpcSchema(listGitHubInstallationRepositoriesResponseSchema))
      .query(async ({ ctx, input }) => {
        return ctx.coreApi.github.installationRepositories({
          installationId: input.installationId,
          userId: ctx.session.user.id,
          ...(input.search === undefined ? {} : { search: input.search }),
        });
      }),
    importInstallation: protectedProcedure
      .input(trpcSchema(importGitHubInstallationForSessionSchema))
      .output(trpcSchema(importGitHubInstallationResponseSchema))
      .mutation(async ({ ctx, input }) => {
        return ctx.coreApi.github.importInstallation({
          externalInstallationId: input.externalInstallationId,
          userId: ctx.session.user.id,
        });
      }),
    syncInstallation: protectedProcedure
      .input(trpcSchema(syncGitHubInstallationForSessionSchema))
      .output(trpcSchema(syncGitHubInstallationResponseSchema))
      .mutation(async ({ ctx, input }) => {
        return ctx.coreApi.github.syncInstallation({
          installationId: input.installationId,
          userId: ctx.session.user.id,
        });
      }),
  }),
  workspace: router({
    create: protectedProcedure
      .input(trpcSchema(createWorkspaceForSessionSchema))
      .mutation(async ({ ctx, input }) => {
        return ctx.coreApi.workspaces.create({
          ...input,
          ownerUserId: ctx.session.user.id,
        });
      }),
    list: protectedProcedure
      .input(trpcSchema(Schema.UndefinedOr(listOwnedWorkspacesInputSchema)))
      .query(async ({ ctx, input }) => {
        /**
         * Keep a stable default limit when optional input is omitted.
         */
        return ctx.coreApi.workspaces.list({
          limit: input?.limit ?? 25,
          ...(input?.status === undefined ? {} : { status: input.status }),
          ownerUserId: ctx.session.user.id,
        });
      }),
    byId: protectedProcedure
      .input(trpcSchema(workspaceIdParamsSchema))
      .query(async ({ ctx, input }) => {
        return ctx.coreApi.workspaces.byId(input);
      }),
    attempts: protectedProcedure
      .input(trpcSchema(workspaceAttemptsInputSchema))
      .query(async ({ ctx, input }) => {
        return ctx.coreApi.workspaces.attempts(input);
      }),
    events: protectedProcedure
      .input(trpcSchema(workspaceEventsInputSchema))
      .query(async ({ ctx, input }) => {
        return ctx.coreApi.workspaces.events(input);
      }),
    rename: protectedProcedure
      .input(trpcSchema(renameWorkspaceInputSchema))
      .output(trpcSchema(renameWorkspaceResponseSchema))
      .mutation(async ({ ctx, input }) => {
        return ctx.coreApi.workspaces.rename(input);
      }),
    // Owner scoping rides in the payload: the sealant API 404s on a mismatch (uniform not-found).
    stop: protectedProcedure
      .input(trpcSchema(workspaceIdParamsSchema))
      .mutation(async ({ ctx, input }) => {
        return ctx.coreApi.workspaces.stop({
          workspaceId: input.workspaceId,
          ownerUserId: ctx.session.user.id,
        });
      }),
    restart: protectedProcedure
      .input(trpcSchema(workspaceIdParamsSchema))
      .mutation(async ({ ctx, input }) => {
        return ctx.coreApi.workspaces.restart({
          workspaceId: input.workspaceId,
          ownerUserId: ctx.session.user.id,
        });
      }),
  }),
  run: router({
    list: protectedProcedure
      .input(trpcSchema(Schema.UndefinedOr(listRunsQuerySchema)))
      .query(async ({ ctx, input }) => {
        return ctx.coreApi.runs.list({
          ownerUserId: ctx.session.user.id,
          ...(input?.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
          ...(input?.status === undefined ? {} : { status: input.status }),
          limit: input?.limit ?? 25,
        });
      }),
    byId: protectedProcedure.input(trpcSchema(runIdParamsSchema)).query(async ({ ctx, input }) => {
      return requireOwnedRun(ctx.coreApi, ctx.session.user.id, input.runId);
    }),
    timeline: protectedProcedure
      .input(trpcSchema(runTimelineInputSchema))
      .query(async ({ ctx, input }) => {
        await requireOwnedRun(ctx.coreApi, ctx.session.user.id, input.runId);
        return ctx.coreApi.runs.timeline(input);
      }),
    event: protectedProcedure
      .input(trpcSchema(runEventParamsSchema))
      .query(async ({ ctx, input }) => {
        await requireOwnedRun(ctx.coreApi, ctx.session.user.id, input.runId);
        return ctx.coreApi.runs.event(input);
      }),
    scrollback: protectedProcedure
      .input(trpcSchema(runScrollbackInputSchema))
      .query(async ({ ctx, input }) => {
        await requireOwnedRun(ctx.coreApi, ctx.session.user.id, input.runId);
        return ctx.coreApi.runs.scrollback(input);
      }),
    loss: protectedProcedure.input(trpcSchema(runIdParamsSchema)).query(async ({ ctx, input }) => {
      await requireOwnedRun(ctx.coreApi, ctx.session.user.id, input.runId);
      return ctx.coreApi.runs.loss(input);
    }),
    changes: protectedProcedure
      .input(trpcSchema(runIdParamsSchema))
      .query(async ({ ctx, input }) => {
        await requireOwnedRun(ctx.coreApi, ctx.session.user.id, input.runId);
        return ctx.coreApi.runs.changes(input);
      }),
  }),
  sshKey: router({
    list: protectedProcedure
      .output(trpcSchema(listSshKeysResponseSchema))
      .query(async ({ ctx }) => {
        return ctx.coreApi.sshKeys.list({ ownerUserId: ctx.session.user.id });
      }),
    add: protectedProcedure
      .input(trpcSchema(createSshKeyForSessionSchema))
      .output(trpcSchema(sshKeySummarySchema))
      .mutation(async ({ ctx, input }) => {
        return ctx.coreApi.sshKeys.create({
          ...input,
          ownerUserId: ctx.session.user.id,
        });
      }),
    remove: protectedProcedure
      .input(trpcSchema(sshKeyIdParamsSchema))
      .output(trpcSchema(sshKeySummarySchema))
      .mutation(async ({ ctx, input }) => {
        return ctx.coreApi.sshKeys.archive({
          sshKeyId: input.sshKeyId,
          ownerUserId: ctx.session.user.id,
        });
      }),
  }),
  connectedAccounts: router({
    list: protectedProcedure
      .output(trpcSchema(listConnectedAccountsResponseSchema))
      .query(async ({ ctx }) => {
        return ctx.coreApi.connectedAccounts.list({ ownerUserId: ctx.session.user.id });
      }),
    connect: protectedProcedure
      .input(trpcSchema(connectAccountRequestSchema))
      .output(trpcSchema(connectedAccountSummarySchema))
      .mutation(async ({ ctx, input }) => {
        return ctx.coreApi.connectedAccounts.create({
          ...input,
          ownerUserId: ctx.session.user.id,
        });
      }),
    disconnect: protectedProcedure
      .input(trpcSchema(connectedAccountIdParamsSchema))
      .output(trpcSchema(connectedAccountSummarySchema))
      .mutation(async ({ ctx, input }) => {
        return ctx.coreApi.connectedAccounts.archive({
          connectedAccountId: input.connectedAccountId,
          ownerUserId: ctx.session.user.id,
        });
      }),
    profilesList: protectedProcedure
      .output(trpcSchema(listProfilesResponseSchema))
      .query(async ({ ctx }) => {
        return ctx.coreApi.profiles.list({ ownerUserId: ctx.session.user.id });
      }),
    profileBindings: protectedProcedure
      .input(trpcSchema(profileIdInputSchema))
      .output(trpcSchema(listProfileCredentialBindingsResponseSchema))
      .query(async ({ ctx, input }) => {
        return ctx.coreApi.profiles.listCredentialBindings({
          profileId: input.profileId,
          ownerUserId: ctx.session.user.id,
        });
      }),
    setProfileBinding: protectedProcedure
      .input(trpcSchema(setProfileCredentialBindingForSessionSchema))
      .output(trpcSchema(listProfileCredentialBindingsResponseSchema))
      .mutation(async ({ ctx, input }) => {
        return ctx.coreApi.profiles.setCredentialBinding({
          profileId: input.profileId,
          provider: input.provider,
          connectedAccountId: input.connectedAccountId,
          ownerUserId: ctx.session.user.id,
        });
      }),
  }),
});

export type AppRouter = typeof appRouter;
