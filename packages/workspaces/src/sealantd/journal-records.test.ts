/**
 * `journalRecords`: a followed journal's records keep the sequences sealantd stamped on their
 * frames, and output the journal rotated away, before the attach or while the reader fell behind,
 * is named by one `skipped` instead of being numbered over.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Stream } from "effect";

import { journalRecords } from "./journal-records.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const follow = (
  fromSequence: bigint,
  startSequence: bigint | undefined,
  frames: ReadonlyArray<readonly [bigint, string]>,
) =>
  Stream.fromIterable(frames.map(([seq, text]) => ({ seq, data: encoder.encode(text) }))).pipe(
    journalRecords(fromSequence, startSequence),
    Stream.map((item) =>
      item.kind === "output"
        ? `${item.sequence}:${decoder.decode(item.data)}`
        : item.kind === "skipped"
          ? `skipped ${item.from}..${item.to}`
          : "exited",
    ),
    Stream.runCollect,
  );

describe("journalRecords", () => {
  it.effect("numbers records by their wire sequences, naming a gap between two", () =>
    Effect.gen(function* () {
      expect(
        yield* follow(3n, 3n, [
          [3n, "a"],
          [4n, "b"],
          [9n, "c"],
        ]),
      ).toEqual(["3:a", "4:b", "skipped 5..9", "9:c"]);
    }),
  );

  it.effect("names the prefix a rotated journal no longer held when the attach started", () =>
    Effect.gen(function* () {
      expect(
        yield* follow(2n, 7n, [
          [7n, "a"],
          [8n, "b"],
        ]),
      ).toEqual(["skipped 2..7", "7:a", "8:b"]);
    }),
  );

  it.effect("names the rotated prefix even when no record follows it", () =>
    Effect.gen(function* () {
      expect(yield* follow(2n, 7n, [])).toEqual(["skipped 2..7"]);
    }),
  );

  it.effect(
    "drops records before the cursor, and sees the gap from a daemon that reports no start",
    () =>
      Effect.gen(function* () {
        // A cursor past the journal's end is clamped down to it by the daemon.
        expect(
          yield* follow(5n, 4n, [
            [4n, "old"],
            [5n, "a"],
          ]),
        ).toEqual(["5:a"]);
        expect(yield* follow(2n, undefined, [[6n, "a"]])).toEqual(["skipped 2..6", "6:a"]);
      }),
  );
});
