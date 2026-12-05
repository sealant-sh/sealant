import { Schema } from "effect";

import { StrictStruct, TrimmedNonEmpty } from "../schema.js";

export const workspaceBuildJobRequestedMessageKind = "workspace-build-job.requested" as const;

export const workspaceBuildJobRequestedMessageSchema = StrictStruct({
  kind: Schema.Literal(workspaceBuildJobRequestedMessageKind),
  jobId: TrimmedNonEmpty,
});

export type WorkspaceBuildJobRequestedMessage = typeof workspaceBuildJobRequestedMessageSchema.Type;

export const parseWorkspaceBuildJobRequestedMessage = (
  input: unknown,
): WorkspaceBuildJobRequestedMessage => {
  return Schema.decodeUnknownSync(workspaceBuildJobRequestedMessageSchema)(input);
};
