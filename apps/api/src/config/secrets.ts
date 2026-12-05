import { Redacted } from "effect";

/** A secret setting's value where a call needs the text itself (a key, a header, a URL). */
export const revealed = (secret: Redacted.Redacted<string> | undefined): string | undefined =>
  secret === undefined ? undefined : Redacted.value(secret);
