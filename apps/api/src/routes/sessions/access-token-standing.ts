/**
 * How long a connection admitted on a user access token stays open: the attach socket and the
 * output stream check the token once, at admission, and then hold for as long as the session runs.
 * `untilTokenLapses` answers once the token no longer stands, so the connection can end then:
 *
 * - at its `expiresAt`, on the clock;
 * - at its revocation, on the `access_token.revoked` event the database sends to every API
 *   process (migration `access_token_revoked_event`);
 * - at the next standing recheck, read from the database every `AccessTokenRecheckEvery` and on
 *   every `listen-resumed` or `lagged`, in case the event was lost while the bus was not
 *   listening or this connection's subscription fell behind it.
 *
 * A recheck that cannot read the token leaves the connection open and logs: a database outage
 * must not drop every terminal. Connections admitted on a service key or the open API hold no
 * token and are never watched.
 */
import { AccessTokenRepo, ControlPlaneEventBus } from "@sealant/db";
import { Clock, Context, Duration, Effect, Option, Stream } from "effect";

/** The token a connection was admitted on, as the admission read it. */
export interface AdmittedToken {
  readonly id: string;
  readonly expiresAt: Date | null;
}

export type TokenLapse = "revoked" | "expired";

/** How often an open connection's token is read again, in case its revocation event was lost. */
export const AccessTokenRecheckEvery = Context.Reference<Duration.Input>(
  "@sealant/api/routes/sessions/access-token-standing/AccessTokenRecheckEvery",
  { defaultValue: () => "30 seconds" },
);

/** Why the token no longer stands, read from the database now; none while it still does. */
const lapseNow = Effect.fnUntraced(function* (tokenId: string) {
  const tokens = yield* AccessTokenRepo;
  const now = yield* Clock.currentTimeMillis;
  return yield* tokens.getTokenById(tokenId).pipe(
    Effect.map((token): Option.Option<TokenLapse> => {
      if (token === undefined || token.revokedAt !== null) return Option.some("revoked");
      if (token.expiresAt !== null && token.expiresAt.getTime() <= now) {
        return Option.some("expired");
      }
      return Option.none();
    }),
    Effect.catch((error) =>
      Effect.logWarning("could not recheck an open connection's access token").pipe(
        Effect.annotateLogs({ tokenId, error: error.message }),
        Effect.as(Option.none<TokenLapse>()),
      ),
    ),
  );
});

/** Succeeds once `token` is revoked or expired; never, while it stands. */
export const untilTokenLapses = (
  token: AdmittedToken,
): Effect.Effect<TokenLapse, never, AccessTokenRepo | ControlPlaneEventBus> =>
  Effect.scoped(
    Effect.gen(function* () {
      const bus = yield* ControlPlaneEventBus;
      const every = yield* AccessTokenRecheckEvery;
      const events = yield* bus.subscribe;

      const expiresAt = token.expiresAt;
      const expiry =
        expiresAt === null
          ? Effect.never
          : Effect.flatMap(Clock.currentTimeMillis, (now) =>
              Effect.as(
                Effect.sleep(Duration.millis(Math.max(0, expiresAt.getTime() - now))),
                "expired" as const,
              ),
            );

      const signals = Stream.merge(
        events.pipe(
          Stream.filter(
            (event) =>
              (event.type === "access_token.revoked" && event.tokenId === token.id) ||
              // Either says a revocation may have been missed: read the token again.
              (event.type === "resync" &&
                (event.reason === "listen-resumed" || event.reason === "lagged")),
          ),
          Stream.map((event) => event.type === "access_token.revoked"),
        ),
        Stream.tick(every).pipe(
          Stream.drop(1),
          Stream.map(() => false),
        ),
      );
      const revoked = signals.pipe(
        Stream.mapEffect((announced) =>
          announced ? Effect.succeed(Option.some<TokenLapse>("revoked")) : lapseNow(token.id),
        ),
        Stream.filter(Option.isSome),
        Stream.map((lapse) => lapse.value),
        Stream.runHead,
        // The signals never end, so the head is always there.
        Effect.map(Option.getOrElse((): TokenLapse => "revoked")),
      );

      return yield* Effect.raceFirst(expiry, revoked);
    }),
  );

/** What a client is told when its connection ends because its token lapsed. */
export const lapseMessage = (lapse: TokenLapse): string =>
  lapse === "revoked" ? "The access token was revoked." : "The access token has expired.";
