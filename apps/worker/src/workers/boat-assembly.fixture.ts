/**
 * The worker's Boat assembly for a test: the worker's own Boat layer (`layerNoDeps`), built over a
 * test database and cipher in a scope of its own, with `close` for the test's shutdown.
 */
import { CredentialCipher, type CredentialCipherService } from "@sealant/credentials";
import { type DB, SealantDB } from "@sealant/db";
import { SealantRuntimeLayer } from "@sealant/workspaces";
import { Context, Effect, Exit, Layer, Option, Scope } from "effect";

import { WorkerCredentialCipher } from "../settings/service.js";
import { layerNoDeps } from "./boat-assembly.js";
import { BoatImageReaper, type BoatImageReaperService } from "./boat/image-reaper/service.js";
import { BoatAssemblyInputs } from "./boat/inputs.js";
import { BoatKeyChecks, type BoatKeyChecksService } from "./boat/key-checks/service.js";
import { BoatLaunching, type BoatLaunchingService } from "./boat/launching/service.js";
import { BoatAccountRemovals, type BoatAccountRemovalsService } from "./boat/removals/service.js";
import { BoatRunSweeps, type BoatRunSweepsService } from "./boat/run-sweeps/service.js";
import type { BoatAssemblyInput } from "./boat/shared.js";
import { BoatWalletResolver, type BoatWalletResolverService } from "./boat/wallets/service.js";

/** Each piece of the worker's Boat, as a test calls it. */
/**
 * An assembled owner's effect, awaited by a test's async body; a call on an owner this worker
 * lacks (`?.`) gives `undefined`.
 */
export function settled<A, E>(effect: Effect.Effect<A, E>): Promise<A>;
export function settled<A, E>(effect: Effect.Effect<A, E> | undefined): Promise<A | undefined>;
export function settled<A, E>(effect: Effect.Effect<A, E> | undefined): Promise<A | undefined> {
  return effect === undefined ? Promise.resolve(undefined) : Effect.runPromise(effect);
}

export interface AssembledBoatPieces {
  readonly launching: BoatLaunchingService;
  readonly runs: BoatRunSweepsService;
  readonly wallets: BoatWalletResolverService;
  readonly keys: BoatKeyChecksService;
  /** Only where the worker launches Boat workspaces. */
  readonly removals: BoatAccountRemovalsService | undefined;
  /** Only where the worker launches Boat workspaces. */
  readonly reaper: BoatImageReaperService | undefined;
}

export interface AssembledBoat {
  /** What the worker runs for Boat, or `undefined` where Boat is off for its settings. */
  readonly boat: AssembledBoatPieces | undefined;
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
        layerNoDeps.pipe(
          Layer.provide([
            services,
            // The worker's control runtime, as its data access gives the Boat assembly.
            SealantRuntimeLayer.layer,
            Layer.succeed(BoatAssemblyInputs, input),
          ]),
        ),
        scope,
      ),
    );
    const pieces = Option.all({
      launching: Context.get(built, BoatLaunching),
      runs: Context.get(built, BoatRunSweeps),
      wallets: Context.get(built, BoatWalletResolver),
      keys: Context.get(built, BoatKeyChecks),
    });
    return {
      boat: Option.isNone(pieces)
        ? undefined
        : {
            ...pieces.value,
            removals: Option.getOrUndefined(Context.get(built, BoatAccountRemovals)),
            reaper: Option.getOrUndefined(Context.get(built, BoatImageReaper)),
          },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
};
