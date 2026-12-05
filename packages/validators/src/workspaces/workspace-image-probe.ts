import { Schema } from "effect";

/**
 * What the image probe found inside a built workspace image: whether it can run one Linux user per
 * person (Mend's ADR 0016). The image writes it to `/etc/sealant/image-probe.json` in its last
 * filesystem step; the builder that can read it back records it on the build. Facts only: the
 * verdict is derived from them (`imagePersonLayoutSupport` in `@sealant/workspaces`), and runtime
 * facts such as ACL support on `/workspace` are not in it.
 */
export const workspaceImageProbeSchema = Schema.Struct({
  version: Schema.Literal(1),
  tools: Schema.Struct({
    sudo: Schema.Boolean,
    /** `sudo` carries its setuid bit (the nix store cannot hold one). */
    sudoSetuid: Schema.Boolean,
    useradd: Schema.Boolean,
    groupadd: Schema.Boolean,
    setfacl: Schema.Boolean,
    getfacl: Schema.Boolean,
    setpriv: Schema.Boolean,
    /** Absent from images probed before it was recorded: unknown. */
    flock: Schema.optional(Schema.Boolean),
  }),
  /** `/etc/sudoers.d/mend` exists: the `mend` group's passwordless rule. */
  sudoersMend: Schema.Boolean,
  /** `/etc/sudoers` reads `/etc/sudoers.d`, so a rule can be added there. */
  sudoersIncludesDir: Schema.Boolean,
  /**
   * The probe ran under `no_new_privs`, where `sudo` cannot raise a person's privileges. Always
   * false at build; a probe run at prepare sees the runtime's (Kubernetes pods set it).
   */
  noNewPrivileges: Schema.Boolean,
  /** `/etc/passwd` is a regular, writable file (on nix it links into the read-only store). */
  passwdWritable: Schema.Boolean,
  /** The `mend` group: gid 40000, missing, or the name or the gid taken by something else. */
  mendGroup: Schema.Literals(["present", "absent", "conflict"]),
  /** Users and groups other than `mend` in the reserved id range 40000–49999, as `user:name:id`. */
  reservedIdsInUse: Schema.Array(Schema.String),
  /** `/etc/sealant/person-env` exists: the environment of a process run as a person. */
  personEnv: Schema.Boolean,
  /** The shared toolchain and cache directories the image names, for the default ACL at boot. */
  sharedDirs: Schema.Array(Schema.String),
  /**
   * git, as the probe's user, trusts `/workspace/repo` whoever owns it (`safe.directory` lists `*`
   * or that path). Absent from images probed before it was recorded: unknown.
   */
  gitTrustsWorktree: Schema.optional(Schema.Boolean),
  /**
   * What `sealantd capabilities --json` printed: null when that sealantd has no such command,
   * `"unreadable"` when it answered with something other than a JSON object.
   */
  sealantd: Schema.NullOr(
    Schema.Union([Schema.Record(Schema.String, Schema.Unknown), Schema.Literal("unreadable")]),
  ),
});
