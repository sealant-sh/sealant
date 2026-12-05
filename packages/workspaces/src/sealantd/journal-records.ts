import { Stream } from "effect";

import type { SealantSessionOutput } from "./runtime/service.js";

/**
 * The records of a journal followed from `fromSequence`, numbered by the sequences sealantd
 * stamped on its frames. The attach starts at `startSequence` (the cursor clamped into the
 * journal): a start above `fromSequence` is output rotated away before the attach, and a jump
 * between two frames is output rotated away while the reader fell behind. Each comes out as
 * `Skipped` before the record after it. A frame before the cursor (the daemon clamped a cursor
 * past the journal's end down to it) is not the caller's and is dropped.
 */
export const journalRecords = (
  fromSequence: bigint,
  startSequence: bigint | undefined,
): (<E, R>(
  frames: Stream.Stream<{ readonly seq: bigint; readonly data: Uint8Array }, E, R>,
) => Stream.Stream<SealantSessionOutput, E, R>) => {
  const rotatedBefore =
    startSequence !== undefined && startSequence > fromSequence ? startSequence : undefined;
  const lead: ReadonlyArray<SealantSessionOutput> =
    rotatedBefore === undefined ? [] : [{ kind: "skipped", from: fromSequence, to: rotatedBefore }];
  return (frames) =>
    Stream.concat(
      Stream.fromIterable(lead),
      frames.pipe(
        Stream.mapAccum(
          () => rotatedBefore ?? fromSequence,
          (expected, frame): readonly [bigint, ReadonlyArray<SealantSessionOutput>] => {
            if (frame.seq < expected) return [expected, []];
            const record: SealantSessionOutput = {
              kind: "output",
              sequence: frame.seq,
              data: frame.data,
            };
            return [
              frame.seq + 1n,
              frame.seq > expected
                ? [{ kind: "skipped", from: expected, to: frame.seq }, record]
                : [record],
            ];
          },
        ),
      ),
    );
};
