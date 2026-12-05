import { createHash } from "node:crypto";

/** Hex SHA-256 digest of a payload string — the `payload_sha256` change-detection column. */
export const sha256Hex = (value: string): string => {
  return createHash("sha256").update(value, "utf8").digest("hex");
};
