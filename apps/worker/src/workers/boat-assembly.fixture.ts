/**
 * The worker's Boat assembly for a test: built over a test database and cipher in a scope of its
 * own, as the worker's `BoatWorker` layer builds it, with `close` for the test's shutdown.
 */
import { CredentialCipher, type CredentialCipherService } from "@sealant/credentials";
import { type DB, SealantDB } from "@sealant/db";
import { Context, Effect, Exit, Option, Scope } from "effect";

import { WorkerCredentialCipher } from "../settings.js";
import { type BoatAssembly, makeBoatAssembly } from "./boat-assembly.js";

export interface AssembledBoat {
  /** What the worker runs for Boat, or `undefined` where Boat is off for its settings. */
  readonly boat: BoatAssembly | undefined;
  /** Releases everything the assembly built: the worker's shutdown of Boat. */
  readonly close: () => Promise<void>;
}

/** Assembles Boat on `db` with `cipher` as the worker's credential cipher. */
export const assembleBoatFor = async (
  db: DB,
  cipher: CredentialCipherService,
  input: Parameters<typeof makeBoatAssembly>[0],
): Promise<AssembledBoat> => {
  const scope = await Effect.runPromise(Scope.make("sequential"));
  const close = () => Effect.runPromise(Scope.close(scope, Exit.void));
  const services = Context.make(SealantDB, db).pipe(
    Context.add(CredentialCipher, cipher),
    Context.add(WorkerCredentialCipher, Option.some(cipher)),
  );
  try {
    const boat = await Effect.runPromise(
      makeBoatAssembly(input).pipe(Scope.provide(scope), Effect.provideContext(services)),
    );
    return { boat, close };
  } catch (error) {
    await close();
    throw error;
  }
};
