import { createHash } from "node:crypto";

import { nativeRuntimeIdentitySchema } from "@sealant/validators";
import { Schema } from "effect";

export { nativeRuntimeIdentitySchema } from "@sealant/validators";

import {
  nativeCommandFailureSchema,
  nativeFailureSummary,
  nativeIdentityMismatchSchema,
  nativeProviderFailureSchema,
  safeNativeFailures,
  type NativeCommandFailure,
  type NativeIdentityMismatch,
  type NativeProviderFailure,
} from "./command-diagnostics.js";
import runtimePin from "./runtime-pin.json" with { type: "json" };

/** Exact distribution verified by the guest acquisition proof, never a development override. */
export const NATIVE_RUNTIME_PIN = Object.freeze(runtimePin);

/** SHA-256 of the exact bytes, rather than a program's reported version. */
export const sha256 = (bytes: Uint8Array | string): string =>
  createHash("sha256").update(bytes).digest("hex");

/** Safe failures at the internal native builder boundary. */
export class NativeBuildError extends Schema.TaggedError<NativeBuildError>()("NativeBuildError", {
  code: Schema.String,
  journalPath: Schema.optional(Schema.String),
  commandFailure: Schema.optional(nativeCommandFailureSchema),
  providerFailure: Schema.optional(nativeProviderFailureSchema),
  /** On `native-snapshot-identity-mismatch`: the fields Boat's saved snapshot differs in. */
  identityMismatch: Schema.optional(nativeIdentityMismatchSchema),
}) {
  /**
   * The command, provider and identity details are decoded on the way in, so only their bounded,
   * redacted form (`safeCommandTail`) is ever held.
   */
  constructor(props: {
    readonly code: string;
    readonly journalPath?: string | undefined;
    readonly commandFailure?: NativeCommandFailure | undefined;
    readonly providerFailure?: NativeProviderFailure | undefined;
    readonly identityMismatch?: NativeIdentityMismatch | undefined;
  }) {
    super({
      code: props.code,
      ...(props.journalPath === undefined ? {} : { journalPath: props.journalPath }),
      ...safeNativeFailures(props),
    });
  }

  override get message(): string {
    return `Native snapshot failed: ${this.code}${this.journalPath === undefined ? "" : `; journal ${this.journalPath}`}${nativeFailureSummary(this)}`;
  }
}

/** Expected native planning, provider, and cleanup failures remain explicit to callers. */
export type NativeResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: NativeBuildError };

/** The pinned daemon and its client, both taken from the one released sealantd image. */
export type NativeRuntimeIdentity = typeof nativeRuntimeIdentitySchema.Type;

/** Only exact pinned bytes and checked platform provenance can construct this bundle. */
export class VerifiedRuntimeBundle {
  readonly #daemon: Uint8Array;
  readonly #client: Uint8Array;

  private constructor(
    readonly identity: NativeRuntimeIdentity,
    input: { readonly sealantd: Uint8Array; readonly sealantctl: Uint8Array },
  ) {
    Object.freeze(identity);
    this.#daemon = Uint8Array.from(input.sealantd);
    this.#client = Uint8Array.from(input.sealantctl);
  }

  /** Verify a staged or previously supplied bundle against the measured exact pin. */
  static parse(input: {
    readonly sourceIndex: Uint8Array;
    readonly platformManifest: Uint8Array;
    readonly sealantd: Uint8Array;
    readonly sealantctl: Uint8Array;
  }): NativeResult<VerifiedRuntimeBundle> {
    try {
      const index = Schema.decodeUnknownSync(
        Schema.Struct({
          manifests: Schema.Array(
            Schema.Struct({
              digest: Schema.String,
              platform: Schema.Struct({ architecture: Schema.String, os: Schema.String }),
            }),
          ),
        }),
      )(JSON.parse(Buffer.from(input.sourceIndex).toString("utf8")));
      const amd64 = index.manifests.filter(
        (m) => m.platform.os === "linux" && m.platform.architecture === "amd64",
      );
      if (
        sha256(input.sourceIndex) !== NATIVE_RUNTIME_PIN.index ||
        sha256(input.platformManifest) !== NATIVE_RUNTIME_PIN.manifest ||
        amd64.length !== 1 ||
        amd64[0]?.digest !== `sha256:${NATIVE_RUNTIME_PIN.manifest}` ||
        sha256(input.sealantd) !== NATIVE_RUNTIME_PIN.sealantd ||
        sha256(input.sealantctl) !== NATIVE_RUNTIME_PIN.sealantctl
      )
        return {
          ok: false,
          error: new NativeBuildError({ code: "native-runtime-provenance-mismatch" }),
        };
      return {
        ok: true,
        value: new VerifiedRuntimeBundle(
          {
            source: NATIVE_RUNTIME_PIN.source,
            platform: "linux/amd64",
            manifest: NATIVE_RUNTIME_PIN.manifest,
            sealantd: NATIVE_RUNTIME_PIN.sealantd,
            sealantctl: NATIVE_RUNTIME_PIN.sealantctl,
          },
          input,
        ),
      };
    } catch {
      return {
        ok: false,
        error: new NativeBuildError({ code: "native-runtime-provenance-mismatch" }),
      };
    }
  }

  /** Return copies so callers cannot mutate the verified installation bytes. */
  files(): ReadonlyArray<{
    readonly path: string;
    readonly bytes: Uint8Array;
    readonly sha256: string;
  }> {
    return [
      {
        path: "/usr/local/bin/sealantd",
        bytes: Uint8Array.from(this.#daemon),
        sha256: this.identity.sealantd,
      },
      {
        path: "/usr/local/bin/sealantctl",
        bytes: Uint8Array.from(this.#client),
        sha256: this.identity.sealantctl,
      },
    ];
  }
}
