import {
  constants,
  openSync,
  closeSync,
  fsyncSync,
  writeSync,
  readFileSync,
  mkdirSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

import { NodeRuntime } from "@effect/platform-node";
import { captureServices } from "@sealant/observability";
import { NonEmpty, Uuid } from "@sealant/validators/schema";
import { Cause, Effect, Schema } from "effect";

import {
  boatProofConfigSchema,
  BoatProofError,
  cleanupBoatLiveCheck,
  MendProofClient,
  runBoatLiveCheck,
} from "../src/operator/boat-live-check.js";
import {
  boatProofServices,
  makeBoatProofCore,
  type BoatProofServices,
} from "../src/operator/boat-proof-core.js";
import { BoatProofProvider } from "../src/operator/boat-proof-provider.js";
import { HttpBoatApi } from "../src/runtime/boat/api.js";
import { loadBoatCredential } from "../src/runtime/boat/credential.js";

/** Reads the proof's settings and opens its ledger. Throws a `BoatProofError` or a decode error. */
const prepare = () => {
  const mode = process.argv[2];
  const directory = process.argv[3];
  if ((mode !== "run" && mode !== "cleanup") || directory === undefined)
    throw new BoatProofError({ phase: "usage: run|cleanup <ledger-directory>" });
  const config = Schema.decodeUnknownSync(boatProofConfigSchema)({
    origin: process.env.MEND_URL,
    projectId: process.env.BOAT_PROOF_PROJECT_ID,
    ownerId: process.env.BOAT_PROOF_OWNER_ID,
    deploymentId: process.env.SEALANT_BOAT_DEPLOYMENT_ID,
    resourceHost: process.env.BOAT_PROOF_RESOURCE_HOST,
    resourcePort: Number(process.env.BOAT_PROOF_RESOURCE_PORT),
    ...(process.env.BOAT_PROOF_BUILD_BUDGET_MS === undefined
      ? {}
      : { buildBudgetMs: Number(process.env.BOAT_PROOF_BUILD_BUDGET_MS) }),
    ...(process.env.BOAT_PROOF_IDLE_BUDGET_MS === undefined
      ? {}
      : { idleBudgetMs: Number(process.env.BOAT_PROOF_IDLE_BUDGET_MS) }),
  });
  const token = Schema.decodeUnknownSync(NonEmpty)(process.env.MEND_TOKEN);
  const databaseUrl = Schema.decodeUnknownSync(NonEmpty)(process.env.DATABASE_URL);
  const builderOwner = Schema.decodeUnknownSync(Uuid)(process.env.SEALANT_BOAT_BUILDER_OWNER);
  const stateDirectory = Schema.decodeUnknownSync(Schema.String.check(Schema.isStartingWith("/")))(
    process.env.SEALANT_BOAT_STATE_DIRECTORY,
  );
  const credential = loadBoatCredential({ file: process.env.SEALANT_BOAT_API_KEY_FILE });
  if (!credential.ok) throw new BoatProofError({ phase: "credential-file" });
  const api = HttpBoatApi.create({ credential: credential.value });
  if (!api.ok) throw new BoatProofError({ phase: "provider-config" });
  const root = resolve(directory);
  if (mode === "run") {
    mkdirSync(root, { mode: 0o700 });
    const directoryParent = openSync(dirname(root), constants.O_RDONLY | constants.O_DIRECTORY);
    fsyncSync(directoryParent);
    closeSync(directoryParent);
  }
  const path = join(root, "operations.jsonl");
  const previous =
    mode === "run"
      ? []
      : readFileSync(path, "utf8")
          .trim()
          .split("\n")
          .map((line) =>
            Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(
              JSON.parse(line),
            ),
          );
  const descriptor = openSync(
    path,
    constants.O_WRONLY |
      constants.O_APPEND |
      constants.O_NOFOLLOW |
      (mode === "run" ? constants.O_CREAT | constants.O_EXCL : 0),
    0o600,
  );
  const record = (event: Readonly<Record<string, unknown>>) => {
    writeSync(descriptor, JSON.stringify({ ...event, at: new Date().toISOString() }) + "\n");
    fsyncSync(descriptor);
  };
  const parent = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
  fsyncSync(descriptor);
  fsyncSync(parent);
  closeSync(parent);
  return {
    mode,
    config,
    token,
    databaseUrl,
    builderOwner,
    stateDirectory,
    credential: credential.value,
    api: api.value,
    path,
    previous,
    descriptor,
    record,
  };
};

type Proof = ReturnType<typeof prepare>;

/** The proof harness itself, on the services `boatProofServices` provides. */
const check = (proof: Proof) =>
  Effect.gen(function* () {
    const { mode, config, builderOwner, api, previous, record } = proof;
    // The proof harness is Promise code: each of the core's reads runs on this process's
    // services, without the main fiber's scope (`captureServices`).
    const run = Effect.runPromiseWith(yield* captureServices<BoatProofServices>());
    const core = makeBoatProofCore({ config, builderOwner, api });
    const mend = new MendProofClient(config.origin, proof.token);
    const provider = new BoatProofProvider(proof.credential);
    const io = {
      publication: (session: Parameters<typeof core.publication>[0]) =>
        run(core.publication(session)),
      failure: (session: Parameters<typeof core.failure>[0]) => run(core.failure(session)),
      runtime: (session: Parameters<typeof core.runtime>[0]) => run(core.runtime(session)),
      withdraw: (id: string) => run(core.withdraw(id)),
      record,
      inventory: async () => run(core.accountInventory(await provider.inventory())),
      privacy: async (id: string) => provider.privacy(await run(core.snapshotName(id))),
    };
    yield* Effect.tryPromise({
      try: () =>
        mode === "run"
          ? runBoatLiveCheck(config, mend, io)
          : cleanupBoatLiveCheck(config, mend, io, previous),
      catch: (error) => error,
    });
  });

const main = Effect.gen(function* () {
  // The ledger closes however the proof ends, a Ctrl-C included.
  const proof = yield* Effect.acquireRelease(
    Effect.try({ try: prepare, catch: (error) => error }),
    ({ descriptor }) => Effect.sync(() => closeSync(descriptor)),
  );
  // This process's one graph: every read and withdrawal of the proof runs on it.
  yield* check(proof).pipe(
    Effect.provide(
      boatProofServices({
        config: proof.config,
        databaseUrl: proof.databaseUrl,
        builderOwner: proof.builderOwner,
        journalDirectory: join(proof.stateDirectory, "native-builds"),
        api: proof.api,
      }),
    ),
  );
  proof.record({ event: "completed", mode: proof.mode });
  process.stdout.write(`Boat proof ${proof.mode} completed. Ledger: ${proof.path}\n`);
}).pipe(Effect.scoped);

/** Names a refusal's phase, and nothing else of a failure, so no credential reaches the output. */
const report = (cause: Cause.Cause<unknown>) =>
  Cause.hasInterruptsOnly(cause)
    ? Effect.void
    : Effect.sync(() => {
        const error = Cause.squash(cause);
        process.stderr.write(
          `${error instanceof BoatProofError ? error.message : "Boat live proof failed; inspect the owned ledger and use cleanup. No credentials were logged."}\n`,
        );
      });

// SIGINT and SIGTERM interrupt the proof and run its finalizers: the database pool and the ledger
// close before the process exits (130). A failure exits 1.
NodeRuntime.runMain(main.pipe(Effect.tapCause(report)), { disableErrorReporting: true });
