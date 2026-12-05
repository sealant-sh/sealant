import { Context, type Option } from "effect";

import type { BoatImageRetention, StackCall } from "../shared.js";

/** What one Boat image retention pass did in one account. */
export interface BoatImageReaperReport {
  readonly accountId: string;
  readonly removed: number;
  readonly kept: number;
  readonly obligations: readonly { readonly id: string; readonly code: string }[];
}

/** The removal of saved Boat images no workspace can use any more. */
export interface BoatImageReaperService {
  /**
   * One Boat image retention pass: in the install's own account and every stored account not
   * being removed (a removal deletes every image of its account itself), each saved image no
   * workspace can use any more is removed.
   */
  readonly reapImages: (policy: BoatImageRetention) => StackCall<readonly BoatImageReaperReport[]>;
}

/** Only a worker that builds images has one: none on any other, and where Boat is off. */
export class BoatImageReaper extends Context.Service<
  BoatImageReaper,
  Option.Option<BoatImageReaperService>
>()("@sealant/worker/workers/boat/image-reaper/BoatImageReaper") {}
