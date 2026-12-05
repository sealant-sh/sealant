import { Schema, SchemaGetter, SchemaIssue } from "effect";

/**
 * Small Effect `Schema` building blocks every sealant contract shares.
 *
 * Effect `Schema.Struct` drops keys it does not declare. A contract that must refuse them (a
 * workspace blueprint, an agent's reply) is a {@link StrictStruct}: the same fields, but an
 * undeclared key fails the decode with "Unexpected key" at that key's path.
 */

/** Text, trimmed, that is not empty once trimmed. */
export const TrimmedNonEmpty = Schema.Trim.check(Schema.isMinLength(1));

/** Text that is not empty, as given. */
export const NonEmpty = Schema.String.check(Schema.isMinLength(1));

const DATE =
  "(?:(?:\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|(?:02)-(?:0[1-9]|1\\d|2[0-8])))";
const TIME = "(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d(?:\\.\\d+)?";
const ISO_DATE_TIME = new RegExp(`^${DATE}T${TIME}Z$`);
const ISO_DATE_TIME_WITH_OFFSET = new RegExp(
  `^${DATE}T${TIME}(?:Z|[+-](?:[01]\\d|2[0-3]):[0-5]\\d)$`,
);

/** An ISO 8601 date and time in UTC, with seconds: `2026-12-05T09:30:00Z`, `...:00.123Z`. */
export const IsoDateTime = Schema.String.check(
  Schema.isPattern(ISO_DATE_TIME, { message: "Invalid ISO datetime" }),
);

/** An ISO 8601 date and time in UTC or with a `+hh:mm` offset. */
export const IsoDateTimeWithOffset = Schema.String.check(
  Schema.isPattern(ISO_DATE_TIME_WITH_OFFSET, { message: "Invalid ISO datetime" }),
);

/** A UUID of any RFC 9562 version, or the nil or max UUID. */
export const Uuid = Schema.String.check(
  Schema.isPattern(
    /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/,
    { message: "Invalid UUID" },
  ),
);

/** An absolute URL, trimmed. */
export const Url = Schema.Trim.check(
  Schema.makeFilter((value) => URL.canParse(value) || "Invalid URL"),
);

/**
 * A number read from any input the way `Number(input)` reads it, so a query string's `"25"` is 25.
 * What it reads must still be a finite number.
 */
export const CoercedNumber = Schema.Unknown.pipe(
  Schema.decodeTo(Schema.Finite, {
    decode: SchemaGetter.transform((input: unknown) => Number(input)),
    encode: SchemaGetter.transform((value: number): unknown => value),
  }),
);

/** A dotted-quad IPv4 address. */
export const Ipv4 = Schema.String.check(
  Schema.isPattern(
    /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])$/,
    { message: "Invalid IPv4 address" },
  ),
);

/**
 * A struct that refuses keys it does not declare.
 *
 * Effect 4.0 has no per-schema `onExcessProperty`, so the refusal is a check on the encoded value,
 * read with every key it has, before the struct decodes it. The result keeps `fields`, so a related contract spreads them
 * (`StrictStruct({ ...Base.fields, extra })`) the way it would with a plain struct.
 */
export interface StrictStruct<Fields extends Schema.Struct.Fields> extends Schema.decodeTo<
  Schema.Struct<Fields>,
  Schema.declare<Schema.Struct<Fields>["Encoded"]>
> {
  readonly Rebuild: StrictStruct<Fields>;
  readonly fields: Fields;
}

export const StrictStruct = <const Fields extends Schema.Struct.Fields>(
  fields: Fields,
): StrictStruct<Fields> => {
  const known = new Set(Object.keys(fields));
  const to = Schema.Struct(fields);
  // The encoded struct, keeping every other key, so the check below sees them. Its declared
  // fields stay visible, so a union of strict structs still picks its member by a literal field.
  const encoded = Schema.Struct(
    Object.fromEntries(
      Object.entries(fields).map(([key, field]) => [key, Schema.toEncoded(field)]),
    ),
  );
  const from = Schema.StructWithRest(encoded, [Schema.Record(Schema.String, Schema.Unknown)]).check(
    Schema.makeFilter((value) =>
      Object.keys(value)
        .filter((key) => !known.has(key))
        .map((key) => ({ path: [key], issue: "Unexpected key" })),
    ),
  );
  // Built with `fields` among its rebuild options, so `.check` and `.annotate` keep them.
  return Schema.make<StrictStruct<Fields>>(from.pipe(Schema.decodeTo(to)).ast, {
    from,
    to,
    fields,
  });
};

/** One refusal from a decode: where in the input it is, and what is wrong there. */
export interface SchemaIssueEntry {
  readonly path: ReadonlyArray<PropertyKey>;
  readonly message: string;
}

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();

/** Every refusal a failed decode carries, each with its path and message. */
export const schemaIssues = (error: Schema.SchemaError): ReadonlyArray<SchemaIssueEntry> =>
  formatIssues(error.issue).issues.map((issue) => ({
    path: (issue.path ?? []).map((segment) =>
      typeof segment === "object" ? segment.key : segment,
    ),
    message: issue.message,
  }));

/** The first refusal's message, for a one-line answer. */
export const firstIssueMessage = (error: Schema.SchemaError): string | undefined =>
  schemaIssues(error)[0]?.message;
