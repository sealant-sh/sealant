import { setTimeout as sleep } from "node:timers/promises";

import {
  packageResolutionSchema,
  packageTargetOsSchema,
  type PackageResolution,
  type PackageResolutionStatus,
  type PackageTargetOs,
} from "@sealant/validators";
import { Effect, Result, Schema } from "effect";

import {
  CATALOG_OS_FAMILIES,
  familyInstall,
  WORKSPACE_PACKAGE_CATALOG,
  type FamilyInstall,
} from "./buildkit/package-catalog.js";

export { packageResolutionSchema, packageTargetOsSchema };
export type {
  PackageResolution,
  PackageResolutionStatus,
  PackageTargetOs,
} from "@sealant/validators";

const defaultPackageTargetOs: PackageTargetOs = "fedora";

/** The fields of a Repology package entry this module reads; the API sends more. */
const repologyProjectResponseEntrySchema = Schema.Struct({
  repo: Schema.optionalKey(Schema.String),
  subrepo: Schema.optionalKey(Schema.String),
  srcname: Schema.optionalKey(Schema.String),
  binname: Schema.optionalKey(Schema.String),
  visiblename: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.String),
});
type RepologyProjectResponseEntry = typeof repologyProjectResponseEntrySchema.Type;

const repologyProjectResponseSchema = Schema.Array(repologyProjectResponseEntrySchema);
const repologySearchResponseSchema = Schema.Record(Schema.String, repologyProjectResponseSchema);
type RepologySearchResponse = typeof repologySearchResponseSchema.Type;

const repologyRepoByTargetOs: Record<PackageTargetOs, string> = {
  arch: "arch",
  fedora: "fedora_41",
  nix: "nix_unstable",
  ubuntu: "ubuntu_24_04",
};

const packageQueryPattern = /^[a-z0-9][a-z0-9._:+-]*$/;

type CatalogOsMapping = {
  readonly packageName: string;
};

type CatalogEntry = {
  readonly id: string;
  readonly aliases: readonly string[];
  /** Empty when the capability is platform-managed and must not be installed as an OS package. */
  readonly targets: Partial<Record<PackageTargetOs, CatalogOsMapping>>;
};

/**
 * Names people type for a catalog id: the binary, or another distribution's package name. An id
 * the catalog keeps for an older name (`fd-find`) resolves to the id it means.
 */
const catalogAliases: Readonly<Record<string, readonly string[]>> = {
  bat: ["batcat"],
  fd: ["fd-find", "fdfind"],
  "github-cli": ["gh"],
  neovim: ["nvim"],
  nodejs: ["node"],
  python: ["python3"],
  ripgrep: ["rg"],
};

/** The name a family's install goes by: its release, its npm package, or its repository package. */
const installName = (id: string, install: FamilyInstall): string | undefined =>
  install.release?.name ??
  install.npmGlobal?.[0] ??
  install.packages?.find((name) => name === id) ??
  install.packages?.[0];

/**
 * What a package id resolves to: the build's own catalog (`WORKSPACE_PACKAGE_CATALOG`), so an id
 * resolves as supported on a family exactly when an image of that family installs it, and as
 * unsupported on a family the catalog refuses it on. A release install carries an archive for each
 * architecture, and a family's repository packages are installed on both (Arch Linux ARM on arm64;
 * `arch-native.e2e.ts` builds every id there), so the answer holds for the platform the server
 * builds on, amd64 or arm64. `docker` is the platform's own service, never an OS package.
 */
const catalogEntries: readonly CatalogEntry[] = [
  ...Object.keys(WORKSPACE_PACKAGE_CATALOG)
    .filter((id) => !Object.values(catalogAliases).some((aliases) => aliases.includes(id)))
    .map((id): CatalogEntry => {
      const targets: Partial<Record<PackageTargetOs, CatalogOsMapping>> = {};
      for (const family of CATALOG_OS_FAMILIES) {
        const install = familyInstall(id, family);
        const packageName = install === undefined ? undefined : installName(id, install);
        if (packageName !== undefined) targets[family] = { packageName };
      }
      return { id, aliases: [id, ...(catalogAliases[id] ?? [])], targets };
    }),
  { id: "docker", aliases: ["docker"], targets: {} },
];

const catalogByAlias = (() => {
  const lookup = new Map<string, CatalogEntry>();

  for (const entry of catalogEntries) {
    for (const alias of entry.aliases) {
      lookup.set(alias, entry);
    }
  }

  return lookup;
})();

const normalizePackageQuery = (value: string): string => {
  return value.trim().toLowerCase();
};

const sourceNameFromEntry = (entry: RepologyProjectResponseEntry): string | undefined => {
  if (entry.visiblename !== undefined && entry.visiblename.length > 0) {
    return entry.visiblename;
  }

  if (entry.binname !== undefined && entry.binname.length > 0) {
    return entry.binname;
  }

  if (entry.srcname !== undefined && entry.srcname.length > 0) {
    const parts = entry.srcname.split("/");
    const tail = parts[parts.length - 1];
    return tail === undefined || tail.length === 0 ? entry.srcname : tail;
  }

  return undefined;
};

const scoreEntry = (entry: RepologyProjectResponseEntry, normalizedQuery: string): number => {
  const visible = entry.visiblename?.toLowerCase() ?? "";
  const binary = entry.binname?.toLowerCase() ?? "";
  const source = sourceNameFromEntry(entry)?.toLowerCase() ?? "";
  const status = entry.status?.toLowerCase() ?? "";

  let score = 0;

  if (visible === normalizedQuery) {
    score += 15;
  }

  if (binary === normalizedQuery) {
    score += 12;
  }

  if (source === normalizedQuery) {
    score += 10;
  }

  if (visible.includes(normalizedQuery)) {
    score += 3;
  }

  if (binary.includes(normalizedQuery)) {
    score += 2;
  }

  if (status === "newest" || status === "rolling") {
    score += 2;
  }

  if (entry.subrepo === "updates" || entry.subrepo === "extra") {
    score += 1;
  }

  return score;
};

const getBestRepoEntry = (
  entries: readonly RepologyProjectResponseEntry[],
  repo: string,
  normalizedQuery: string,
): RepologyProjectResponseEntry | undefined => {
  let bestEntry: RepologyProjectResponseEntry | undefined;
  let bestScore = Number.NEGATIVE_INFINITY;

  for (const entry of entries) {
    if (entry.repo !== repo) {
      continue;
    }

    const currentScore = scoreEntry(entry, normalizedQuery);
    if (currentScore > bestScore) {
      bestEntry = entry;
      bestScore = currentScore;
    }
  }

  return bestEntry;
};

const insertCandidateByScoreDesc = (
  candidates: Array<{
    projectName: string;
    entries: readonly RepologyProjectResponseEntry[];
    score: number;
  }>,
  candidate: {
    projectName: string;
    entries: readonly RepologyProjectResponseEntry[];
    score: number;
  },
): void => {
  let insertIndex = 0;

  while (
    insertIndex < candidates.length &&
    (candidates[insertIndex]?.score ?? Number.NEGATIVE_INFINITY) >= candidate.score
  ) {
    insertIndex += 1;
  }

  candidates.splice(insertIndex, 0, candidate);
};

const emptyOsSupport = {
  arch: { supported: false },
  fedora: { supported: false },
  nix: { supported: false },
  ubuntu: { supported: false },
} as const;

const toNowIso = (value: Date): string => {
  return value.toISOString();
};

const buildCatalogResolution = (input: {
  requested: string;
  normalized: string;
  entry: CatalogEntry;
  now: Date;
}): PackageResolution => {
  const expiresAt = new Date(input.now.getTime() + 1000 * 60 * 60 * 24 * 30);

  return Schema.decodeUnknownSync(packageResolutionSchema)({
    requested: input.requested,
    normalized: input.normalized,
    status: Object.keys(input.entry.targets).length === 0 ? "unsupported" : "resolved",
    source: "override",
    canonicalId: input.entry.id,
    selectedProject: input.entry.id,
    osSupport: {
      arch:
        input.entry.targets.arch === undefined
          ? emptyOsSupport.arch
          : {
              supported: true,
              repo: repologyRepoByTargetOs.arch,
              packageName: input.entry.targets.arch.packageName,
              projectName: input.entry.id,
            },
      fedora:
        input.entry.targets.fedora === undefined
          ? emptyOsSupport.fedora
          : {
              supported: true,
              repo: repologyRepoByTargetOs.fedora,
              packageName: input.entry.targets.fedora.packageName,
              projectName: input.entry.id,
            },
      nix:
        input.entry.targets.nix === undefined
          ? emptyOsSupport.nix
          : {
              supported: true,
              repo: repologyRepoByTargetOs.nix,
              packageName: input.entry.targets.nix.packageName,
              projectName: input.entry.id,
            },
      ubuntu:
        input.entry.targets.ubuntu === undefined
          ? emptyOsSupport.ubuntu
          : {
              supported: true,
              repo: repologyRepoByTargetOs.ubuntu,
              packageName: input.entry.targets.ubuntu.packageName,
              projectName: input.entry.id,
            },
    },
    alternatives: [],
    fetchedAt: toNowIso(input.now),
    expiresAt: toNowIso(expiresAt),
  });
};

const buildRepologyResolution = (input: {
  requested: string;
  normalized: string;
  selectedProject: string;
  entries: readonly RepologyProjectResponseEntry[];
  source: "repology" | "override";
  alternatives?: readonly string[];
  now: Date;
}): PackageResolution => {
  const archEntry = getBestRepoEntry(input.entries, repologyRepoByTargetOs.arch, input.normalized);
  const fedoraEntry = getBestRepoEntry(
    input.entries,
    repologyRepoByTargetOs.fedora,
    input.normalized,
  );
  const nixEntry = getBestRepoEntry(input.entries, repologyRepoByTargetOs.nix, input.normalized);
  const ubuntuEntry = getBestRepoEntry(
    input.entries,
    repologyRepoByTargetOs.ubuntu,
    input.normalized,
  );

  const osSupport = {
    arch:
      archEntry === undefined
        ? emptyOsSupport.arch
        : {
            supported: true,
            repo: repologyRepoByTargetOs.arch,
            packageName: sourceNameFromEntry(archEntry),
            projectName: input.selectedProject,
            version: archEntry.version,
            status: archEntry.status,
          },
    fedora:
      fedoraEntry === undefined
        ? emptyOsSupport.fedora
        : {
            supported: true,
            repo: repologyRepoByTargetOs.fedora,
            packageName: sourceNameFromEntry(fedoraEntry),
            projectName: input.selectedProject,
            version: fedoraEntry.version,
            status: fedoraEntry.status,
          },
    nix:
      nixEntry === undefined
        ? emptyOsSupport.nix
        : {
            supported: true,
            repo: repologyRepoByTargetOs.nix,
            packageName: sourceNameFromEntry(nixEntry),
            projectName: input.selectedProject,
            version: nixEntry.version,
            status: nixEntry.status,
          },
    ubuntu:
      ubuntuEntry === undefined
        ? emptyOsSupport.ubuntu
        : {
            supported: true,
            repo: repologyRepoByTargetOs.ubuntu,
            packageName: sourceNameFromEntry(ubuntuEntry),
            projectName: input.selectedProject,
            version: ubuntuEntry.version,
            status: ubuntuEntry.status,
          },
  };

  const supportedCount = Object.values(osSupport).filter((item) => item.supported).length;

  const status: PackageResolutionStatus =
    supportedCount > 0
      ? "resolved"
      : input.entries.length > 0
        ? "unsupported"
        : (input.alternatives?.length ?? 0) > 0
          ? "ambiguous"
          : "not-found";

  const isResolvedAcrossAllTargets = Object.values(osSupport).every((item) => item.supported);

  const defaultTtlMs = 1000 * 60 * 60 * 24 * 7;
  const shortTtlMs = 1000 * 60 * 60 * 24;
  const expiresAt = new Date(
    input.now.getTime() +
      (status === "resolved" || isResolvedAcrossAllTargets ? defaultTtlMs : shortTtlMs),
  );

  return Schema.decodeUnknownSync(packageResolutionSchema)({
    requested: input.requested,
    normalized: input.normalized,
    status,
    source: input.source,
    selectedProject: input.selectedProject,
    osSupport,
    alternatives: (input.alternatives ?? []).map((projectName) => ({ projectName })),
    fetchedAt: toNowIso(input.now),
    expiresAt: toNowIso(expiresAt),
  });
};

const bestProjectFromSearch = (
  searchResult: RepologySearchResponse,
  normalizedQuery: string,
): {
  projectName: string;
  entries: readonly RepologyProjectResponseEntry[];
  alternatives: string[];
} | null => {
  const candidates: Array<{
    projectName: string;
    entries: readonly RepologyProjectResponseEntry[];
    score: number;
  }> = [];

  for (const [projectName, entries] of Object.entries(searchResult)) {
    const lower = projectName.toLowerCase();
    const targetHits = [
      getBestRepoEntry(entries, repologyRepoByTargetOs.arch, normalizedQuery),
      getBestRepoEntry(entries, repologyRepoByTargetOs.fedora, normalizedQuery),
      getBestRepoEntry(entries, repologyRepoByTargetOs.nix, normalizedQuery),
      getBestRepoEntry(entries, repologyRepoByTargetOs.ubuntu, normalizedQuery),
    ].filter((entry) => entry !== undefined).length;

    const exact = lower === normalizedQuery ? 10 : 0;

    insertCandidateByScoreDesc(candidates, {
      projectName,
      entries,
      score: exact + targetHits * 3,
    });
  }

  if (candidates.length === 0) {
    return null;
  }

  const first = candidates[0];
  const second = candidates[1];

  if (first === undefined) {
    return null;
  }

  if (second !== undefined && first.score - second.score <= 1 && first.score < 10) {
    return {
      projectName: first.projectName,
      entries: first.entries,
      alternatives: candidates.slice(0, 5).map((item) => item.projectName),
    };
  }

  return {
    projectName: first.projectName,
    entries: first.entries,
    alternatives: candidates.slice(1, 6).map((item) => item.projectName),
  };
};

export interface PackageResolutionCacheValue {
  readonly query: string;
  readonly payload: unknown;
  readonly expiresAt: Date;
}

/**
 * Resolution cache port. Implementations degrade gracefully — a cache read/write failure must be
 * absorbed (e.g. by disabling the cache) rather than surfaced — so both methods are total.
 */
export interface PackageResolutionCacheStore {
  readonly getByQuery: (query: string) => Effect.Effect<PackageResolutionCacheValue | null>;
  readonly setByQuery: (input: PackageResolutionCacheValue) => Effect.Effect<void>;
}

export interface RepologyClient {
  readonly getProject: (projectName: string) => Promise<readonly RepologyProjectResponseEntry[]>;
  readonly searchProjects: (
    query: string,
    targetOs: PackageTargetOs,
  ) => Promise<RepologySearchResponse>;
}

export interface RepologyClientOptions {
  readonly baseUrl?: string;
  readonly userAgent: string;
  readonly requestTimeoutMs?: number;
  readonly minimumIntervalMs?: number;
  readonly fetchImplementation?: typeof fetch;
}

export const createRepologyClient = (options: RepologyClientOptions): RepologyClient => {
  const baseUrl = options.baseUrl ?? "https://repology.org/api/v1";
  const fetchImplementation = options.fetchImplementation ?? fetch;
  const requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
  const minimumIntervalMs = options.minimumIntervalMs ?? 1_000;

  let gate = Promise.resolve();
  let lastRequestAt = 0;

  const paceRequests = async (): Promise<void> => {
    const previous = gate;
    let release: (() => void) | undefined;
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    await previous;

    const now = Date.now();
    const elapsed = now - lastRequestAt;
    const remaining = minimumIntervalMs - elapsed;

    if (remaining > 0) {
      await sleep(remaining);
    }

    lastRequestAt = Date.now();
    release?.();
  };

  const fetchJson = async <A>(path: string, schema: Schema.Codec<A>): Promise<A> => {
    await paceRequests();

    try {
      const response = await fetchImplementation(`${baseUrl}${path}`, {
        headers: {
          "user-agent": options.userAgent,
          accept: "application/json",
        },
        signal: AbortSignal.timeout(requestTimeoutMs),
      });

      if (!response.ok) {
        const responseBody = await response.text();
        const responsePreview = responseBody.trim().slice(0, 200);

        throw new Error(
          `Repology API request failed for ${path} with status ${response.status}. ${responsePreview}`,
        );
      }

      return Schema.decodeUnknownSync(schema)(await response.json());
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error";
      throw new Error(`Repology API request failed for ${path}. ${message}`, { cause: error });
    }
  };

  return {
    getProject: async (projectName) => {
      return fetchJson(
        `/project/${encodeURIComponent(projectName)}`,
        repologyProjectResponseSchema,
      );
    },
    searchProjects: async (query, targetOs) => {
      return fetchJson(
        `/projects/?search=${encodeURIComponent(query)}&inrepo=${encodeURIComponent(repologyRepoByTargetOs[targetOs])}`,
        repologySearchResponseSchema,
      );
    },
  };
};

/** Failure raised when an upstream (Repology) lookup cannot be completed. */
export class PackageResolutionError extends Schema.TaggedError<PackageResolutionError>()(
  "PackageResolutionError",
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export interface PackageStandardizer {
  resolvePackage(input: {
    query: string;
    targetOs?: PackageTargetOs;
  }): Effect.Effect<PackageResolution, PackageResolutionError>;
}

export interface CreatePackageStandardizerOptions {
  readonly repologyClient: RepologyClient;
  readonly cacheStore?: PackageResolutionCacheStore;
}

const repologyError = (operation: string, target: string, cause: unknown): PackageResolutionError =>
  new PackageResolutionError({
    message:
      cause instanceof Error ? cause.message : `Repology ${operation} failed for '${target}'.`,
    cause,
  });

const invalidResolution = (requested: string, normalized: string, now: Date): PackageResolution => {
  const expiresAt = new Date(now.getTime() + 1000 * 60 * 60);

  return Schema.decodeUnknownSync(packageResolutionSchema)({
    requested,
    normalized,
    status: "invalid",
    source: "override",
    osSupport: emptyOsSupport,
    alternatives: [],
    fetchedAt: toNowIso(now),
    expiresAt: toNowIso(expiresAt),
  });
};

/**
 * Parses cache payloads and returns typed resolutions when payload data is valid.
 */
const parseCachedResolution = (payload: unknown): PackageResolution | null => {
  const parsed = Schema.decodeUnknownResult(packageResolutionSchema)(payload);
  return Result.isSuccess(parsed) ? parsed.success : null;
};

export const createPackageStandardizer = (
  options: CreatePackageStandardizerOptions,
): PackageStandardizer => {
  const writeCache = (cacheKey: string, resolution: PackageResolution) =>
    options.cacheStore === undefined
      ? Effect.void
      : options.cacheStore.setByQuery({
          query: cacheKey,
          payload: resolution,
          expiresAt: new Date(resolution.expiresAt),
        });

  return {
    resolvePackage: Effect.fn("sealant.package.resolve")(function* (input: {
      query: string;
      targetOs?: PackageTargetOs;
    }) {
      const { query, targetOs = defaultPackageTargetOs } = input;
      const requested = query.trim();
      const normalized = normalizePackageQuery(requested);
      const now = new Date();
      const cacheKey = `${targetOs}:${normalized}`;

      if (normalized.length === 0 || !packageQueryPattern.test(normalized)) {
        return invalidResolution(requested.length > 0 ? requested : query, normalized, now);
      }

      // The catalog answers first, never a cached answer: a resolution cached before the catalog
      // knew an id (a Repology answer, with no catalog id) would otherwise stand for 30 days.
      const catalogEntry = catalogByAlias.get(normalized);

      if (catalogEntry !== undefined) {
        return buildCatalogResolution({ requested, normalized, entry: catalogEntry, now });
      }

      if (options.cacheStore !== undefined) {
        const cached = yield* options.cacheStore.getByQuery(cacheKey);

        if (cached !== null && cached.expiresAt.getTime() > now.getTime()) {
          const parsed = parseCachedResolution(cached.payload);

          if (parsed !== null) {
            const cachedResolution: PackageResolution = { ...parsed, source: "cache" };
            return cachedResolution;
          }
        }
      }

      const directProjectEntries = yield* Effect.tryPromise({
        try: () => options.repologyClient.getProject(normalized),
        catch: (cause) => repologyError("getProject", normalized, cause),
      });

      let resolution: PackageResolution;

      if (directProjectEntries.length > 0) {
        resolution = buildRepologyResolution({
          requested,
          normalized,
          selectedProject: normalized,
          entries: directProjectEntries,
          source: "repology",
          now,
        });
      } else {
        const searchResult = yield* Effect.tryPromise({
          try: () => options.repologyClient.searchProjects(normalized, targetOs),
          catch: (cause) => repologyError("searchProjects", normalized, cause),
        });
        const bestProject = bestProjectFromSearch(searchResult, normalized);

        if (bestProject === null) {
          resolution = buildRepologyResolution({
            requested,
            normalized,
            selectedProject: normalized,
            entries: [],
            source: "repology",
            now,
          });
        } else {
          resolution = buildRepologyResolution({
            requested,
            normalized,
            selectedProject: bestProject.projectName,
            entries: bestProject.entries,
            alternatives: bestProject.alternatives,
            source: "repology",
            now,
          });
        }
      }

      yield* writeCache(cacheKey, resolution);

      return resolution;
    }),
  };
};

export const parsePackageResolution = (input: unknown): PackageResolution => {
  return Schema.decodeUnknownSync(packageResolutionSchema)(input);
};
