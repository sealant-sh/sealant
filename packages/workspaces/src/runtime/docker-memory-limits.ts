/** Moved to `@sealant/sdk/host-vm` (`memory-limits.ts`), which a paired computer's host VM runtime shares. */
export {
  AUTO_DOCKER_MEMORY_POLICY,
  autoDockerMemoryLimits,
  dockerMemoryArgs,
  type DockerMemoryLimits,
  type DockerMemoryPolicy,
  dockerMemoryPolicyNeedsHost,
  type DockerMemorySetting,
  formatMemoryBytes,
  parseDockerHostMemory,
  parseDockerMemoryPolicy,
  parseDockerMemorySetting,
  resolveDockerMemoryLimits,
  WORKSPACE_OOM_SCORE_ADJ,
} from "@sealant/sdk/host-vm/memory-limits";
