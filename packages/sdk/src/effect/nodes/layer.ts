import { Effect, Layer } from "effect";
import type { HttpClient } from "effect/http";

import * as SealantApiClientLayer from "../api-client/layer.js";
import { CurrentRequestPriority, SealantApiClient } from "../api-client/service.js";
import { SealantConfig } from "../config/service.js";
import { currentOwner } from "../context.js";
import { transported } from "../errors.js";
import { Nodes, type PairNodeOptions } from "./service.js";

export const make: Effect.Effect<Nodes["Service"], never, SealantApiClient | SealantConfig> =
  Effect.gen(function* () {
    const client = yield* SealantApiClient;
    const config = yield* SealantConfig;
    const owner = currentOwner.pipe(Effect.provideService(SealantConfig, config));

    const pair = Effect.fnUntraced(function* (options: PairNodeOptions) {
      const ownerUserId = yield* owner;
      return yield* client.nodes
        .createNodePairing({
          payload: {
            ownerUserId,
            name: options.name,
            ...(options.organizationId === undefined
              ? {}
              : { organizationId: options.organizationId }),
            ...(options.ttlSeconds === undefined ? {} : { ttlSeconds: options.ttlSeconds }),
          },
        })
        .pipe(transported("Nodes.pair"));
    });

    const list = Effect.fnUntraced(function* () {
      const ownerUserId = yield* owner;
      const response = yield* client.nodes
        .listNodes({ query: { ownerUserId } })
        .pipe(transported("Nodes.list"));
      return response.nodes;
    });

    const get = Effect.fnUntraced(function* (nodeId: string) {
      const ownerUserId = yield* owner;
      const response = yield* client.nodes
        .getNode({ params: { nodeId }, query: { ownerUserId } })
        .pipe(transported("Nodes.get"));
      return response.node;
    });

    const revoke = Effect.fnUntraced(function* (nodeId: string) {
      const ownerUserId = yield* owner;
      return yield* client.nodes
        .revokeNode({ params: { nodeId }, query: { ownerUserId } })
        .pipe(
          Effect.provideService(CurrentRequestPriority, "interactive"),
          transported("Nodes.revoke"),
        );
    });

    return Nodes.of({ pair, list, get, revoke });
  });

export const layerNoDeps: Layer.Layer<Nodes, never, SealantApiClient | SealantConfig> =
  Layer.effect(Nodes, make);

export const layer: Layer.Layer<Nodes, never, SealantConfig | HttpClient.HttpClient> =
  layerNoDeps.pipe(Layer.provide(SealantApiClientLayer.layer));
