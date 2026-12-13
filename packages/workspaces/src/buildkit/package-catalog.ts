/**
 * The workspace package catalog: what each package id a blueprint may ask for means on each
 * managed OS family.
 *
 * A family's repositories are the first choice. Where a family has no package, or a repository
 * lags behind the architecture (Arch Linux ARM carries no `mise`), the entry names the project's
 * own release: a pinned version, one archive per architecture, and its SHA-256, checked before
 * anything is unpacked. Version and checksum move together, by pull request. Where a repository
 * package installs a binary under another name (`fdfind`, `batcat`), the entry links the name a
 * blueprint asked for.
 *
 * An id the catalog does not know is refused when the image is planned, and by the API when the
 * workspace is created, instead of being handed to the package manager to fail minutes into a
 * build. A family whose package installs but cannot run names why instead of an install, and the
 * id is refused on that family the same way, with that reason. Measured on 2026-09-21: Fedora 41
 * has no `mise` or `lazygit` and calls the GitHub CLI `gh`; Ubuntu 24.04 also lacks `uv` and
 * `pnpm`; Arch Linux ARM lacks `mise`; nixpkgs has all.
 * Measured on 2026-09-26: neither Fedora 41 nor Ubuntu 24.04 has `starship` or
 * `zsh-history-substring-search`; Arch (x86_64 and ARM) and nixpkgs have both.
 * Measured on 2026-10-10: Fedora 41 and Ubuntu 24.04 have no `bun`; Arch packages it on x86_64
 * only; nixpkgs has it. Every family packages `unzip`.
 * Measured on 2026-10-30 by installing on x86_64 (aarch64 from the repository indexes only):
 * every family packages `tigervnc`, `xauth`, `xdpyinfo`, `openbox` and `fonts-dejavu`; Fedora 41
 * installs `chromium` as `chromium-browser`. Ubuntu 24.04's distribution package requires snapd,
 * so Ubuntu uses upstream Chromium on x86_64 and Chrome for Testing on aarch64. The Chromium
 * snapshot bucket has no Linux ARM64 builds. Both archives are pinned by checksum.
 *
 * Measured on 2026-10-31 by installing on x86_64 (aarch64 from repository indexes only):
 * Arch, Fedora 41 and Ubuntu 24.04 start XFCE with `dbus-run-session`. nixpkgs installs the
 * components, but its dbus-run-session fails without /etc/dbus-1/session.conf, so dbus is refused.
 * Arch and Ubuntu's ffmpeg and nixpkgs' ffmpeg-full have XCB x11grab and libx264. Fedora 41's ffmpeg-free has x11grab but no libx264 encoder, so ffmpeg is refused.
 *
 * Measured on 2026-11-01 by installing on x86_64: every family has the Postgres client (`psql`,
 * `pg_dump`, `pg_restore`): Fedora 41 and Arch in `postgresql` (16 and 18), Ubuntu 24.04 in
 * `postgresql-client` (16), nixpkgs in `postgresql` (17). Every family has `redis-cli`: Fedora 41's
 * `redis` is `valkey-compat-redis`, Arch has no `redis` and its `valkey` installs `redis-cli`,
 * Ubuntu's is `redis-tools`, nixpkgs' `redis`.
 *
 * A zsh plugin's `.zsh` file lands where its family puts it, which differs:
 *
 * - `zsh-autosuggestions`: Fedora and Ubuntu `/usr/share/zsh-autosuggestions/`, Arch
 *   `/usr/share/zsh/plugins/zsh-autosuggestions/`, nix
 *   `/root/.nix-profile/share/zsh-autosuggestions/`.
 * - `zsh-syntax-highlighting`: Fedora and Ubuntu `/usr/share/zsh-syntax-highlighting/`, Arch
 *   `/usr/share/zsh/plugins/zsh-syntax-highlighting/`, nix
 *   `/root/.nix-profile/share/zsh-syntax-highlighting/`.
 * - `zsh-history-substring-search`: Fedora and Ubuntu (the release)
 *   `/usr/local/share/zsh-history-substring-search/`, Arch
 *   `/usr/share/zsh/plugins/zsh-history-substring-search/`, nix
 *   `/root/.nix-profile/share/zsh-history-substring-search/`.
 */
import type { BuildkitTargetOsFamily } from "@sealant/validators";

export type CatalogOsFamily = Exclude<BuildkitTargetOsFamily, "custom">;
export const CATALOG_OS_FAMILIES: readonly CatalogOsFamily[] = ["fedora", "arch", "ubuntu", "nix"];

export type ReleaseArchitecture = "x86_64" | "aarch64";

/**
 * A pinned upstream release archive, one per architecture. Its members are binaries installed to
 * /usr/local/bin, or, for a shell plugin, files installed to the release's own directory.
 */
export interface ReleaseInstall {
  /** For the log and the error. */
  readonly name: string;
  readonly version: string;
  /** Download URL and SHA-256 of the archive for each architecture. */
  readonly archives: Readonly<
    Partial<Record<ReleaseArchitecture, { url: string; sha256: string }>>
  >;
  /** `tar.gz` unless set. A `zip` needs `unzip`, which the build installs with it. */
  readonly format?: "tar.gz" | "zip";
  /** Paths inside the archive to install, each to /usr/local/bin/<basename>. */
  readonly members: Readonly<Partial<Record<ReleaseArchitecture, readonly string[]>>>;
  /**
   * Installs the members to <directory>/<basename> as plain files (0644) instead of to
   * /usr/local/bin as programs: a shell plugin is sourced, not run.
   */
  readonly directory?: string;
  /** Copy the sole member's parent directory, retaining resources beside its executable. */
  readonly tree?: { readonly directory: string };
}

export interface FamilyInstall {
  /** Repository packages, in the family's own names. */
  readonly packages?: readonly string[];
  /** A pinned upstream release, where the repositories have none. */
  readonly release?: ReleaseInstall;
  /** npm packages installed globally, where a family has no repository package (needs nodejs). */
  readonly npmGlobal?: readonly string[];
  /** Shell lines after the install: a link from the name a blueprint asked for to the binary. */
  readonly postInstall?: readonly string[];
  readonly unsupported?: never;
}

/** A family whose package for the id installs but cannot run: why, for the refusal. */
export interface FamilyUnsupported {
  readonly unsupported: string;
  readonly packages?: never;
  readonly release?: never;
  readonly npmGlobal?: never;
  readonly postInstall?: never;
}

export type CatalogEntry = Readonly<Record<CatalogOsFamily, FamilyInstall | FamilyUnsupported>> & {
  /** An opt-in portable release for custom bases; other names keep their package-manager meaning. */
  readonly customRelease?: ReleaseInstall;
};

const everywhere = (name: string, nix = name): CatalogEntry => ({
  fedora: { packages: [name] },
  arch: { packages: [name] },
  ubuntu: { packages: [name] },
  nix: { packages: [nix] },
});

const DOPPLER_VERSION = "3.77.1";
const doppler: ReleaseInstall = {
  name: "doppler",
  version: DOPPLER_VERSION,
  archives: {
    x86_64: {
      url: `https://github.com/DopplerHQ/cli/releases/download/${DOPPLER_VERSION}/doppler_${DOPPLER_VERSION}_linux_amd64.tar.gz`,
      sha256: "001f89a42629f9cb827cd86683c4c2dbf87c6299a8d6130643b98044bf5ed80a",
    },
    aarch64: {
      url: `https://github.com/DopplerHQ/cli/releases/download/${DOPPLER_VERSION}/doppler_${DOPPLER_VERSION}_linux_arm64.tar.gz`,
      sha256: "a7f4be5b30295921dfe1cdc34f905cd017210ec3264a47d46e315ab09cb03e1c",
    },
  },
  members: { x86_64: ["doppler"], aarch64: ["doppler"] },
};

const MISE_VERSION = "2026.9.12";
const mise: ReleaseInstall = {
  name: "mise",
  version: MISE_VERSION,
  archives: {
    x86_64: {
      url: `https://github.com/jdx/mise/releases/download/v${MISE_VERSION}/mise-v${MISE_VERSION}-linux-x64.tar.gz`,
      sha256: "b4058dece685259910d3aba5782445996eea79dbdb3cf952a6eb81aadf0373ff",
    },
    aarch64: {
      url: `https://github.com/jdx/mise/releases/download/v${MISE_VERSION}/mise-v${MISE_VERSION}-linux-arm64.tar.gz`,
      sha256: "e4a0921da0a76ce4666832d5b57b6f0eb9f22d149ba92845ebae4c38638c6775",
    },
  },
  members: { x86_64: ["mise/bin/mise"], aarch64: ["mise/bin/mise"] },
};

const LAZYGIT_VERSION = "0.65.1";
const lazygit: ReleaseInstall = {
  name: "lazygit",
  version: LAZYGIT_VERSION,
  archives: {
    x86_64: {
      url: `https://github.com/jesseduffield/lazygit/releases/download/v${LAZYGIT_VERSION}/lazygit_${LAZYGIT_VERSION}_linux_x86_64.tar.gz`,
      sha256: "02beacbcda0fa342e50ae3480ba8147307353af3fb28e1d5f790e02329c201a6",
    },
    aarch64: {
      url: `https://github.com/jesseduffield/lazygit/releases/download/v${LAZYGIT_VERSION}/lazygit_${LAZYGIT_VERSION}_linux_arm64.tar.gz`,
      sha256: "49abecdf6adf4f2dfdb11bf7b9bfada267ea523612ed809d1c6d87f6c04000a7",
    },
  },
  members: { x86_64: ["lazygit"], aarch64: ["lazygit"] },
};

const UV_VERSION = "0.12.17";
const uv: ReleaseInstall = {
  name: "uv",
  version: UV_VERSION,
  archives: {
    x86_64: {
      url: `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-x86_64-unknown-linux-gnu.tar.gz`,
      sha256: "fa82fd8dde8e8eefdecada6aa0889666556cfceb690d06e0c3bca49eb3070a63",
    },
    aarch64: {
      url: `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-aarch64-unknown-linux-gnu.tar.gz`,
      sha256: "d636d1b678e9e7f367ecb22b46bd1cabbed234d6bc3b4d96365d2b507f72f86c",
    },
  },
  members: {
    x86_64: ["uv-x86_64-unknown-linux-gnu/uv", "uv-x86_64-unknown-linux-gnu/uvx"],
    aarch64: ["uv-aarch64-unknown-linux-gnu/uv", "uv-aarch64-unknown-linux-gnu/uvx"],
  },
};

const STARSHIP_VERSION = "1.26.0";
const starship: ReleaseInstall = {
  name: "starship",
  version: STARSHIP_VERSION,
  archives: {
    x86_64: {
      url: `https://github.com/starship/starship/releases/download/v${STARSHIP_VERSION}/starship-x86_64-unknown-linux-musl.tar.gz`,
      sha256: "b7c232b0e8249d8e55a40beb79c5c43a7d370f3f9408bd215deb0170daeaadf3",
    },
    aarch64: {
      url: `https://github.com/starship/starship/releases/download/v${STARSHIP_VERSION}/starship-aarch64-unknown-linux-musl.tar.gz`,
      sha256: "dc30189378d2f2e287384e8a692d3f95ad1df64cf0e8c36aa9201516028aed6b",
    },
  },
  members: { x86_64: ["starship"], aarch64: ["starship"] },
};

// A zsh script, the same for every architecture: the archive GitHub serves for the release tag.
const ZSH_HISTORY_SUBSTRING_SEARCH_VERSION = "1.1.0";
const zshHistorySubstringSearchArchive = {
  url: `https://github.com/zsh-users/zsh-history-substring-search/archive/refs/tags/v${ZSH_HISTORY_SUBSTRING_SEARCH_VERSION}.tar.gz`,
  sha256: "9b52eca6c894dd98caa5f07160199f3f3179ff017575d5acc9fdc467b1ac70f8",
};
const zshHistorySubstringSearchMember = `zsh-history-substring-search-${ZSH_HISTORY_SUBSTRING_SEARCH_VERSION}/zsh-history-substring-search.zsh`;
const zshHistorySubstringSearch: ReleaseInstall = {
  name: "zsh-history-substring-search",
  version: ZSH_HISTORY_SUBSTRING_SEARCH_VERSION,
  archives: {
    x86_64: zshHistorySubstringSearchArchive,
    aarch64: zshHistorySubstringSearchArchive,
  },
  members: {
    x86_64: [zshHistorySubstringSearchMember],
    aarch64: [zshHistorySubstringSearchMember],
  },
  directory: "/usr/local/share/zsh-history-substring-search",
};

// The baseline build on x86_64: the default one needs AVX2 and dies on a CPU without it, and an
// image runs on whatever machine it lands on. Each zip holds one directory with `bun` in it.
const BUN_VERSION = "1.4.2";
const bun: ReleaseInstall = {
  name: "bun",
  version: BUN_VERSION,
  format: "zip",
  archives: {
    x86_64: {
      url: `https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64-baseline.zip`,
      sha256: "c678040f14fe0440eb839d37cbd0ce4c051a32da72806ac97de6a6aab6bf728f",
    },
    aarch64: {
      url: `https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-aarch64.zip`,
      sha256: "54328bbc2d9c8e0c9f892c544d66c57a83b84139e34909e5ee81758f1ac8fda7",
    },
  },
  members: { x86_64: ["bun-linux-x64-baseline/bun"], aarch64: ["bun-linux-aarch64/bun"] },
};
// `bunx` is `bun` called by another name, as bun's own installer links it.
const bunx = "ln -sf /usr/local/bin/bun /usr/local/bin/bunx";

const chromium: ReleaseInstall = {
  name: "chromium",
  version: "1735811 (x86_64), Chrome for Testing 159.0.8154.59 (aarch64)",
  format: "zip",
  archives: {
    x86_64: {
      url: "https://storage.googleapis.com/chromium-browser-snapshots/Linux_x64/1735811/chrome-linux.zip",
      sha256: "3bffe88b3d7456b103c403602e6a2cb449071f1b51ee98fed750625c436e9977",
    },
    aarch64: {
      url: "https://storage.googleapis.com/chrome-for-testing-public/159.0.8154.59/linux-arm64/chrome-linux-arm64.zip",
      sha256: "fe56e982b4c76a71884a0ebc624ad8c0e47a8b64675bca90e588036adfac3fe9",
    },
  },
  members: { x86_64: ["chrome-linux/chrome"], aarch64: ["chrome-linux-arm64/chrome"] },
  tree: { directory: "/opt/chromium" },
};

const fd: CatalogEntry = {
  fedora: { packages: ["fd-find"] },
  arch: { packages: ["fd"] },
  ubuntu: { packages: ["fd-find"], postInstall: ["ln -sf /usr/bin/fdfind /usr/local/bin/fd"] },
  nix: { packages: ["fd"] },
};

export const WORKSPACE_PACKAGE_CATALOG: Readonly<Record<string, CatalogEntry>> = {
  bash: everywhere("bash"),
  // Codex's Linux sandbox wants a system `bwrap`; the harness integration requests it.
  bubblewrap: everywhere("bubblewrap"),
  bat: {
    fedora: { packages: ["bat"] },
    arch: { packages: ["bat"] },
    // Debian installs it as `batcat`, to leave the name to another package.
    ubuntu: { packages: ["bat"], postInstall: ["ln -sf /usr/bin/batcat /usr/local/bin/bat"] },
    nix: { packages: ["bat"] },
  },
  bun: {
    fedora: { release: bun, postInstall: [bunx] },
    // Arch packages it on x86_64 and not on ARM; the release serves both.
    arch: { release: bun, postInstall: [bunx] },
    ubuntu: { release: bun, postInstall: [bunx] },
    nix: { packages: ["bun"] },
  },
  chezmoi: {
    fedora: { packages: ["chezmoi"] },
    arch: { packages: ["chezmoi"] },
    // Ubuntu has no package; the dotfiles step installs it with the upstream script over curl.
    ubuntu: { packages: ["curl", "ca-certificates"] },
    nix: { packages: ["chezmoi"] },
  },
  chromium: {
    fedora: {
      packages: ["chromium"],
      postInstall: ["ln -sf /usr/bin/chromium-browser /usr/local/bin/chromium"],
    },
    arch: { packages: ["chromium"] },
    ubuntu: {
      release: chromium,
      packages: [
        "libasound2t64",
        "libatk1.0-0",
        "libatk-bridge2.0-0",
        "libatspi2.0-0",
        "libcairo2",
        "libcups2t64",
        "libdbus-1-3",
        "libgbm1",
        "libglib2.0-0t64",
        "libgtk-3-0t64",
        "libnspr4",
        "libnss3",
        "libpango-1.0-0",
        "libx11-6",
        "libx11-xcb1",
        "libxcb1",
        "libxcomposite1",
        "libxdamage1",
        "libxext6",
        "libxfixes3",
        "libxrandr2",
      ],
      postInstall: ["ln -sf /opt/chromium/chrome /usr/local/bin/chromium"],
    },
    nix: { packages: ["chromium"] },
  },
  "ca-certificates": everywhere("ca-certificates", "cacert"),
  curl: everywhere("curl"),
  dbus: {
    fedora: { packages: ["dbus-daemon"] },
    arch: { packages: ["dbus"] },
    ubuntu: { packages: ["dbus-daemon"] },
    nix: {
      unsupported:
        "nixpkgs' dbus-run-session exits before starting its command: /etc/dbus-1/session.conf is absent in the workspace image. Installing the dbus package alone does not configure a session bus.",
    },
  },
  direnv: everywhere("direnv"),
  doppler: {
    fedora: { release: doppler },
    arch: { release: doppler },
    ubuntu: { release: doppler },
    nix: { release: doppler },
    customRelease: doppler,
  },
  eza: everywhere("eza"),
  fd,
  // Debian's and Fedora's name for it, kept as an id since blueprints have used it.
  "fd-find": fd,
  ffmpeg: {
    fedora: {
      unsupported:
        "Fedora 41's ffmpeg-free has XCB x11grab but no libx264 encoder. Arch, Ubuntu and nix install both.",
    },
    arch: { packages: ["ffmpeg"] },
    ubuntu: { packages: ["ffmpeg"] },
    nix: { packages: ["ffmpeg-full"] },
  },
  fish: everywhere("fish"),
  "fonts-dejavu": {
    fedora: { packages: ["dejavu-sans-fonts", "dejavu-serif-fonts", "dejavu-sans-mono-fonts"] },
    arch: { packages: ["ttf-dejavu"] },
    ubuntu: { packages: ["fonts-dejavu-core"] },
    nix: { packages: ["dejavu_fonts"] },
  },
  fzf: everywhere("fzf"),
  git: everywhere("git", "gitMinimal"),
  htop: everywhere("htop"),
  "github-cli": {
    fedora: { packages: ["gh"] },
    arch: { packages: ["github-cli"] },
    ubuntu: { packages: ["gh"] },
    nix: { packages: ["gh"] },
  },
  jq: everywhere("jq"),
  lazygit: {
    fedora: { release: lazygit },
    arch: { packages: ["lazygit"] },
    ubuntu: { release: lazygit },
    nix: { packages: ["lazygit"] },
  },
  mise: {
    fedora: { release: mise },
    // Arch packages it on x86_64 and not on ARM; the release serves both.
    arch: { release: mise },
    ubuntu: { release: mise },
    nix: { packages: ["mise"] },
  },
  neovim: everywhere("neovim"),
  nodejs: {
    fedora: { packages: ["nodejs", "npm"] },
    arch: { packages: ["nodejs", "npm"] },
    ubuntu: { packages: ["nodejs", "npm"] },
    nix: { packages: ["nodejs"] },
  },
  openbox: everywhere("openbox"),
  pnpm: {
    fedora: { packages: ["nodejs", "npm", "pnpm"] },
    arch: { packages: ["nodejs", "npm", "pnpm"] },
    ubuntu: { packages: ["nodejs", "npm"], npmGlobal: ["pnpm"] },
    nix: { packages: ["nodejs", "pnpm"] },
  },
  "postgresql-client": {
    fedora: { packages: ["postgresql"] },
    arch: { packages: ["postgresql"] },
    ubuntu: { packages: ["postgresql-client"] },
    nix: { packages: ["postgresql"] },
  },
  python: {
    fedora: { packages: ["python3"] },
    arch: { packages: ["python"] },
    ubuntu: { packages: ["python3"] },
    nix: { packages: ["python3"] },
  },
  "redis-cli": {
    fedora: { packages: ["redis"] },
    arch: { packages: ["valkey"] },
    ubuntu: { packages: ["redis-tools"] },
    nix: { packages: ["redis"] },
  },
  ripgrep: everywhere("ripgrep"),
  starship: {
    fedora: { release: starship },
    arch: { packages: ["starship"] },
    ubuntu: { release: starship },
    nix: { packages: ["starship"] },
  },
  stow: everywhere("stow"),
  tar: everywhere("tar", "gnutar"),
  // `Xvnc` and `vncpasswd`, which Ubuntu splits across two packages.
  tigervnc: {
    fedora: { packages: ["tigervnc-server-minimal"] },
    arch: { packages: ["tigervnc"] },
    ubuntu: { packages: ["tigervnc-standalone-server", "tigervnc-tools"] },
    nix: { packages: ["tigervnc"] },
  },
  tmux: everywhere("tmux"),
  unzip: everywhere("unzip"),
  uv: {
    fedora: { packages: ["uv"] },
    arch: { packages: ["uv"] },
    ubuntu: { release: uv },
    nix: { packages: ["uv"] },
  },
  xauth: {
    fedora: { packages: ["xorg-x11-xauth"] },
    arch: { packages: ["xorg-xauth"] },
    ubuntu: { packages: ["xauth"] },
    nix: { packages: ["xauth"] },
  },
  xdpyinfo: {
    fedora: { packages: ["xdpyinfo"] },
    arch: { packages: ["xorg-xdpyinfo"] },
    ubuntu: { packages: ["x11-utils"] },
    nix: { packages: ["xdpyinfo"] },
  },
  // Individual components only: no locker, screensaver, power or clipboard manager.
  xfce: {
    fedora: {
      packages: [
        "xfce4-session",
        "xfwm4",
        "xfdesktop",
        "xfce4-panel",
        "xfce4-settings",
        "xfconf",
        "Thunar",
        "xfce4-terminal",
        "xset",
        "procps-ng",
        "adwaita-icon-theme",
      ],
    },
    arch: {
      packages: [
        "xfce4-session",
        "xfwm4",
        "xfdesktop",
        "xfce4-panel",
        "xfce4-settings",
        "xfconf",
        "thunar",
        "xfce4-terminal",
        "xorg-xset",
        "procps-ng",
        "adwaita-icon-theme",
      ],
    },
    ubuntu: {
      packages: [
        "xfce4-session",
        "xfwm4",
        "xfdesktop4",
        "xfce4-panel",
        "xfce4-settings",
        "xfconf",
        "thunar",
        "xfce4-terminal",
        "x11-xserver-utils",
        "procps",
        "adwaita-icon-theme",
      ],
    },
    nix: {
      packages: [
        "xfce4-session",
        "xfwm4",
        "xfdesktop",
        "xfce4-panel",
        "xfce4-settings",
        "xfconf",
        "thunar",
        "xfce4-terminal",
        "xset",
        "procps",
        "adwaita-icon-theme",
      ],
    },
  },
  zsh: everywhere("zsh"),
  "zsh-autosuggestions": everywhere("zsh-autosuggestions"),
  "zsh-history-substring-search": {
    fedora: { release: zshHistorySubstringSearch },
    arch: { packages: ["zsh-history-substring-search"] },
    ubuntu: { release: zshHistorySubstringSearch },
    nix: { packages: ["zsh-history-substring-search"] },
  },
  "zsh-syntax-highlighting": everywhere("zsh-syntax-highlighting"),
};

export const knownWorkspacePackageIds = (): readonly string[] =>
  Object.keys(WORKSPACE_PACKAGE_CATALOG).toSorted();

/** The ids a request names that the catalog does not know, in request order, once each. */
export const unknownWorkspacePackageIds = (ids: Iterable<string>): readonly string[] => [
  ...new Set([...ids].filter((id) => !Object.hasOwn(WORKSPACE_PACKAGE_CATALOG, id))),
];

export class UnknownWorkspacePackageError extends Error {
  readonly unknown: readonly string[];
  constructor(unknown: readonly string[]) {
    super(
      `Unknown workspace package${unknown.length === 1 ? "" : "s"} ${unknown.map((id) => `'${id}'`).join(", ")}. A managed OS family installs the catalog's packages only: ${knownWorkspacePackageIds().join(", ")}. A custom base image takes any name its own package manager knows.`,
    );
    this.name = "UnknownWorkspacePackageError";
    this.unknown = unknown;
  }
}

/** How the family installs the id: none when the catalog does not know it or refuses it there. */
export const familyInstall = (id: string, family: CatalogOsFamily): FamilyInstall | undefined => {
  const install = WORKSPACE_PACKAGE_CATALOG[id]?.[family];
  return install === undefined || install.unsupported !== undefined ? undefined : install;
};

export interface UnsupportedWorkspacePackage {
  readonly id: string;
  readonly reason: string;
}

/** The ids a request names that the family cannot run, with why, in request order, once each. */
export const unsupportedWorkspacePackages = (
  family: CatalogOsFamily,
  ids: Iterable<string>,
): readonly UnsupportedWorkspacePackage[] =>
  [...new Set(ids)].flatMap((id) => {
    const install = WORKSPACE_PACKAGE_CATALOG[id]?.[family];
    return install !== undefined && install.unsupported !== undefined
      ? [{ id, reason: install.unsupported }]
      : [];
  });

export class UnsupportedWorkspacePackageError extends Error {
  readonly family: CatalogOsFamily;
  readonly unsupported: readonly UnsupportedWorkspacePackage[];
  constructor(family: CatalogOsFamily, unsupported: readonly UnsupportedWorkspacePackage[]) {
    super(
      unsupported
        .map(
          ({ id, reason }) => `Workspace package '${id}' is not available on ${family}: ${reason}`,
        )
        .join(" "),
    );
    this.name = "UnsupportedWorkspacePackageError";
    this.family = family;
    this.unsupported = unsupported;
  }
}

/** What the family's own repositories must provide for the release installs to run. */
export const RELEASE_INSTALL_PACKAGES: Readonly<Record<CatalogOsFamily, readonly string[]>> = {
  fedora: ["curl", "tar", "ca-certificates"],
  arch: ["curl", "tar"],
  ubuntu: ["curl", "tar", "ca-certificates"],
  nix: ["curl", "gnutar", "cacert"],
};

/** The family's packages these releases need to download and unpack: `unzip` for a zip. */
export const releaseInstallPackages = (
  family: CatalogOsFamily,
  releases: readonly ReleaseInstall[],
): readonly string[] => {
  if (releases.length === 0) return [];
  const zip = releases.some((release) => release.format === "zip");
  return [...RELEASE_INSTALL_PACKAGES[family], ...(zip ? ["unzip"] : [])];
};

const shellSingleQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * One `RUN` per release: picks the archive for the machine's architecture, downloads it, checks
 * the SHA-256 against the pinned value, and installs the named members to /usr/local/bin (or the
 * release's own directory). Nothing is unpacked before the checksum matches, and a machine of
 * another architecture fails the step.
 */
export const releaseInstallCommands = (release: ReleaseInstall): readonly string[] => {
  const branch = (arch: ReleaseArchitecture): string => {
    const archive = release.archives[arch];
    const members = release.members[arch];
    if (archive === undefined || members === undefined) return "";
    return `${arch}) url=${shellSingleQuote(archive.url)}; sha=${archive.sha256}; members=${shellSingleQuote(members.join(" "))};;`;
  };
  const installOne =
    release.directory === undefined
      ? `install -m 0755 "$d/$m" "/usr/local/bin/$(basename "$m")"`
      : `install -D -m 0644 "$d/$m" ${shellSingleQuote(release.directory)}"/$(basename "$m")"`;
  // nixos/nix ships no /usr/local/bin, and `install` doesn't create the target's directory.
  const installAll =
    release.tree === undefined
      ? `${release.directory === undefined ? "mkdir -p /usr/local/bin; " : ""}for m in $members; do ${installOne}; done`
      : `mkdir -p ${shellSingleQuote(release.tree.directory)}; cp -a "$d/\${members%/*}/." ${shellSingleQuote(release.tree.directory)}`;
  const zip = release.format === "zip";
  const archive = `$d/archive.${zip ? "zip" : "tar.gz"}`;
  const unpack = zip ? `unzip -q "${archive}" -d "$d"` : `tar -xzf "${archive}" -C "$d"`;
  return [
    "set -eu; \\",
    `    case "$(uname -m)" in ${branch("x86_64")} ${branch("aarch64")} *) echo "${release.name}: no release for $(uname -m)" >&2; exit 1;; esac; \\`,
    '    d="$(mktemp -d)"; \\',
    `    curl -fsSL --retry 3 -o "${archive}" "$url"; \\`,
    `    echo "$sha  ${archive}" | sha256sum -c - >/dev/null; \\`,
    `    ${unpack}; \\`,
    `    ${installAll}; \\`,
    '    rm -rf "$d"',
  ];
};

/** Docker serialization of the shared checksum-verified release shell body. */
export const renderReleaseInstall = (release: ReleaseInstall): string =>
  [
    `# ${release.name} ${release.version}: the project's own release, pinned by checksum, since the`,
    "# repositories of this family or this architecture have no package for it.",
    `RUN ${releaseInstallCommands(release).join("\n")}`,
  ].join("\n");
