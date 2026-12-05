import { randomUUID } from "node:crypto";

import { nativeArtifactConsumerSchema } from "@sealant/validators";
import { Result, Schema } from "effect";
import { describe, expect, it } from "vitest";

describe("native publication workspace-attempt consumer", () => {
  it.each(["14e17eee-ea8f-4687-9c1a-65cf7eee526b", randomUUID()])(
    "reads the attempt UUID and its runtime-instance key, including serialized ledger data: %s",
    (runId) => {
      const stored: unknown = JSON.parse(JSON.stringify({ runId, runtimeInstanceId: runId }));
      expect(Schema.decodeUnknownSync(nativeArtifactConsumerSchema)(stored)).toEqual({
        runId,
        runtimeInstanceId: runId,
      });
    },
  );

  it("refuses a different instance even when both IDs are valid attempt UUIDs", () => {
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(nativeArtifactConsumerSchema)({
          runId: randomUUID(),
          runtimeInstanceId: randomUUID(),
        }),
      ),
    ).toBe(false);
  });

  it.each([`run_${randomUUID()}`, "attempt-a", "", "not-a-uuid"])(
    "refuses a conversation run key or malformed attempt key: %s",
    (runId) => {
      expect(
        Result.isSuccess(
          Schema.decodeUnknownResult(nativeArtifactConsumerSchema)({
            runId,
            runtimeInstanceId: runId,
          }),
        ),
      ).toBe(false);
    },
  );
});
