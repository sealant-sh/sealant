/**
 * An SSH channel bridged to a real runtime-client `Channel` over a recording transport: client
 * bytes reach the channel only while it takes them, and no client frame can throw out of ssh2's
 * `data` handler, where a throw ends the gateway process for every connection.
 */
import { Duplex } from "node:stream";

import { create } from "@bufbuild/protobuf";
import { Channel, type ChannelTransport } from "@sealant/runtime-client";
import { StreamEndSchema } from "@sealant/runtime-protocol";
import { describe, expect, it } from "vitest";

import { bridgeChannel } from "./bridge-channel.js";

const nothingToDrain = () => {};

/** The connection under the channel: records what it is sent; it can be full, or refuse data. */
const connection = (state: { full?: boolean; gone?: boolean } = {}) => {
  const sent: string[] = [];
  let ends = 0;
  let drain = nothingToDrain;
  const transport: ChannelTransport = {
    sendData: (_channelId, data) => {
      if (state.gone === true) throw new Error("client is closed");
      sent.push(new TextDecoder().decode(data));
      return state.full !== true;
    },
    drained: () => new Promise<void>((resolve) => (drain = resolve)),
    inboundQueued: () => {},
    sendEnd: () => {
      ends += 1;
    },
    release: () => {},
  };
  return { transport, sent, ends: () => ends, drain: () => drain(), state };
};

/** The SSH side: what the client sends arrives as `data`; what the bridge writes is discarded. */
const sshChannel = () =>
  Object.assign(
    new Duplex({
      read: () => {},
      write: (_chunk: Buffer, _encoding, callback) => {
        callback();
      },
    }),
    { exit: () => {} },
  );

const bridged = (state: { full?: boolean; gone?: boolean } = {}) => {
  const link = connection(state);
  const channel = new Channel("ch_1", link.transport);
  const ssh = sshChannel();
  bridgeChannel({ sshChannel: ssh, channel, clientData: "channel", relayExit: false });
  return { ...link, channel, ssh };
};

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("an SFTP or forward channel bridged to the workspace", () => {
  it("writes the client's bytes to the channel while it is open", () => {
    const { ssh, sent } = bridged();

    ssh.emit("data", Buffer.from("GET /"));

    expect(sent).toEqual(["GET /"]);
  });

  it("drops a client frame that arrives after the workspace closed the channel, and ends the SSH side", async () => {
    const { ssh, channel, sent } = bridged();

    channel.pushEnd(create(StreamEndSchema, {}));
    // ssh2 had this frame in flight when the workspace side closed.
    expect(() => ssh.emit("data", Buffer.from("late"))).not.toThrow();
    await settle();

    expect(sent).toEqual([]);
    expect(ssh.writableEnded).toBe(true);
  });

  it("tears the channel down, without throwing, when its connection refuses the write", async () => {
    const { ssh, channel, state } = bridged();

    state.gone = true;
    expect(() => ssh.emit("data", Buffer.from("bytes"))).not.toThrow();
    await settle();

    expect(channel.isClosed).toBe(true);
    expect(ssh.writableEnded).toBe(true);
  });

  it("pauses the SSH channel while the connection's buffer is full, and resumes it once drained", async () => {
    const { ssh, sent, drain, state } = bridged({ full: true });

    ssh.emit("data", Buffer.from("first"));
    expect(sent).toEqual(["first"]);
    expect(ssh.isPaused()).toBe(true);

    state.full = false;
    drain();
    await settle();

    expect(ssh.isPaused()).toBe(false);
  });

  it("half-closes the daemon channel on client EOF only when client bytes travel on the channel", () => {
    const direct = bridged();
    direct.ssh.emit("end");
    expect(direct.ends()).toBe(1);

    const controlLink = connection();
    const controlChannel = new Channel("ch_2", controlLink.transport);
    const controlSsh = sshChannel();
    let eofs = 0;
    bridgeChannel({
      sshChannel: controlSsh,
      channel: controlChannel,
      clientData: () => {},
      onClientEof: () => {
        eofs += 1;
      },
      relayExit: true,
    });

    controlSsh.emit("end");
    expect(eofs).toBe(1);
    expect(controlLink.ends()).toBe(0);
    expect(controlChannel.isOutboundClosed).toBe(false);
  });
});
