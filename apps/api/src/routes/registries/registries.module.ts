import {
  RegistriesBadGatewayError,
  RegistriesNotFoundError,
  type RegistryManifestQuery,
  type RegistryManifestResponse,
  type RegistryPing,
  type RegistrySummary,
  type RegistryTagsQuery,
  type RegistryTagsResponse,
  type RegistryExtensionsResponse,
} from "@sealant/api-contracts";
import type { AppEnv } from "@sealant/validators/env";
import { splitUrlUserinfo, urlForDisplay } from "@sealant/validators/url-for-display";
import { RegistryClientHttpError } from "@sealant/workspaces";
import { Effect } from "effect";

import { ApiEnv } from "../../config/service.js";
import { RegistryClientService } from "../../services/control-plane-capabilities/service.js";

const toErrorMessage = (error: unknown, fallback: string): string => {
  return error instanceof Error ? error.message : fallback;
};

const ensureRegistry = (registryId: string) =>
  Effect.flatMap(ApiEnv, (env) =>
    registryId === env.REGISTRY_NAME
      ? Effect.void
      : Effect.fail(
          new RegistriesNotFoundError({
            message: `Unknown registry: ${registryId}`,
          }),
        ),
  );

const mapRegistryFailure = (error: unknown) => {
  if (error instanceof RegistryClientHttpError) {
    return new RegistriesBadGatewayError({
      message: `Registry request failed with status ${error.status}.`,
    });
  }

  return new RegistriesBadGatewayError({
    message: toErrorMessage(error, "Registry request failed."),
  });
};

const withRegistryFailure = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  return effect.pipe(Effect.mapError(mapRegistryFailure));
};

/**
 * Whether the registry client sends a Basic credential: an explicit username and password, or the
 * `user:password@` of the base URL, which the client sends the same way (ZotRegistryClient).
 */
const registrySendsBasicAuth = (env: AppEnv): boolean =>
  env.REGISTRY_USERNAME !== undefined ||
  (env.REGISTRY_BASE_URL !== undefined &&
    splitUrlUserinfo(env.REGISTRY_BASE_URL).username !== undefined);

export const getRegistry = Effect.fn("sealant.registry.get")(function* (registryId: string) {
  const env = yield* ApiEnv;
  yield* ensureRegistry(registryId);

  // No registry configured = the local Docker Engine store: images are tagged, not pushed.
  return {
    name: env.REGISTRY_NAME,
    baseUrl: env.REGISTRY_BASE_URL === undefined ? "" : urlForDisplay(env.REGISTRY_BASE_URL),
    pushRegistry: env.REGISTRY_PUSH_REGISTRY ?? "docker-engine",
    hasBasicAuth: registrySendsBasicAuth(env),
  } satisfies RegistrySummary;
});

export const pingRegistry = Effect.fn("sealant.registry.ping")(function* (registryId: string) {
  const env = yield* ApiEnv;
  const registryClient = yield* RegistryClientService;
  yield* ensureRegistry(registryId);
  yield* withRegistryFailure(
    Effect.tryPromise({
      try: () => registryClient.ping(),
      catch: mapRegistryFailure,
    }),
  );

  return {
    name: env.REGISTRY_NAME,
    reachable: true,
  } satisfies RegistryPing;
});

export const listRegistryExtensions = Effect.fn("sealant.registry.list_extensions")(function* (
  registryId: string,
) {
  const registryClient = yield* RegistryClientService;
  yield* ensureRegistry(registryId);

  const extensions = yield* withRegistryFailure(
    Effect.tryPromise({
      try: () => registryClient.discoverExtensions(),
      catch: mapRegistryFailure,
    }),
  );

  return {
    extensions,
  } satisfies RegistryExtensionsResponse;
});

export const listRegistryTags = Effect.fn("sealant.registry.list_tags")(function* (input: {
  readonly registryId: string;
  readonly query: RegistryTagsQuery;
}) {
  const registryClient = yield* RegistryClientService;
  yield* ensureRegistry(input.registryId);

  const tags = yield* withRegistryFailure(
    Effect.tryPromise({
      try: () => registryClient.listTags(input.query.repository),
      catch: mapRegistryFailure,
    }),
  );

  return {
    repository: input.query.repository,
    tags,
  } satisfies RegistryTagsResponse;
});

export const getRegistryManifest = Effect.fn("sealant.registry.get_manifest")(function* (input: {
  readonly registryId: string;
  readonly query: RegistryManifestQuery;
}) {
  const registryClient = yield* RegistryClientService;
  yield* ensureRegistry(input.registryId);

  const manifest = yield* withRegistryFailure(
    Effect.tryPromise({
      try: () => registryClient.getManifest(input.query.repository, input.query.reference),
      catch: mapRegistryFailure,
    }),
  );

  if (manifest === null) {
    return yield* new RegistriesNotFoundError({
      message: `Manifest not found for ${input.query.repository}:${input.query.reference}`,
    });
  }

  return {
    repository: input.query.repository,
    reference: input.query.reference,
    ...(manifest.digest === undefined ? {} : { digest: manifest.digest }),
    contentType: manifest.contentType,
    manifest: manifest.body,
  } satisfies RegistryManifestResponse;
});
