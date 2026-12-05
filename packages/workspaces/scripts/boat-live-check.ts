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

import { NonEmpty, Uuid } from "@sealant/validators/schema";
import { ManagedRuntime, Schema } from "effect";

import {
  boatProofConfigSchema,
  BoatProofError,
  cleanupBoatLiveCheck,
  MendProofClient,
  runBoatLiveCheck,
} from "../src/operator/boat-live-check.js";
import { boatProofServices, makeBoatProofCore } from "../src/operator/boat-proof-core.js";
import { BoatProofProvider } from "../src/operator/boat-proof-provider.js";
import { HttpBoatApi } from "../src/runtime/boat/api.js";
import { loadBoatCredential } from "../src/runtime/boat/credential.js";

const main = async () => {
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
  const mend = new MendProofClient(config.origin, token);
  const provider = new BoatProofProvider(credential.value);
  // This process's one runtime: every read and withdrawal of the proof runs on it.
  const runtime = ManagedRuntime.make(
    boatProofServices({
      config,
      databaseUrl,
      builderOwner,
      journalDirectory: join(stateDirectory, "native-builds"),
      api: api.value,
    }),
  );
  const core = makeBoatProofCore({ config, builderOwner, api: api.value });
  try {
    // The proof harness is Promise code: each of the core's reads runs on this process's runtime.
    const services = {
      publication: (session: Parameters<typeof core.publication>[0]) =>
        runtime.runPromise(core.publication(session)),
      failure: (session: Parameters<typeof core.failure>[0]) =>
        runtime.runPromise(core.failure(session)),
      runtime: (session: Parameters<typeof core.runtime>[0]) =>
        runtime.runPromise(core.runtime(session)),
      withdraw: (id: string) => runtime.runPromise(core.withdraw(id)),
      record,
      inventory: async () => runtime.runPromise(core.accountInventory(await provider.inventory())),
      privacy: async (id: string) =>
        provider.privacy(await runtime.runPromise(core.snapshotName(id))),
    };
    if (mode === "run") {
      await runBoatLiveCheck(config, mend, services);
    } else {
      await cleanupBoatLiveCheck(config, mend, services, previous);
    }
    record({ event: "completed", mode });
    process.stdout.write(`Boat proof ${mode} completed. Ledger: ${path}\n`);
  } finally {
    await runtime.dispose();
    closeSync(descriptor);
  }
};
try {
  await main();
} catch (error) {
  process.stderr.write(
    `${error instanceof BoatProofError ? error.message : "Boat live proof failed; inspect the owned ledger and use cleanup. No credentials were logged."}\n`,
  );
  process.exitCode = 1;
}
