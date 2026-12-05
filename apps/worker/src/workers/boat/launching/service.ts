import type {
  BoatAccountRouterAdapter,
  boatAccountCatalog,
  boatAccountControl,
} from "@sealant/workspaces";
import { Context, type Option } from "effect";

import type { StackCall } from "../shared.js";

/** What this worker launches and ends for Boat, and what it tells the API it can do. */
export interface BoatLaunchingService {
  /** The Boat runtime this worker registers; none where it does not launch Boat workspaces. */
  readonly registration:
    | {
        readonly kind: "boat-native";
        readonly adapter: BoatAccountRouterAdapter;
        readonly artifacts: ReturnType<typeof boatAccountCatalog>;
      }
    | undefined;
  /** The adapter for the shared stop, exit and recovery paths, launching or not. */
  readonly lifecycle: BoatAccountRouterAdapter | undefined;
  /** Control material for any run, routed to the account it was created under. */
  readonly control: ReturnType<typeof boatAccountControl> | undefined;
  /**
   * What this worker does for Boat, as the API reads it (`boat_launch_reports`): whether it
   * launches Boat workspaces, in the install's own account too, and with the resource gateway.
   */
  readonly launchReport: {
    readonly launches: boolean;
    readonly defaultAccount: boolean;
    readonly resourceGateway: boolean;
  };
  /** Writes this worker's launch report (`launchReport`), stamped by the database's clock. */
  readonly reportLaunch: (worker: string, observedAt?: Date) => StackCall<void>;
}

/** None where Boat is off for this worker. */
export class BoatLaunching extends Context.Service<
  BoatLaunching,
  Option.Option<BoatLaunchingService>
>()("@sealant/worker/workers/boat/launching/BoatLaunching") {}
