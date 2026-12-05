import {
  createBetterAuthDatabaseClientFromEnv,
  schema,
  type BetterAuthDatabaseClient,
} from "@sealant/db";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { tanstackStartCookies } from "better-auth/tanstack-start";

import { parseAuthEnv, type AuthEnv } from "./runtime-env.js";

export interface CreateSealantAuthOptions {
  // This is intentionally promise-based Drizzle for Better Auth compatibility.
  readonly databaseClient?: BetterAuthDatabaseClient;
  readonly env?: AuthEnv;
}

let migrationsPromise: Promise<void> | undefined;

const ensureDatabaseReady = (env: AuthEnv) => {
  if (env.NODE_ENV === "production") {
    return Promise.resolve();
  }

  // Auth startup does not run migrations directly.
  // Local/dev flows should apply migrations via `pnpm db:migrate` before boot.
  migrationsPromise ??= Promise.resolve();
  return migrationsPromise;
};

const createDatabaseFromEnv = (): BetterAuthDatabaseClient =>
  createBetterAuthDatabaseClientFromEnv();

const toTrustedOrigins = (env: AuthEnv): Array<string> => {
  const trustedOrigins = new Set(env.BETTER_AUTH_TRUSTED_ORIGINS);

  if (env.BETTER_AUTH_URL !== undefined) {
    trustedOrigins.add(new URL(env.BETTER_AUTH_URL).origin);
  }

  return [...trustedOrigins];
};

export const createSealantAuth = async (options: CreateSealantAuthOptions = {}) => {
  // The web app's own environment, read here when auth is built (the web app is no Effect program).
  const resolvedEnv = options.env ?? parseAuthEnv(process.env);

  if (options.databaseClient === undefined) {
    await ensureDatabaseReady(resolvedEnv);
  }

  const resolvedDatabaseClient = options.databaseClient ?? createDatabaseFromEnv();
  const trustedOrigins = toTrustedOrigins(resolvedEnv);

  return betterAuth({
    appName: resolvedEnv.BETTER_AUTH_APP_NAME,
    ...(resolvedEnv.BETTER_AUTH_SECRET === undefined
      ? {}
      : {
          secret: resolvedEnv.BETTER_AUTH_SECRET,
        }),
    ...(resolvedEnv.BETTER_AUTH_URL === undefined
      ? {}
      : {
          baseURL: resolvedEnv.BETTER_AUTH_URL,
        }),
    ...(trustedOrigins.length === 0
      ? {}
      : {
          trustedOrigins,
        }),
    database: drizzleAdapter(resolvedDatabaseClient, {
      provider: "pg",
      schema,
    }),
    emailAndPassword: {
      enabled: true,
    },
    session: {
      cookieCache: {
        enabled: true,
        maxAge: 5 * 60,
      },
      expiresIn: 7 * 24 * 60 * 60,
      updateAge: 24 * 60 * 60,
    },
    advanced: {
      // Secure cookies must track the scheme users actually hit, not NODE_ENV: the packaged
      // self-host runs production builds over plain-http localhost, where Secure cookies would
      // break sign-in.
      useSecureCookies:
        resolvedEnv.BETTER_AUTH_URL === undefined
          ? resolvedEnv.NODE_ENV === "production"
          : resolvedEnv.BETTER_AUTH_URL.startsWith("https:"),
    },
    plugins: [tanstackStartCookies()],
  });
};

export type SealantAuth = Awaited<ReturnType<typeof createSealantAuth>>;

let authPromise: Promise<SealantAuth> | undefined;

export const getSealantAuth = (options: CreateSealantAuthOptions = {}) => {
  if (options.databaseClient !== undefined || options.env !== undefined) {
    return createSealantAuth(options);
  }

  authPromise ??= createSealantAuth();
  return authPromise;
};
