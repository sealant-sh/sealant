import { Context, type Effect } from "effect";

import type { CliFailure } from "../errors.js";

/** What the CLI's config file holds. */
export interface CliConfigFile {
  readonly apiUrl?: string;
  readonly ownerUserId?: string;
}

/** The CLI's config file, read and written whole. */
export interface CliConfigStore {
  readonly filePath: string;
  readonly read: Effect.Effect<CliConfigFile, CliFailure>;
  readonly write: (patch: Partial<CliConfigFile>) => Effect.Effect<CliConfigFile, CliFailure>;
}

export class CliConfigStoreService extends Context.Service<CliConfigStoreService, CliConfigStore>()(
  "@sealant/cli/config-store/CliConfigStoreService",
) {}
