import { Duration, Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  AccessTokenInternalServerError,
  BoatAccountInternalServerError,
  BoatAccountServiceUnavailableError,
  BudgetExceededError,
  ConnectedAccountInternalServerError,
  ConnectedAccountServiceUnavailableError,
  GitHubInternalServerError,
  GitHubServiceUnavailableError,
  InferenceBudgetExceededError,
  InferenceInternalServerError,
  InferenceUnavailableError,
  isRateLimitedContractError,
  isRetryableContractError,
  isTransientContractError,
  PackagesBadGatewayError,
  PackagesInternalServerError,
  ProfileInternalServerError,
  RegistriesBadGatewayError,
  ResourceDomainInternalServerError,
  RunBadRequestError,
  RunInternalServerError,
  RunNotFoundError,
  SessionBadGatewayError,
  SessionConflictError,
  SessionInternalServerError,
  SshKeyInternalServerError,
  SshKeyServiceUnavailableError,
  SystemInternalServerError,
  UserInternalServerError,
  WorkspaceBadGatewayError,
  WorkspaceBadRequestError,
  WorkspaceInternalServerError,
  WorkspaceNotFoundError,
  WorkspaceServiceUnavailableError,
} from "../index.js";

describe("contract error retryability markers", () => {
  it("marks transient 5xx contract errors as retryable without altering their wire JSON", () => {
    const transient = [
      new AccessTokenInternalServerError({ message: "boom" }),
      new BoatAccountServiceUnavailableError({ message: "boom" }),
      new BoatAccountInternalServerError({ message: "boom" }),
      new ConnectedAccountServiceUnavailableError({ message: "boom" }),
      new ConnectedAccountInternalServerError({ message: "boom" }),
      new GitHubServiceUnavailableError({ message: "boom" }),
      new GitHubInternalServerError({ message: "boom" }),
      new InferenceUnavailableError({ message: "boom" }),
      new InferenceInternalServerError({ message: "boom" }),
      new PackagesBadGatewayError({ message: "boom" }),
      new PackagesInternalServerError({ message: "boom" }),
      new ProfileInternalServerError({ message: "boom" }),
      new RegistriesBadGatewayError({ message: "boom" }),
      new ResourceDomainInternalServerError({ message: "boom" }),
      new RunInternalServerError({ message: "boom" }),
      new SessionBadGatewayError({ message: "boom" }),
      new SessionInternalServerError({ message: "boom" }),
      new SshKeyServiceUnavailableError({ message: "boom" }),
      new SshKeyInternalServerError({ message: "boom" }),
      new SystemInternalServerError({ message: "boom" }),
      new UserInternalServerError({ message: "boom" }),
      new WorkspaceBadGatewayError({ message: "boom" }),
      new WorkspaceServiceUnavailableError({ message: "boom" }),
      new WorkspaceInternalServerError({ message: "boom" }),
    ];

    for (const error of transient) {
      expect(error.isRetryable).toBe(true);
      expect(isTransientContractError(error)).toBe(true);
      expect(isRetryableContractError(error)).toBe(true);
      expect(isRateLimitedContractError(error)).toBe(false);
      // Prototype getter must not leak into wire keys.
      expect(Object.keys(error)).not.toContain("isRetryable");
    }

    const encoded = Schema.encodeSync(WorkspaceInternalServerError)(
      new WorkspaceInternalServerError({ message: "down" }),
    );
    expect(encoded).toEqual({ _tag: "WorkspaceInternalServerError", message: "down" });
  });

  it("keeps permanent 4xx errors and coded WorkspaceServiceUnavailableError refusals non-retryable", () => {
    const permanent = [
      new WorkspaceNotFoundError({ message: "missing" }),
      new WorkspaceBadRequestError({ message: "bad" }),
      new WorkspaceServiceUnavailableError({
        message: "No runtime adapter",
        code: "unsupported-runtime",
      }),
      new RunNotFoundError({ message: "missing" }),
      new RunBadRequestError({ message: "bad" }),
      new SessionConflictError({ message: "busy" }),
    ];

    for (const error of permanent) {
      expect(isTransientContractError(error)).toBe(false);
      expect(isRateLimitedContractError(error)).toBe(false);
      expect(isRetryableContractError(error)).toBe(false);
    }
  });

  it("distinguishes rate-limited 429 budget errors from transient 5xx errors", () => {
    const budget = new BudgetExceededError({
      message: "slow down",
      budget: "owner",
      limit: 10,
      retryAfterSeconds: 12,
    });
    const inferenceBudget = new InferenceBudgetExceededError({
      message: "slow down",
      budget: "owner",
      limit: 10,
      retryAfterSeconds: 5,
    });

    for (const error of [budget, inferenceBudget]) {
      expect(error.isRetryable).toBe(true);
      expect(Duration.toSeconds(error.retryAfter)).toBe(error.retryAfterSeconds);
      expect(isTransientContractError(error)).toBe(false);
      expect(isRateLimitedContractError(error)).toBe(true);
      expect(isRetryableContractError(error)).toBe(true);
      expect(Object.keys(error)).not.toContain("isRetryable");
      expect(Object.keys(error)).not.toContain("retryAfter");
    }
  });
});
