/**
 * Docker CLI failures, read by what they say: the adapter's error shape and the answers it treats as facts.
 */

export const createAdapterError = (code: string, message: string): Error & { code: string } =>
  Object.assign(new Error(message), { code });

// `docker rm -f` / `docker inspect` against a missing container fail with "No such container"
// (or "No such object", depending on the CLI path) on stderr, surfaced in the execFile error
// message and `.stderr`. That is the one failure `stop` treats as success — the container is
// already gone. `stop` double-checks structurally (a follow-up inspect) before failing, so this
// prose match is a fast path, not the load-bearing mechanism.
export const isNoSuchContainerError = (error: unknown): boolean => {
  if (!(error instanceof Error)) {
    return false;
  }
  const stderr = "stderr" in error ? error.stderr : undefined;
  const text = typeof stderr === "string" ? `${error.message}\n${stderr}` : error.message;
  return /no such (container|object)/i.test(text);
};

// `docker image inspect` of an image this host does not have: "No such image" (or "No such
// object", depending on the CLI path).
export const isNoSuchImageError = (error: unknown): boolean => {
  if (!(error instanceof Error)) {
    return false;
  }
  const stderr = "stderr" in error ? error.stderr : undefined;
  const text = typeof stderr === "string" ? `${error.message}\n${stderr}` : error.message;
  return /no such (image|object)/i.test(text);
};

// `docker network rm` / `docker network inspect` against a missing network: "network X not found"
// (the daemon) or "No such network: X" (the CLI).
export const isNoSuchNetworkError = (error: unknown): boolean => {
  if (!(error instanceof Error)) {
    return false;
  }
  const stderr = "stderr" in error ? error.stderr : undefined;
  const text = typeof stderr === "string" ? `${error.message}\n${stderr}` : error.message;
  return /no such network|network \S+ not found/i.test(text);
};

/** The Docker CLI relayed the daemon's own error answer (the request was answered, not lost). */
export const isDaemonErrorResponse = (error: unknown): boolean => {
  if (!(error instanceof Error)) {
    return false;
  }
  const stderr = "stderr" in error ? error.stderr : undefined;
  const text = typeof stderr === "string" ? `${error.message}\n${stderr}` : error.message;
  return /error response from daemon/i.test(text);
};

/**
 * `docker rm` refused because another removal of the same container is under way (a planned stop
 * and the exit reconciler removing the same ended container): not a failure of the stop, which
 * waits for that removal instead.
 */
export const isRemovalInProgressError = (error: unknown): boolean => {
  if (!(error instanceof Error)) {
    return false;
  }
  const stderr = "stderr" in error ? error.stderr : undefined;
  const text = typeof stderr === "string" ? `${error.message}\n${stderr}` : error.message;
  return /removal of container .* is already in progress/i.test(text);
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** A failed `docker kill` in words: its message, or what it rejected with. */
export const describeKillFailure = (failure: unknown): string => {
  if (failure instanceof Error) return failure.message;
  if (typeof failure === "string") return failure;
  return JSON.stringify(failure) ?? "unknown failure";
};
