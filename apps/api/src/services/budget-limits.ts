import { Effect } from "effect";

import { ApiEnv, type ApiSettings } from "../config/service.js";
import { makeRateWindow, type BudgetLimits } from "./budgets.js";

type BudgetSetting =
  | "SEALANT_BUDGET_PRINCIPAL_REQUESTS_PER_MINUTE"
  | "SEALANT_BUDGET_SERVICE_OWNER_REQUESTS_PER_MINUTE"
  | "SEALANT_BUDGET_SERVICE_UNOWNED_REQUESTS_PER_MINUTE"
  | "SEALANT_BUDGET_OWNER_LAUNCHES_PER_MINUTE"
  | "SEALANT_BUDGET_OWNER_LIVE_WORKSPACES"
  | "SEALANT_BUDGET_OWNER_ACTIVE_RUNS"
  | "SEALANT_BUDGET_OWNER_INFERENCE_TOKENS_PER_DAY";

/** The budgets the API's settings name (CORE-04). */
export const budgetLimitsOf = (env: Pick<ApiSettings, BudgetSetting>): BudgetLimits => ({
  principalRequestsPerMinute: env.SEALANT_BUDGET_PRINCIPAL_REQUESTS_PER_MINUTE,
  serviceOwnerRequestsPerMinute: env.SEALANT_BUDGET_SERVICE_OWNER_REQUESTS_PER_MINUTE,
  serviceUnownedRequestsPerMinute: env.SEALANT_BUDGET_SERVICE_UNOWNED_REQUESTS_PER_MINUTE,
  ownerLaunchesPerMinute: env.SEALANT_BUDGET_OWNER_LAUNCHES_PER_MINUTE,
  ownerLiveWorkspaces: env.SEALANT_BUDGET_OWNER_LIVE_WORKSPACES,
  ownerActiveRuns: env.SEALANT_BUDGET_OWNER_ACTIVE_RUNS,
  ownerInferenceTokensPerDay: env.SEALANT_BUDGET_OWNER_INFERENCE_TOKENS_PER_DAY,
});

/** This process's budgets, from its settings. */
export const budgetLimits: Effect.Effect<BudgetLimits, never, ApiEnv> = Effect.map(
  ApiEnv,
  budgetLimitsOf,
);

/** One window of launches per owner, shared by every route that starts work. */
export const ownerLaunchWindow = makeRateWindow();
