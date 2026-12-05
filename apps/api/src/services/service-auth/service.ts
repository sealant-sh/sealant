/**
 * How this API authenticates its callers, resolved once from its settings: the deployment's
 * service principals (`SEALANT_SERVICE_KEYS`) and whether the control plane is closed, open in
 * development (`SEALANT_ALLOW_OPEN_API`) or refused (`resolveAuthPosture`).
 */
import { Context } from "effect";

import type { AuthPosture, ServicePrincipals } from "../service-principals.js";

export interface ServiceAuthShape {
  readonly principals: ServicePrincipals;
  readonly posture: AuthPosture;
}

export class ServiceAuth extends Context.Service<ServiceAuth, ServiceAuthShape>()(
  "@sealant/api/services/service-auth/ServiceAuth",
) {}
