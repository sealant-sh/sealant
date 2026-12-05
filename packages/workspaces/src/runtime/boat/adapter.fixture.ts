/**
 * A Boat launch and the fakes of the owners one account's adapter runs on: enough for the adapter's
 * own decisions (what it pushes, when it stops, what it answers), with no Boat and no database.
 */
import {
  BoatRunRepo,
  WorkspaceCaptureDrainRepo,
  WorkspaceRuntimeInstanceRepo,
  BoatRunLaunchRepo,
  type WorkspaceCaptureDrainRepoService,
  WorkspaceCaptureObservationRepo,
  type WorkspaceCaptureObservationRepoService,
  WorkspaceCaptureDeletionRepo,
  type WorkspaceCaptureDeletionRepoService,
  WorkspaceCaptureRecoveryRepo,
  type WorkspaceCaptureRecoveryRepoService,
  type WorkspaceRuntimeInstanceRepoService,
  WorkspaceRuntimeLaunchRepo,
  type WorkspaceRuntimeLaunchRepoService,
  WorkspaceRuntimeRemainsRepo,
  type WorkspaceRuntimeRemainsRepoService,
} from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import { runtimeInstanceRow } from "@sealant/db/testing/rows";
import {
  boatExecutionTargetSchema,
  nativePublicationSchema,
  parseWorkspaceBlueprint,
  type NativePublication,
} from "@sealant/validators";
import { type Context, Effect, Layer, Logger, Redacted, Schema } from "effect";

import { BoatReadiness, type BoatReadinessService } from "../../worker/boat-readiness/service.js";
import type { RuntimeLaunch } from "../runtime-adapter.js";
import type { BoatAdapterProvider, BoatAdapterServices } from "./adapter.js";
import { BoatGuestControl, type BoatGuestControlService } from "./execution/control/service.js";
import { BoatRemoval } from "./removal/service.js";
import { BoatVmLaunch, type BoatVmLaunchService } from "./vm/launch/service.js";
import { BoatVmPresence, type BoatVmPresenceService } from "./vm/presence/service.js";

export const HASH = "a".repeat(64);
export const RUN_ID = "11111111-1111-4111-8111-111111111111";
const PUB_ID = "22222222-2222-4222-8222-222222222222";
const OWNER_ID = "33333333-3333-4333-8333-333333333333";
const BUILD_ID = "44444444-4444-4444-8444-444444444444";
export const BOOT_ID = "55555555-5555-4555-8555-555555555555";

const runtimeIdentity = {
  source: `ghcr.io/sealant-sh/sealantd-next:0.21.0-next.241@sha256:${HASH}`,
  platform: "linux/amd64" as const,
  manifest: HASH,
  sealantd: HASH,
  sealantctl: HASH,
};

export const publication = Schema.decodeUnknownSync(nativePublicationSchema)({
  kind: "boat-native",
  publicationId: PUB_ID,
  snapshot: {
    kind: "boat-saved-snapshot",
    owner: OWNER_ID,
    build: BUILD_ID,
    recipeHash: HASH,
    receiptHash: HASH,
    runtime: runtimeIdentity,
    identity: {
      name: "snap-1",
      sourceSandboxId: "bx_23456789",
      createdAt: "2026-11-28T00:00:00.000Z",
    },
  },
  evidence: {
    imageProbe: {
      version: 1,
      tools: {
        sudo: true,
        sudoSetuid: true,
        useradd: true,
        groupadd: true,
        setfacl: true,
        getfacl: true,
        setpriv: true,
      },
      sudoersMend: true,
      sudoersIncludesDir: true,
      noNewPrivileges: false,
      passwdWritable: true,
      mendGroup: "present",
      reservedIdsInUse: [],
      personEnv: true,
      sharedDirs: [],
      sealantd: null,
    },
    receiptHash: HASH,
    receipt: "ok",
    runtime: runtimeIdentity,
    assetsHash: HASH,
    recipeHash: HASH,
    daemonRecovery: "supported",
    executorRecovery: "unverified",
  },
});

export const executionTarget = Schema.decodeUnknownSync(boatExecutionTargetSchema)({
  deploymentId: "dep_1",
  workspaceId: "ws_1",
  runId: RUN_ID,
  runtimeInstanceId: RUN_ID,
  launchAttemptId: RUN_ID,
  sourceId: "snap-1",
  sandboxId: "bx_23456789",
  diskLineage: "lineage-1",
  bootId: BOOT_ID,
  manifestDigest: HASH,
});

const blueprint = parseWorkspaceBlueprint({
  harness: { id: "claude-code" },
  target: {
    os: { family: "ubuntu", mode: "require" },
    runtime: { family: "boat", mode: "require" },
  },
  sources: {
    workspace: {
      kind: "capture",
      endpoint: "https://mend.example.com/session/s1",
      worktreeId: "wt_1",
      harnessHome: "/workspace/harness-home",
    },
  },
  runtime: { resources: "none" },
});

export const sampleLaunch = (): RuntimeLaunch<NativePublication> => ({
  runId: RUN_ID,
  workspaceId: "ws_1",
  principalId: "user_1",
  blueprint,
  publication,
  admissionPins: {
    credentialVersions: [],
    dotfiles: [],
  },
});

/** What a readiness wait answers once the daemon is up. */
export const readyReceipt = {
  runtimeId: "bx_23456789",
  bootId: BOOT_ID,
  isolationReceipt: HASH,
  handshake: "none",
  dns: "none",
  admission: "held",
} as const;

/** The owners a test replaces; every one it leaves out answers as a launch that goes well. */
export interface AdapterFakes {
  readonly prepare?: BoatVmLaunchService["prepare"];
  readonly observe?: BoatVmPresenceService["observe"];
  readonly readiness?: BoatReadinessService["launch"];
  readonly control?: Partial<BoatGuestControlService>;
  readonly runs?: Partial<BoatRunRepo["Service"]>;
  /** Where every line logged at warning level or above goes, as `LEVEL message`. */
  readonly logged?: string[];
}

/** One account's adapter services over fakes. */
export const fakeAdapterServices = (
  fakes: AdapterFakes = {},
): Context.Context<BoatAdapterServices> => {
  const logged = fakes.logged;
  const layer = Layer.mergeAll(
    Layer.mergeAll(
      Layer.succeed(
        WorkspaceRuntimeInstanceRepo,
        fakeService<
          WorkspaceRuntimeInstanceRepoService &
            WorkspaceRuntimeLaunchRepoService &
            WorkspaceRuntimeRemainsRepoService
        >({
          getRuntimeInstanceByRunId: () =>
            Effect.succeed(
              runtimeInstanceRow({
                runId: RUN_ID,
                adapter: "boat",
                publicationId: publication.publicationId,
                stopReason: null,
                imageScope: { kind: "owner", ownerUserId: "user_1" },
              }),
            ),
        }),
      ),
      Layer.succeed(WorkspaceRuntimeLaunchRepo, fakeService<WorkspaceRuntimeLaunchRepoService>({})),
      Layer.succeed(
        WorkspaceRuntimeRemainsRepo,
        fakeService<WorkspaceRuntimeRemainsRepoService>({}),
      ),
    ),
    Layer.succeed(
      BoatVmLaunch,
      fakeService<BoatVmLaunchService>({
        prepare: fakes.prepare ?? (() => Effect.succeed(executionTarget)),
      }),
    ),
    Layer.succeed(
      BoatVmPresence,
      fakeService<BoatVmPresenceService>(
        fakes.observe === undefined ? {} : { observe: fakes.observe },
      ),
    ),
    Layer.succeed(
      BoatReadiness,
      fakeService<BoatReadinessService>({
        launch: fakes.readiness ?? (() => Effect.succeed(readyReceipt)),
      }),
    ),
    Layer.succeed(
      BoatGuestControl,
      fakeService<BoatGuestControlService>({
        control: () =>
          Effect.succeed(
            Redacted.make({
              kind: "websocket",
              url: "wss://boat.example/control",
              token: "tok",
            }),
          ),
        ...fakes.control,
      }),
    ),
    Layer.succeed(BoatRemoval, fakeService<BoatRemoval["Service"]>({})),
    Layer.succeed(
      BoatRunRepo,
      fakeService<BoatRunRepo["Service"]>({ get: () => Effect.succeed(undefined), ...fakes.runs }),
    ),
    Layer.succeed(BoatRunLaunchRepo, fakeService<BoatRunLaunchRepo["Service"]>({})),
    Layer.mergeAll(
      Layer.succeed(WorkspaceCaptureDrainRepo, fakeService<WorkspaceCaptureDrainRepoService>({})),
      Layer.succeed(
        WorkspaceCaptureObservationRepo,
        fakeService<WorkspaceCaptureObservationRepoService>({}),
      ),
      Layer.succeed(
        WorkspaceCaptureDeletionRepo,
        fakeService<WorkspaceCaptureDeletionRepoService>({}),
      ),
      Layer.succeed(
        WorkspaceCaptureRecoveryRepo,
        fakeService<WorkspaceCaptureRecoveryRepoService>({}),
      ),
    ),
    logged === undefined
      ? Layer.empty
      : Logger.layer([
          Logger.make(({ logLevel, message }) => {
            if (logLevel === "Error" || logLevel === "Fatal" || logLevel === "Warn")
              logged.push(
                `${logLevel} ${Array.isArray(message) ? message.join(" ") : String(message)}`,
              );
          }),
        ]),
  );
  // Every fake is a plain value: nothing is released when the build's scope closes.
  return Effect.runSync(Effect.scoped(Layer.build(layer)));
};

/** The adapter's provider over fakes: each of its steps runs on the fake services. */
export const fakeAdapterProvider =
  (context: Context.Context<BoatAdapterServices>): BoatAdapterProvider =>
  (effect) =>
    Effect.provideContext(effect, context);
