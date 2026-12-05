import type { WorkspaceBlueprint } from "@sealant/validators";
import { Context, Effect } from "effect";

import { NativeBuildError, type VerifiedRuntimeBundle } from "../runtime-bundle.js";

/** Read-only native planning needs the exact verified bundle, never a Containerfile planner. */
export interface BoatImageInspectionService {
  readonly plan: (
    spec: WorkspaceBlueprint,
  ) => Effect.Effect<{ readonly planHash: string }, NativeBuildError>;
}

/** Final composition supplies the verified bundle before native inspection is available. */
export class BoatImageInspection extends Context.Service<
  BoatImageInspection,
  BoatImageInspectionService
>()("@sealant/workspaces/images/boat/inspection/BoatImageInspection") {}

/**
 * The exact verified runtime bundle inspection plans against. The composition that loaded and
 * verified it provides it with `Layer.succeed`.
 */
export class BoatInspectionBundle extends Context.Service<
  BoatInspectionBundle,
  VerifiedRuntimeBundle
>()("@sealant/workspaces/images/boat/inspection/BoatInspectionBundle") {}
