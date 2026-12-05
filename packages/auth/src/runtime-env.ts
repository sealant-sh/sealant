/**
 * The web app's auth settings. The web app is no Effect program, so it decodes its own environment
 * when it builds auth (`createSealantAuth`), never when this module is imported.
 */
export { authEnvSchema, parseAuthEnv, type AuthEnv } from "@sealant/validators/env";
