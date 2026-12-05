/**
 * The worker's Boat assembly for a test: the worker's own Boat layer (`layerNoDeps`), built over a
 * test database and cipher in a scope of its own, with `close` for the test's shutdown.
 */
import { CredentialCipher, type CredentialCipherService } from "@sealant/credentials";
import { type DB, SealantDB } from "@sealant/db";
import { Context, Effect, Exit, Layer, Option, Scope } from "effect";

import { WorkerCredentialCipher } from "../settings.js";
import {
  type BoatAssembly,
  type BoatAssemblyInput,
  BoatAssemblyInputs,
  BoatWorker,
  layerNoDeps,
} from "./boat-assembly.js";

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
  input: BoatAssemblyInput,
): Promise<AssembledBoat> => {
  const scope = await Effect.runPromise(Scope.make("sequential"));
  const close = () => Effect.runPromise(Scope.close(scope, Exit.void));
  const services = Layer.succeedContext(
    Context.make(SealantDB, db).pipe(
      Context.add(CredentialCipher, cipher),
      Context.add(WorkerCredentialCipher, Option.some(cipher)),
    ),
  );
  try {
    const built = await Effect.runPromise(
      Layer.buildWithScope(
        layerNoDeps.pipe(Layer.provide([services, Layer.succeed(BoatAssemblyInputs, input)])),
        scope,
      ),
    );
    return {
      boat: Option.getOrUndefined(Context.get(built, BoatWorker)),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
};
