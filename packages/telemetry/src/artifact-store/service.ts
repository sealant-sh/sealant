import { Context, Effect } from "effect";

import { type ArtifactStoreError } from "../errors.js";

export interface ArtifactPutInput {
  readonly runId: string;
  readonly algo: string;
  readonly hash: string;
  readonly bytes: Uint8Array;
  readonly byteSize: bigint;
}

export interface ArtifactGetInput {
  readonly runId: string;
  readonly algo: string;
  readonly hash: string;
}

export interface ArtifactStoreService {
  /** Idempotently store a content body (content-addressed by `(runId, algo, hash)`). */
  readonly put: (input: ArtifactPutInput) => Effect.Effect<void, ArtifactStoreError>;
  /** Resolve a content body by its natural key. */
  readonly get: (input: ArtifactGetInput) => Effect.Effect<Uint8Array, ArtifactStoreError>;
}

export class ArtifactStore extends Context.Service<ArtifactStore, ArtifactStoreService>()(
  "@sealant/telemetry/artifact-store/ArtifactStore",
) {}
