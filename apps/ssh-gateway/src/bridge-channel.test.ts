/**
 * An SSH channel bridged to a real runtime-client `Channel` over a recording transport: client
 * bytes reach the channel only while it takes them, and no client frame can throw out of ssh2's
 * `data` handler, where a throw ends the gateway process for every connection. Workspace output
 * reaches the client only as fast as it takes it, so a slow client cannot grow the gateway.
 */
import { Duplex, Writable } from "node:stream";

import { create } from "@bufbuild/protobuf";
import { Channel, type ChannelTransport } from "@sealant/runtime-client";
import { StreamEndSchema } from "@sealant/runtime-protocol";
import ssh2, { type ClientChannel } from "ssh2";
import { describe, expect, it } from "vitest";

import { bridgeChannel, bridgeForward } from "./bridge-channel.js";
import { generateEd25519KeyPair } from "./host-key.js";

const { Client, Server } = ssh2;

const nothingToDrain = () => {};

/** The connection under the channel: records what it is sent; it can be full, or refuse data. */
const connection = (state: { full?: boolean; gone?: boolean } = {}) => {
  const sent: string[] = [];
  let ends = 0;
  let released = 0;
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
    // The client closes a released channel on sealantd (`closeForward` for a forward).
    release: () => {
      released += 1;
    },
  };
  return {
    transport,
    sent,
    ends: () => ends,
    released: () => released,
    drain: () => drain(),
    state,
  };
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
    {
      stderr: new Writable({
        write: (_chunk: Buffer, _encoding, callback) => {
          callback();
        },
      }),
      exit: () => {},
    },
  );

const bridged = (state: { full?: boolean; gone?: boolean } = {}) => {
  const link = connection(state);
  const channel = new Channel("ch_1", link.transport);
  const ssh = sshChannel();
  bridgeChannel({
    sshChannel: ssh,
    channel,
    clientData: "channel",
    relayExit: false,
  });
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

  it("half-closes the daemon channel on client EOF", () => {
    const { ssh, ends } = bridged();

    ssh.emit("end");

    expect(ends()).toBe(1);
  });
});

/**
 * A sink that sends each chunk as a control request, as stdin goes to an exec on an older sealantd
 * and input to a PTY session: requests stay unanswered until the test answers them.
 */
const requestSink = () => {
  const sent: string[] = [];
  const waiting: Array<{
    resolve: () => void;
    reject: (error: Error) => void;
  }> = [];
  const events: string[] = [];
  return {
    sent,
    events,
    unanswered: () => waiting.length,
    send: (data: Uint8Array) =>
      new Promise<void>((resolve, reject) => {
        sent.push(new TextDecoder().decode(data));
        waiting.push({
          resolve: () => {
            events.push("answered");
            resolve();
          },
          reject,
        });
      }),
    answer: (count: number) => {
      for (const request of waiting.splice(0, count)) request.resolve();
    },
    refuse: (count: number) => {
      for (const request of waiting.splice(0, count)) request.reject(new Error("queue full"));
    },
  };
};

/** A channel bridged with stdin as control requests; the client's bytes arrive as a real stream. */
const bridgedThroughRequests = () => {
  const link = connection();
  const channel = new Channel("ch_2", link.transport);
  const ssh = sshChannel();
  const sink = requestSink();
  bridgeChannel({
    sshChannel: ssh,
    channel,
    clientData: sink.send,
    onClientEof: async () => {
      sink.events.push("eof");
    },
    relayExit: true,
  });
  return { ...link, channel, ssh, sink };
};

describe("stdin sent to the workspace as control requests", () => {
  it("pauses the client while 32 requests are unanswered, and sends every chunk in order", async () => {
    const { ssh, sink } = bridgedThroughRequests();
    const chunks = Array.from({ length: 40 }, (_, index) => `chunk-${String(index)};`);
    for (const chunk of chunks) ssh.push(Buffer.from(chunk));
    await settle();

    // sealantd refuses requests past what a connection runs at once: the client waits instead.
    expect(sink.sent).toHaveLength(32);
    expect(ssh.isPaused()).toBe(true);

    sink.answer(15);
    await settle();
    expect(ssh.isPaused()).toBe(true);
    expect(sink.sent).toHaveLength(32);

    sink.answer(1);
    await settle();
    expect(sink.sent.join("")).toBe(chunks.join(""));
  });

  it("closes stdin only once every chunk sent before the client's EOF is answered", async () => {
    const { ssh, sink, ends, channel } = bridgedThroughRequests();
    for (let index = 0; index < 40; index += 1) ssh.push(Buffer.from(`chunk-${String(index)}`));
    ssh.push(null);
    await settle();
    sink.answer(16);
    await settle();
    expect(sink.sent).toHaveLength(40);

    // Every chunk is out, the client has sent EOF, and 24 requests are still unanswered.
    sink.answer(23);
    await settle();
    expect(sink.events).not.toContain("eof");

    sink.answer(1);
    await settle();
    expect(sink.events.slice(-2)).toEqual(["answered", "eof"]);
    // The exec channel is left open: its End would close stdin on a sealantd that reads it.
    expect(ends()).toBe(0);
    expect(channel.isOutboundClosed).toBe(false);
  });

  it("drops a refused chunk without throwing, and still closes stdin", async () => {
    const { ssh, sink } = bridgedThroughRequests();
    ssh.push(Buffer.from("refused"));
    ssh.push(null);
    await settle();

    sink.refuse(1);
    await settle();

    expect(sink.events).toEqual(["eof"]);
  });
});

/**
 * The SSH side as a client reads it: what reaches its output and stderr, in order, and the exit.
 * A side that is `behind` takes a write but does not finish it until `catchUp`, as ssh2 holds
 * bytes past the client's SSH window: `write` then answers false, and `drain` comes on catching up.
 */
const sshClient = () => {
  const seen: string[] = [];
  const behind = { out: false, err: false };
  const held: Array<() => void> = [];
  const output = (name: "out" | "err") => ({
    // Any unfinished write fills the buffer: `write` answers false until it finishes.
    highWaterMark: 1,
    write: (chunk: Buffer, _encoding: BufferEncoding, callback: () => void) => {
      seen.push(`${name}:${chunk.toString("utf8")}`);
      if (behind[name]) held.push(callback);
      else callback();
    },
  });
  const ssh = Object.assign(new Duplex({ read: () => {}, ...output("out") }), {
    stderr: new Writable(output("err")),
    exit: (status: number | string) => {
      seen.push(`exit:${String(status)}`);
    },
  });
  return {
    ssh,
    seen,
    fallBehind: (name: "out" | "err") => {
      behind[name] = true;
    },
    catchUp: () => {
      behind.out = false;
      behind.err = false;
      for (const callback of held.splice(0)) callback();
    },
  };
};

const bytes = (text: string) => new TextEncoder().encode(text);

describe("workspace output relayed to a client that falls behind", () => {
  it("reads no more from the workspace until the client catches up", async () => {
    const client = sshClient();
    const channel = new Channel("ch_out", connection().transport);
    bridgeChannel({
      sshChannel: client.ssh,
      channel,
      clientData: "channel",
      relayExit: true,
    });
    client.fallBehind("out");

    channel.pushData(bytes("first"));
    channel.pushData(bytes("second"));
    await settle();
    expect(client.seen).toEqual(["out:first"]);
    // The rest waits in the channel, which bounds it, rather than in ssh2, which would not.
    expect(channel.queuedBytes).toBe("second".length);

    client.catchUp();
    await settle();
    expect(client.seen).toEqual(["out:first", "out:second"]);
    expect(channel.queuedBytes).toBe(0);
  });

  it("stops waiting when the client closes the channel, and lets the channel go", async () => {
    const client = sshClient();
    const channel = new Channel("ch_out", connection().transport);
    bridgeChannel({
      sshChannel: client.ssh,
      channel,
      clientData: "channel",
      relayExit: true,
    });
    client.fallBehind("out");
    channel.pushData(bytes("first"));
    channel.pushData(bytes("second"));
    await settle();

    client.ssh.emit("close");
    await settle();

    expect(channel.isClosed).toBe(true);
    expect(client.ssh.writableEnded).toBe(true);
    expect(client.seen).toEqual(["out:first"]);
  });

  it("relays stderr to the client's stderr, and the exit only once both have reached it", async () => {
    const client = sshClient();
    const link = connection();
    const channel = new Channel("ch_out", link.transport);
    const stderrChannel = new Channel("ch_err", link.transport, {
      writable: false,
    });
    bridgeChannel({
      sshChannel: client.ssh,
      channel,
      stderrChannel,
      clientData: "channel",
      relayExit: true,
    });
    client.fallBehind("err");

    channel.pushData(bytes("out1\n"));
    stderrChannel.pushData(bytes("err1\n"));
    stderrChannel.pushData(bytes("err2\n"));
    // sealantd ends stderr before the output's End brings the exit.
    stderrChannel.pushEnd(create(StreamEndSchema, {}));
    channel.pushData(bytes("out2\n"));
    channel.pushEnd(create(StreamEndSchema, { exitCode: 3 }));
    await settle();
    expect(client.seen).not.toContain("exit:3");
    expect(client.seen).not.toContain("err:err2\n");

    client.catchUp();
    await settle();
    expect(client.seen.filter((line) => line.startsWith("out:"))).toEqual([
      "out:out1\n",
      "out:out2\n",
    ]);
    expect(client.seen.filter((line) => line.startsWith("err:"))).toEqual([
      "err:err1\n",
      "err:err2\n",
    ]);
    expect(client.seen.at(-1)).toBe("exit:3");
    expect(client.ssh.writableEnded).toBe(true);
  });

  it("tells a client that fell past the channel's bound why its output stopped, and claims no exit", async () => {
    const client = sshClient();
    const channel = new Channel("ch_out", connection().transport, {
      maxInboundBytes: 8,
    });
    bridgeChannel({
      sshChannel: client.ssh,
      channel,
      clientData: "channel",
      relayExit: true,
    });
    client.fallBehind("out");
    channel.pushData(bytes("first"));
    await settle();

    channel.pushData(bytes("more than"));
    await settle();
    client.catchUp();
    await settle();

    expect(client.seen.some((line) => line.startsWith("err:") && line.includes("behind"))).toBe(
      true,
    );
    expect(client.seen.some((line) => line.startsWith("exit:"))).toBe(false);
    expect(client.ssh.writableEnded).toBe(true);
  });
});

describe("the exit a client sees when the workspace ends the stream", () => {
  const ended = async (end: { exitCode?: number; error?: string }) => {
    const client = sshClient();
    const channel = new Channel("ch_out", connection().transport);
    bridgeChannel({
      sshChannel: client.ssh,
      channel,
      clientData: "channel",
      relayExit: true,
    });
    channel.pushData(bytes("output\n"));
    channel.pushEnd(create(StreamEndSchema, end));
    await settle();
    return client.seen;
  };

  it("tells the client why sealantd cut the stream off, and exits 1 rather than 0", async () => {
    const seen = await ended({
      exitCode: 0,
      error: "output attachment fell behind the retained journal; attach again",
    });

    expect(seen).toEqual([
      "out:output\n",
      "err:\nsealant: output attachment fell behind the retained journal; attach again\n",
      "exit:1",
    ]);
  });

  it("relays a clean exit as 0 and writes nothing to stderr", async () => {
    expect(await ended({ exitCode: 0 })).toEqual(["out:output\n", "exit:0"]);
  });

  it("tells the client why sealantd cut stderr off, and exits 1, when the output ended with 0", async () => {
    const client = sshClient();
    const link = connection();
    const channel = new Channel("ch_out", link.transport);
    const stderrChannel = new Channel("ch_err", link.transport, {
      writable: false,
    });
    bridgeChannel({
      sshChannel: client.ssh,
      channel,
      stderrChannel,
      clientData: "channel",
      relayExit: true,
    });

    stderrChannel.pushData(bytes("partial"));
    stderrChannel.pushEnd(
      create(StreamEndSchema, {
        error: "stderr fell behind the retained journal",
      }),
    );
    channel.pushEnd(create(StreamEndSchema, { exitCode: 0 }));
    await settle();

    expect(client.seen).toEqual([
      "err:partial",
      "err:\nsealant: stderr fell behind the retained journal\n",
      "exit:1",
    ]);
  });
});

/**
 * The SSH side as ssh2 runs it once the client's SSH window is spent: stderr takes up to 2 MiB and
 * answers `write` with true while it holds the bytes unsent, and the channel's end closes it,
 * dropping whatever stderr still holds. `seen` is what reached the client, in order.
 */
const windowSpentClient = () => {
  const seen: string[] = [];
  const held: Array<{ readonly chunk: Buffer; readonly sent: () => void }> = [];
  let closed = false;
  const ssh = Object.assign(
    new Duplex({
      read: () => {},
      write: (chunk: Buffer, _encoding, callback) => {
        seen.push(`out:${chunk.toString("utf8")}`);
        callback();
      },
      final: (callback) => {
        closed = true;
        seen.push("close");
        callback();
      },
    }),
    {
      stderr: new Writable({
        highWaterMark: 2 * 1024 * 1024,
        write: (chunk: Buffer, _encoding, callback) => {
          held.push({ chunk, sent: callback });
        },
      }),
      exit: (status: number | string) => {
        seen.push(`exit:${String(status)}`);
      },
    },
  );
  return {
    ssh,
    seen,
    /** The client takes more: stderr sends what it holds, unless the channel has closed. */
    windowOpens: () => {
      let next = held.shift();
      while (next !== undefined) {
        if (closed) return;
        seen.push(`err:${next.chunk.toString("utf8")}`);
        next.sent();
        next = held.shift();
      }
    },
  };
};

describe("stderr that ssh2 holds when the command ends", () => {
  it("reaches the client before the exit and the channel's close", async () => {
    const client = windowSpentClient();
    const link = connection();
    const channel = new Channel("ch_out", link.transport);
    const stderrChannel = new Channel("ch_err", link.transport, {
      writable: false,
    });
    bridgeChannel({
      sshChannel: client.ssh,
      channel,
      stderrChannel,
      clientData: "channel",
      relayExit: true,
    });

    stderrChannel.pushData(bytes("error: the last line"));
    stderrChannel.pushEnd(create(StreamEndSchema, {}));
    channel.pushData(bytes("done"));
    channel.pushEnd(create(StreamEndSchema, { exitCode: 2 }));
    await settle();
    // ssh2 took the stderr write and holds it: neither the exit nor the close may go yet.
    expect(client.seen).toEqual(["out:done"]);

    client.windowOpens();
    await settle();

    expect(client.seen).toEqual(["out:done", "err:error: the last line", "exit:2", "close"]);
  });

  it("does not wait for it once the client has closed the channel", async () => {
    const client = windowSpentClient();
    const channel = new Channel("ch_out", connection().transport);
    bridgeChannel({
      sshChannel: client.ssh,
      channel,
      clientData: "channel",
      relayExit: true,
    });
    channel.pushEnd(create(StreamEndSchema, { exitCode: 0, error: "cut off" }));
    await settle();
    expect(client.seen).toEqual([]);

    client.ssh.emit("close");
    await settle();

    expect(client.ssh.writableEnded).toBe(true);
  });
});

const MiB = 1024 * 1024;

/** `size` bytes of a pattern that a dropped or repeated 32 KiB packet would change. */
const pattern = (size: number, seed: number) =>
  Uint8Array.from(
    { length: size },
    (_, index) => (index * 7 + Math.floor(index / 32_768) + seed) % 251,
  );

/** Push `data` into a daemon channel as 64 KiB pipe reads. */
const pushInChunks = (channel: Channel, data: Uint8Array) => {
  for (let offset = 0; offset < data.length; offset += 64 * 1024) {
    channel.pushData(data.subarray(offset, offset + 64 * 1024));
  }
};

/** Resolves once `check` holds, polling every few milliseconds. */
const until = async (check: () => boolean) => {
  while (!check()) await new Promise((resolve) => setTimeout(resolve, 5));
};

/**
 * An exec over a real ssh2 server and client in this process, the server's channel bridged to
 * daemon channels the test feeds. The client reads nothing until the test says, as a client on a
 * slow link takes its output late.
 */
const execOverSsh = async (channel: Channel, stderrChannel: Channel) => {
  const server = new Server({ hostKeys: [generateEd25519KeyPair().private] }, (incoming) => {
    incoming.on("authentication", (context) => context.accept());
    incoming.on("ready", () => {
      incoming.on("session", (acceptSession) => {
        acceptSession().on("exec", (acceptExec) => {
          bridgeChannel({
            sshChannel: acceptExec(),
            channel,
            stderrChannel,
            clientData: "channel",
            relayExit: true,
          });
        });
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const client = new Client();
  const stream = await new Promise<ClientChannel>((resolve, reject) => {
    client.once("error", reject);
    client.once("ready", () => {
      client.exec("build", (error, opened) =>
        error === undefined ? resolve(opened) : reject(error),
      );
    });
    client.connect({
      host: "127.0.0.1",
      port: typeof address === "object" && address !== null ? address.port : 0,
      username: "person",
      password: "unused",
    });
  });
  const received = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
  const exit = new Promise<unknown>((resolve) => stream.once("exit", resolve));
  const closed = new Promise<void>((resolve) => stream.once("close", () => resolve()));
  return {
    readStdout: () => stream.on("data", (chunk: Buffer) => received.stdout.push(chunk)),
    readStderr: () => stream.stderr.on("data", (chunk: Buffer) => received.stderr.push(chunk)),
    stdoutBytes: () => received.stdout.reduce((total, chunk) => total + chunk.length, 0),
    finished: async () => {
      const code = await exit;
      await closed;
      client.end();
      server.close();
      return {
        code,
        stdout: Buffer.concat(received.stdout),
        stderr: Buffer.concat(received.stderr),
      };
    },
  };
};

describe("a command's output over a real SSH connection that falls behind", () => {
  it("reaches the client whole when stdout and then stderr wait on the client's window", async () => {
    const link = connection();
    const channel = new Channel("ch_out", link.transport);
    const stderrChannel = new Channel("ch_err", link.transport, {
      writable: false,
    });
    const stdout = pattern(6 * MiB, 1);
    const stderr = pattern(6 * MiB, 2);
    const ssh = await execOverSsh(channel, stderrChannel);

    // More stdout than the client's window and buffer hold: ssh2 holds the rest until it reads.
    pushInChunks(channel, stdout);
    await new Promise((resolve) => setTimeout(resolve, 100));
    ssh.readStdout();
    await until(() => ssh.stdoutBytes() >= stdout.length);
    // Then stderr waits on the window too, before the client reads it.
    pushInChunks(stderrChannel, stderr);
    stderrChannel.pushEnd(create(StreamEndSchema, {}));
    channel.pushEnd(create(StreamEndSchema, { exitCode: 0 }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    ssh.readStderr();

    const result = await ssh.finished();
    expect(result.code).toBe(0);
    expect(result.stdout.equals(Buffer.from(stdout))).toBe(true);
    expect(result.stderr.equals(Buffer.from(stderr))).toBe(true);
  }, 20_000);
});

describe("a forward whose SSH channel cannot be accepted", () => {
  it("is closed on the workspace at once, not half-closed", () => {
    const link = connection();
    const channel = new Channel("ch_forward", link.transport);

    bridgeForward(() => undefined, channel);

    expect(channel.isClosed).toBe(true);
    expect(link.released()).toBe(1);
  });

  it("is bridged when it is accepted", () => {
    const link = connection();
    const channel = new Channel("ch_forward", link.transport);
    const ssh = sshChannel();

    bridgeForward(() => ssh, channel);
    ssh.emit("data", Buffer.from("GET /"));

    expect(link.sent).toEqual(["GET /"]);
    expect(link.released()).toBe(0);
  });
});
