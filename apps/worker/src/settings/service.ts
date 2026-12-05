import { type CredentialCipherService } from "@sealant/credentials";
import { type WorkerEnv } from "@sealant/validators/env";
import { Context, Option, Runtime, Schema } from "effect";

/** EX_CONFIG from sysexits(3): the process was started with configuration it refuses. */
const EX_CONFIG = 78;

export class WorkerConfigError extends Schema.TaggedError<WorkerConfigError>()(
  "WorkerConfigError",
  { message: Schema.String },
) {
  readonly [Runtime.errorExitCode] = EX_CONFIG;
}

export class WorkerSettings extends Context.Service<WorkerSettings, WorkerEnv>()(
  "@sealant/worker/settings/WorkerSettings",
) {}

/**
 * The connected-account cipher, when `SEALANT_CREDENTIALS_KEY` is set. Absent, launches without
 * credential refs are unaffected and the sweeps that need it (refreshers, egress leases) do not
 * run; launches with refs fail inside the job pipeline with a typed misconfiguration error.
 */
export class WorkerCredentialCipher extends Context.Service<
  WorkerCredentialCipher,
  Option.Option<CredentialCipherService>
>()("@sealant/worker/settings/WorkerCredentialCipher") {}
