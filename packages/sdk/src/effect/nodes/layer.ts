import type {
  ExportNodePreservationRequest,
  GrantNodeLocalTicketRequest,
  RenewNodeLocalTicketRequest,
  RevokeNodeLocalTicketsRequest,
  SendNodeFenceNoticeRequest,
} from "@sealant/api-contracts";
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

    const listTunnels = Effect.fnUntraced(function* (nodeId: string) {
      const ownerUserId = yield* owner;
      const response = yield* client.nodes
        .listNodeTunnels({ params: { nodeId }, query: { ownerUserId } })
        .pipe(transported("Nodes.listTunnels"));
      return response.tunnels;
    });

    const getTunnel = Effect.fnUntraced(function* (nodeId: string, runId: string) {
      const ownerUserId = yield* owner;
      const response = yield* client.nodes
        .getNodeTunnel({ params: { nodeId, runId }, query: { ownerUserId } })
        .pipe(transported("Nodes.getTunnel"));
      return response.tunnel;
    });

    const rotateTunnelKeys = Effect.fnUntraced(function* (nodeId: string, runId: string) {
      const ownerUserId = yield* owner;
      const response = yield* client.nodes
        .rotateNodeTunnelKeys({ params: { nodeId, runId }, query: { ownerUserId } })
        .pipe(
          Effect.provideService(CurrentRequestPriority, "interactive"),
          transported("Nodes.rotateTunnelKeys"),
        );
      return response.tunnel;
    });

    const closeTunnel = Effect.fnUntraced(function* (nodeId: string, runId: string) {
      const ownerUserId = yield* owner;
      return yield* client.nodes
        .closeNodeTunnel({ params: { nodeId, runId }, query: { ownerUserId } })
        .pipe(
          Effect.provideService(CurrentRequestPriority, "interactive"),
          transported("Nodes.closeTunnel"),
        );
    });

    const grantLocalTicket = Effect.fnUntraced(function* (
      nodeId: string,
      payload: GrantNodeLocalTicketRequest,
    ) {
      const ownerUserId = yield* owner;
      return yield* client.nodes
        .grantNodeLocalTicket({ params: { nodeId }, query: { ownerUserId }, payload })
        .pipe(
          Effect.provideService(CurrentRequestPriority, "interactive"),
          transported("Nodes.grantLocalTicket"),
        );
    });

    const renewLocalTicket = Effect.fnUntraced(function* (
      nodeId: string,
      payload: RenewNodeLocalTicketRequest,
    ) {
      const ownerUserId = yield* owner;
      return yield* client.nodes
        .renewNodeLocalTicket({ params: { nodeId }, query: { ownerUserId }, payload })
        .pipe(
          Effect.provideService(CurrentRequestPriority, "interactive"),
          transported("Nodes.renewLocalTicket"),
        );
    });

    const revokeLocalTickets = Effect.fnUntraced(function* (
      nodeId: string,
      payload: RevokeNodeLocalTicketsRequest,
    ) {
      const ownerUserId = yield* owner;
      return yield* client.nodes
        .revokeNodeLocalTickets({ params: { nodeId }, query: { ownerUserId }, payload })
        .pipe(
          Effect.provideService(CurrentRequestPriority, "interactive"),
          transported("Nodes.revokeLocalTickets"),
        );
    });

    const sendFenceNotice = Effect.fnUntraced(function* (
      nodeId: string,
      payload: SendNodeFenceNoticeRequest,
    ) {
      const ownerUserId = yield* owner;
      return yield* client.nodes
        .sendNodeFenceNotice({ params: { nodeId }, query: { ownerUserId }, payload })
        .pipe(
          Effect.provideService(CurrentRequestPriority, "interactive"),
          transported("Nodes.sendFenceNotice"),
        );
    });

    const exportPreservation = Effect.fnUntraced(function* (
      nodeId: string,
      preservationId: string,
      payload: ExportNodePreservationRequest = {},
    ) {
      const ownerUserId = yield* owner;
      return yield* client.nodes
        .exportNodePreservation({
          params: { nodeId, preservationId },
          query: { ownerUserId },
          payload,
        })
        .pipe(
          Effect.provideService(CurrentRequestPriority, "interactive"),
          transported("Nodes.exportPreservation"),
        );
    });

    const discardPreservation = Effect.fnUntraced(function* (
      nodeId: string,
      preservationId: string,
    ) {
      const ownerUserId = yield* owner;
      return yield* client.nodes
        .discardNodePreservation({ params: { nodeId, preservationId }, query: { ownerUserId } })
        .pipe(
          Effect.provideService(CurrentRequestPriority, "interactive"),
          transported("Nodes.discardPreservation"),
        );
    });

    return Nodes.of({
      pair,
      list,
      get,
      revoke,
      listTunnels,
      getTunnel,
      rotateTunnelKeys,
      closeTunnel,
      grantLocalTicket,
      renewLocalTicket,
      revokeLocalTickets,
      sendFenceNotice,
      exportPreservation,
      discardPreservation,
    });
  });

export const layerNoDeps: Layer.Layer<Nodes, never, SealantApiClient | SealantConfig> =
  Layer.effect(Nodes, make);

export const layer: Layer.Layer<Nodes, never, SealantConfig | HttpClient.HttpClient> =
  layerNoDeps.pipe(Layer.provide(SealantApiClientLayer.layer));
