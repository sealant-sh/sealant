/**
 * A `WebSocketConstructor` that sends upgrade headers: the attach socket carries its API key as
 * `Authorization: Bearer`, never in the URL, where proxy and access logs would keep it.
 *
 * Effect's `Socket.layerWebSocketConstructorGlobal` refuses headers, because a browser's
 * `WebSocket` cannot send them. Node's global `WebSocket` (undici, Node 22 and later), Bun's and
 * Deno's take them in an init object, which this passes through.
 */
import { Layer } from "effect";
import { Socket } from "effect/socket";

/** The global `WebSocket` of Node, Bun and Deno: the DOM lib types only its protocols argument. */
type HeaderTakingWebSocket = new (
  url: string,
  init?: string | Array<string> | Socket.WebSocketClientOptions,
) => Socket.WebSocketLike;

export const WebSocketConstructorLayer: Layer.Layer<Socket.WebSocketConstructor> = Layer.succeed(
  Socket.WebSocketConstructor,
  (url, options) => {
    // Read at each call, not at import: the global is looked up when a socket is opened.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Node's, Bun's and Deno's global WebSocket take this init object; the DOM lib in scope does not declare it.
    const WebSocket = globalThis.WebSocket as unknown as HeaderTakingWebSocket;
    return new WebSocket(url, options);
  },
);
