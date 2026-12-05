import { type BoatTunnelStoreError } from "@sealant/db";
import { type BoatTunnelBinding } from "@sealant/validators";
import { Context, Effect, Redacted, Schema } from "effect";

/** Safe errors never include plaintext, ciphertext or parser diagnostics. */
export class BoatTunnelCredentialsError extends Schema.TaggedError<BoatTunnelCredentialsError>()(
  "BoatTunnelCredentialsError",
  { code: Schema.Literals(["keys-unavailable", "seal-context-mismatch"]) },
) {
  override get message(): string {
    return `Boat tunnel credentials: ${this.code}`;
  }
}

/** Only the gateway/guest I/O owners may unwrap their respective private key. */
export interface BoatTunnelCredentials {
  readonly binding: BoatTunnelBinding;
  readonly reservationId: string;
  readonly listenPort: number;
  readonly gateway: { readonly publicKey: string; readonly privateKey: Redacted.Redacted };
  readonly guest: { readonly publicKey: string; readonly privateKey: Redacted.Redacted };
}

/** Preparation persists custody before exposing keys. It does not configure a peer or authorize admission. */
export interface BoatTunnelCredentialsService {
  readonly prepare: (
    binding: BoatTunnelBinding,
  ) => Effect.Effect<BoatTunnelCredentials, BoatTunnelStoreError | BoatTunnelCredentialsError>;
}

/** Stable per-execution WireGuard material and host UDP reservation. */
export class BoatTunnelCredentialsOwner extends Context.Service<
  BoatTunnelCredentialsOwner,
  BoatTunnelCredentialsService
>()("@sealant/workspaces/runtime/boat/tunnel-credentials/BoatTunnelCredentialsOwner") {}
