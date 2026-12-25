/**
 * The environment a child process (`docker`, a provider CLI) starts with.
 *
 * A child inherits its parent's environment: its `PATH`, `HOME`, locale and proxy settings. When a
 * call must change some of it (`DOCKER_HOST`, a provider's login variables), it passes the whole
 * environment on with those changes. That is the one place sealant's server code reads
 * `process.env`, and it reads it to hand on, never as its own settings: those come through Effect
 * `Config`.
 */
export const childProcessEnv = (changes: {
  /** Variables to set or replace. */
  readonly set?: Readonly<Record<string, string>>;
  /** Variables the child must not see. */
  readonly remove?: ReadonlyArray<string>;
}): Record<string, string | undefined> => {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of changes.remove ?? []) delete env[name];
  return { ...env, ...changes.set };
};

/**
 * The variables of this process's environment that `keep` admits, for a child that must start from
 * nothing but the host's own settings (a provider CLI that must not see the API's secrets).
 */
export const inheritedProcessEnv = (keep: (name: string) => boolean): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && keep(name)) env[name] = value;
  }
  return env;
};
