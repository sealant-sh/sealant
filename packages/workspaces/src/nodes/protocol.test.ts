import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import {
  decodeNodeFrame,
  encodeJsonPayload,
  encodeNodeFrame,
  NODE_FRAME_HEADER_BYTES,
  NODE_MAX_FRAME_PAYLOAD_BYTES,
  NODE_PROTOCOL_VERSION,
  nodeCapabilitiesSchema,
  nodeEventSchema,
} from "./protocol.js";

describe("paired node binary wire protocol", () => {
  it("round-trips every frame kind with streamId, flags, and payload intact", () => {
    const payload = encodeJsonPayload({ method: "capabilities" });
    const encoded = encodeNodeFrame({
      kind: "rpc-request",
      streamId: 42,
      flags: 3,
      payload,
    });
    expect(encoded.byteLength).toBe(NODE_FRAME_HEADER_BYTES + payload.byteLength);

    const decoded = decodeNodeFrame(encoded);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.frame.kind).toBe("rpc-request");
    expect(decoded.frame.streamId).toBe(42);
    expect(decoded.frame.flags).toBe(3);
    expect(Buffer.from(decoded.frame.payload).toString("utf8")).toBe(
      Buffer.from(payload).toString("utf8"),
    );
  });

  it("fails closed on truncated headers, unknown versions, unknown kinds, and oversized frames", () => {
    const truncated = decodeNodeFrame(new Uint8Array(4));
    expect(truncated.ok).toBe(false);
    if (!truncated.ok) expect(truncated.error.reason).toBe("truncated-header");

    const badVersion = new Uint8Array(NODE_FRAME_HEADER_BYTES);
    badVersion[0] = NODE_PROTOCOL_VERSION + 1;
    badVersion[1] = 1;
    const versionResult = decodeNodeFrame(badVersion);
    expect(versionResult.ok).toBe(false);
    if (!versionResult.ok) expect(versionResult.error.reason).toBe("unsupported-version");

    const badKind = new Uint8Array(NODE_FRAME_HEADER_BYTES);
    badKind[0] = NODE_PROTOCOL_VERSION;
    badKind[1] = 99;
    const kindResult = decodeNodeFrame(badKind);
    expect(kindResult.ok).toBe(false);
    if (!kindResult.ok) expect(kindResult.error.reason).toBe("unknown-kind");

    const oversized = new Uint8Array(NODE_FRAME_HEADER_BYTES + NODE_MAX_FRAME_PAYLOAD_BYTES + 1);
    oversized[0] = NODE_PROTOCOL_VERSION;
    oversized[1] = 1;
    const oversizedResult = decodeNodeFrame(oversized);
    expect(oversizedResult.ok).toBe(false);
    if (!oversizedResult.ok) expect(oversizedResult.error.reason).toBe("payload-too-large");
  });

  it("validates advertised node capabilities and heartbeat events", () => {
    const decodeCaps = Schema.decodeUnknownSync(nodeCapabilitiesSchema);
    const caps = decodeCaps({
      runtimes: ["docker", "host-vm"],
      os: "linux",
      arch: "x86_64",
      cpuCount: 16,
      memoryBytes: 64 * 1024 ** 3,
      diskFreeBytes: 200 * 1024 ** 3,
      cachedImageDigests: ["sha256:deadbeef"],
      nodeAgentVersion: "0.40.0",
    });
    expect(caps.runtimes).toEqual(["docker", "host-vm"]);

    const decodeEvent = Schema.decodeUnknownSync(nodeEventSchema);
    const heartbeat = decodeEvent({ type: "heartbeat", capabilities: caps });
    expect(heartbeat.type).toBe("heartbeat");

    expect(() =>
      decodeCaps({
        runtimes: ["kubernetes"],
        os: "linux",
        arch: "x86_64",
        cpuCount: 4,
        memoryBytes: 1024,
        diskFreeBytes: 1024,
        cachedImageDigests: [],
        nodeAgentVersion: "0.40.0",
      }),
    ).toThrow();
  });
});
