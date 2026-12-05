import type { NativeArtifactConsumer, NativeConsumerState } from "@sealant/validators";
import { Context, type Effect } from "effect";

import type { NativeCatalogStoreError } from "../shared.js";

export interface NativePublicationConsumerRepoService {
  readonly markConsumer: (
    consumer: NativeArtifactConsumer,
    publicationId: string,
    state: Exclude<NativeConsumerState, "released">,
  ) => Effect.Effect<void, NativeCatalogStoreError>;

  readonly release: (
    consumer: NativeArtifactConsumer,
    publicationId: string,
  ) => Effect.Effect<void, NativeCatalogStoreError>;

  /**
   * Pending pins no VM can ever discharge: the run never got a Boat row (its native build
   * failed or was abandoned, or it stopped first) and the run is over. Over means its runtime row
   * is failed or stopped with no live launch lease, or it has no runtime row and its attempt
   * failed or was cancelled. The pin of a run that has a Boat row belongs to the lifecycle of that VM.
   */
  readonly endedUnallocatedConsumers: (input: {
    readonly deploymentId: string;
    readonly limit: number;
  }) => Effect.Effect<
    readonly { readonly consumer: NativeArtifactConsumer; readonly publicationId: string }[],
    NativeCatalogStoreError
  >;
}

/**
 * The runs that pin a publication: a pin marked, a pin released, and the pins no VM will ever
 * discharge.
 */
export class NativePublicationConsumerRepo extends Context.Service<
  NativePublicationConsumerRepo,
  NativePublicationConsumerRepoService
>()("@sealant/db/repositories/native-publications/consumer/NativePublicationConsumerRepo") {}
