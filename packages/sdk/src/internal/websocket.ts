/**
 * Node's `WebSocket` (undici): its constructor also takes an init object carrying upgrade headers.
 * The DOM lib this package compiles against types only the protocols argument.
 */
type NodeWebSocketConstructor = new (
  url: URL,
  init: { readonly protocols?: string; readonly headers?: Readonly<Record<string, string>> },
) => WebSocket;

/**
 * Opens a WebSocket to the control plane, sending the API key as an `Authorization: Bearer`
 * header on the upgrade request.
 *
 * The key never goes in the URL: a query string ends up in proxy and load-balancer access logs,
 * traces and error reports. The control plane's WebSocket routes read the header first and still
 * take `?token=` from older SDKs.
 */
export const openControlPlaneWebSocket = (
  url: URL,
  apiKey: string | undefined,
  protocol?: string,
): WebSocket => {
  // Read at each call, not at import: the global is looked up when a socket is opened.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the SDK runs on Node, whose global WebSocket is undici's and takes this init object; the DOM lib in scope does not declare it.
  const NodeWebSocket = WebSocket as unknown as NodeWebSocketConstructor;
  return new NodeWebSocket(url, {
    ...(protocol === undefined ? {} : { protocols: protocol }),
    ...(apiKey === undefined ? {} : { headers: { authorization: `Bearer ${apiKey}` } }),
  });
};
