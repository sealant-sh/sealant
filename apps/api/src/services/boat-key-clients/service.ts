import type {
  BoatKeyCheckClient,
  BoatKeyProofClient,
  BoatResult,
  BoatSecret,
  HttpBoatApi,
} from "@sealant/workspaces";
import { Context } from "effect";

/** The reads the API asks of Boat with a key: its check, and what a rotation must still see. */
export type BoatKeyClient = BoatKeyCheckClient &
  BoatKeyProofClient &
  Pick<HttpBoatApi, "get" | "getSnapshot">;

/**
 * How the API opens a Boat key into a client, naming the organization it bills when the account
 * names one: Boat's real API (`layer.ts`), provided by the API's root; a test's fake.
 */
export class BoatKeyClients extends Context.Service<
  BoatKeyClients,
  (
    credential: BoatSecret,
    options?: { readonly organization?: string },
  ) => BoatResult<BoatKeyClient>
>()("@sealant/api/services/boat-key-clients/BoatKeyClients") {}
