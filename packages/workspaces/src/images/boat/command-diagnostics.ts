import { stripVTControlCharacters } from "node:util";

import { Schema, SchemaTransformation } from "effect";

import type { BoatCommand } from "../../runtime/boat/api.js";
import { boatProviderFailureSchema } from "../../runtime/boat/config.js";

const outputBytes = 4096;
const printable = (raw: string): string =>
  stripVTControlCharacters(raw).replace(/[\p{Cc}\p{Cf}]/gu, (character) =>
    character === "\n" || character === "\t" ? character : "",
  );
export const safeCommandTail = (raw: string): string => {
  const text = printable(raw)
    .replace(
      /-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/g,
      "[REDACTED]",
    )
    .replace(/\b(?:https?|ssh|git):\/\/[^\s<>"']+/gi, "[REDACTED_URL]")
    .replace(/\b(?:Bearer|Basic)\s+[^\s,"']+/gi, "[REDACTED_AUTH]")
    .replace(
      /(["']?[\w.-]{0,128}(?:token|password|passwd|secret|credential|api[_-]?key|authorization)[\w.-]{0,128}["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi,
      "$1[REDACTED]",
    );
  const bytes = Buffer.from(text);
  let start = Math.max(0, bytes.length - outputBytes);
  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString("utf8");
};

/** Fixed operation names, never command text; only bounded redacted output crosses this boundary. */
export const nativeCommandFailureSchema = Schema.Struct({
  step: Schema.Literals([
    "stage-directory",
    "install-asset",
    "install-recipe",
    "verify-assets",
    "read-image-probe",
    "read-agent-manifest",
    "install-receipt",
  ]),
  exitCode: Schema.NullOr(Schema.Int),
  timedOut: Schema.Boolean,
  stdoutTail: Schema.String.pipe(
    Schema.decode(
      SchemaTransformation.transform({ decode: safeCommandTail, encode: (value) => value }),
    ),
  ),
  stderrTail: Schema.String.pipe(
    Schema.decode(
      SchemaTransformation.transform({ decode: safeCommandTail, encode: (value) => value }),
    ),
  ),
});
export type NativeCommandFailure = typeof nativeCommandFailureSchema.Type;

/** Native construction receives no launch credentials. Scrub supplied environment values as well. */
export const nativeCommandFailure = (
  step: NativeCommandFailure["step"],
  output: BoatCommand,
  redactions: readonly string[],
): NativeCommandFailure => {
  const redact = (text: string) => {
    text = printable(text);
    for (const value of [...new Set(redactions)]
      .map(printable)
      .filter((candidate) => candidate.length >= 8)
      .toSorted((a, b) => b.length - a.length)) {
      text = text.split(value).join("[REDACTED]");
    }
    return text;
  };
  return Schema.decodeUnknownSync(nativeCommandFailureSchema)({
    step,
    exitCode: output.exitCode,
    timedOut: output.timedOut,
    stdoutTail: redact(output.stdout),
    stderrTail: redact(output.stderr),
  });
};

/** A value of a saved image's identity: a snapshot name, a `bx_` VM id, an ISO time or Boat's snapshot id. */
const identityValue = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.:+-]{1,256}$/));
/**
 * Why sealant refused the saved snapshot Boat answered for an image's name (SLNT-1347): each
 * identity field that differs from what sealant recorded when it saved the image, with both
 * values, `null` where one side has none. Only the identifiers and the time sealant compares, each
 * already checked against Boat's response schema; nothing else from Boat's answer.
 */
export const nativeIdentityMismatchSchema = Schema.Array(
  Schema.Struct({
    field: Schema.Literals(["name", "sourceSandboxId", "createdAt", "snapshotId"]),
    recorded: Schema.NullOr(identityValue),
    boat: Schema.NullOr(identityValue),
  }),
).check(Schema.isMinLength(1), Schema.isMaxLength(4));
export type NativeIdentityMismatch = typeof nativeIdentityMismatchSchema.Type;

/** Transport failures have no command result. Retain safe provider context and the known local step. */
export const nativeProviderFailureSchema = Schema.Struct({
  ...boatProviderFailureSchema.fields,
  step: Schema.optional(nativeCommandFailureSchema.fields.step),
});
export type NativeProviderFailure = typeof nativeProviderFailureSchema.Type;

/** A native failure's details as `NativeBuildError` and `NativeCatalogError` hold them. */
export const safeNativeFailures = (failure: {
  readonly commandFailure?: NativeCommandFailure | undefined;
  readonly providerFailure?: NativeProviderFailure | undefined;
  readonly identityMismatch?: NativeIdentityMismatch | undefined;
}): {
  readonly commandFailure?: NativeCommandFailure;
  readonly providerFailure?: NativeProviderFailure;
  readonly identityMismatch?: NativeIdentityMismatch;
} => ({
  ...(failure.commandFailure === undefined
    ? {}
    : {
        commandFailure: Schema.decodeUnknownSync(nativeCommandFailureSchema)(
          failure.commandFailure,
        ),
      }),
  ...(failure.providerFailure === undefined
    ? {}
    : {
        providerFailure: Schema.decodeUnknownSync(nativeProviderFailureSchema)(
          failure.providerFailure,
        ),
      }),
  ...(failure.identityMismatch === undefined
    ? {}
    : {
        identityMismatch: Schema.decodeUnknownSync(nativeIdentityMismatchSchema)(
          failure.identityMismatch,
        ),
      }),
});

/** The command, provider and identity details as a native failure's message ends with them. */
export const nativeFailureSummary = (failure: {
  readonly commandFailure?: NativeCommandFailure | undefined;
  readonly providerFailure?: NativeProviderFailure | undefined;
  readonly identityMismatch?: NativeIdentityMismatch | undefined;
}): string =>
  `${failure.commandFailure === undefined ? "" : `; command ${JSON.stringify(failure.commandFailure)}`}${failure.providerFailure === undefined ? "" : `; provider ${JSON.stringify(failure.providerFailure)}`}${failure.identityMismatch === undefined ? "" : `; identity differs ${JSON.stringify(failure.identityMismatch)}`}`;
