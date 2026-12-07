// implements XSPEC-416
/**
 * Where the ryugraph ALGO extension comes from.
 *
 * `god-nodes`, `communities` and `related` need ryugraph's ALGO extension, and
 * `INSTALL ALGO` downloads it from extension.ryugraph.io on first use. A
 * corporate intranet cannot reach that host (consumer report on 0.11.0,
 * Windows 11). Since the engine moved to `@asiaostrich/ryugraph`
 * 25.9.1-asiaostrich.4 (dev-platform #501, decision 932), the extension ships
 * inside that package, one file per platform at
 * `extensions/<platform>-<arch>/libalgo.ryu_extension`, so it arrives with the
 * engine and this module finds it next to the engine. (Until then it shipped in
 * one `@asiaostrich/engramgraph-algo-<platform>` package per platform, listed
 * as optional dependencies; those are no longer used.)
 *
 * Facts this rests on, all measured before it was written (XSPEC-416):
 *   - the extension loads from any path with `LOAD EXTENSION "<path>"` — no
 *     INSTALL, no network, nothing written to the home directory;
 *   - on Windows a backslash path is a parser error; forward slashes load;
 *   - a single-quoted path breaks on an apostrophe; the double-quoted,
 *     escaped form does not.
 *
 * `ALGO_EXTENSION_VERSION` is pinned to the engine by a test (R4), so an engine
 * upgrade whose extension version moved fails CI instead of shipping a mismatch.
 */
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/** Must equal ryugraph's RYU_EXTENSION_VERSION — enforced by test/algo-extension-bundled.test.ts. */
export const ALGO_EXTENSION_VERSION = "25.9.0";

/**
 * The platforms (`<process.platform>-<process.arch>`) where the ryugraph package
 * ships an extension file, which are the platforms where its engine runs.
 *
 * linux-arm64 was absent while ryugraph 25.9.1 shipped the x86-64 engine under the
 * arm64 filename (byte-identical files; predictable-labs/ryugraph#48). The fork's
 * 25.9.1-asiaostrich.3 ships a real aarch64 engine, built natively on an arm64
 * runner, so the platform is back — test/algo-extension-bundled.test.ts reads the
 * ELF header of both files to keep it that way.
 */
export const ALGO_PLATFORMS: readonly string[] = ["win32-x64", "linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64"];

/** The ryugraph package the extension is looked up in, as it is named in this package's dependencies. */
export const ALGO_HOST_PACKAGE = "ryugraph";

export const ALGO_EXTENSION_FILE = "libalgo.ryu_extension";

/** `<platform>-<arch>` when the ryugraph package ships an extension for it, else null. */
export function algoPlatformKey(platform: string, arch: string): string | null {
  const key = `${platform}-${arch}`;
  return ALGO_PLATFORMS.includes(key) ? key : null;
}

export interface BundledAlgo {
  /** The package that should hold this platform's extension (ryugraph), or null when none is built for this platform. */
  pkg: string | null;
  /** Forward-slash path to the extension file, or null when the installed ryugraph does not have it. */
  path: string | null;
}

export interface ResolveDeps {
  platform?: string;
  arch?: string;
  resolve?: (specifier: string) => string;
  exists?: (path: string) => boolean;
}

/** Find this platform's extension inside the installed ryugraph package, if that ryugraph has it. */
export function resolveBundledAlgo(deps: ResolveDeps = {}): BundledAlgo {
  const key = algoPlatformKey(deps.platform ?? process.platform, deps.arch ?? process.arch);
  if (!key) return { pkg: null, path: null };
  const pkg = ALGO_HOST_PACKAGE;
  const resolve = deps.resolve ?? createRequire(import.meta.url).resolve;
  const exists = deps.exists ?? existsSync;
  let entry: string;
  try {
    // ryugraph's package.json `exports` allows only "."; its entry file sits in the package root.
    entry = resolve(pkg);
  } catch {
    return { pkg, path: null };
  }
  // Built with forward slashes throughout: `join` would reintroduce backslashes
  // on Windows, and a backslash path is a parser error there.
  // Normalise before `dirname`: a posix `dirname` sees no separator in a backslash path.
  const file = `${dirname(entry.replace(/\\/g, "/"))}/extensions/${key}/${ALGO_EXTENSION_FILE}`;
  return exists(join(file)) ? { pkg, path: file } : { pkg, path: null };
}

/**
 * The statement that loads the extension from `path`. Double-quoted and
 * escaped: a single-quoted path breaks on an apostrophe (measured).
 */
export function algoLoadStatement(path: string): string {
  const quoted = path.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `LOAD EXTENSION "${quoted}";`;
}

let resolverOverride: (() => BundledAlgo) | null = null;

/** Replace the resolver (tests, and callers that ship the extension elsewhere). `null` restores the default. */
export function setBundledAlgoResolver(fn: (() => BundledAlgo) | null): void {
  resolverOverride = fn;
}

export function currentBundledAlgo(): BundledAlgo {
  return resolverOverride ? resolverOverride() : resolveBundledAlgo();
}

// --- Not waiting on a download that cannot happen (dev-platform #501) ---------

/** The host `INSTALL ALGO` downloads from. ryugraph's own constant is `http://extension.ryugraph.io/` — plain HTTP. */
export const ALGO_DOWNLOAD_URL = "http://extension.ryugraph.io/";

/** How long to wait for that host before giving up on `INSTALL ALGO`. */
export const ALGO_PROBE_TIMEOUT_MS = 5_000;

/**
 * Why this exists: with no extension file in ryugraph and nothing in ryugraph's cache,
 * `INSTALL ALGO` is the only way left, and when the host does not answer it
 * waits on its own connection timeout. Measured 2026-12-07, ryugraph
 * 25.9.1-asiaostrich.3 on linux/arm64 and the host unreachable from there:
 * 75.186 s, then "Could not establish connection". `god-nodes`, `communities`
 * and `related` made the user wait that long to be told what a 5-second
 * question would have told them.
 *
 * The probe rejects when the host cannot be reached; any HTTP answer, even an
 * error status, means it can (the download itself reports a missing file).
 */
export type AlgoHostProbe = () => Promise<void>;

async function probeAlgoHost(): Promise<void> {
  await fetch(ALGO_DOWNLOAD_URL, { method: "HEAD", signal: AbortSignal.timeout(ALGO_PROBE_TIMEOUT_MS) });
}

let hostProbeOverride: AlgoHostProbe | null = null;

/** Replace the probe (tests). `null` restores the real one. */
export function setAlgoHostProbe(fn: AlgoHostProbe | null): void {
  hostProbeOverride = fn;
}

/**
 * True when ryugraph's own cache already holds the ALGO extension for any
 * platform directory. `INSTALL ALGO` then finds it locally, with no network, so
 * the probe must not stand in front of it: an offline machine that was given the
 * file by hand (the workaround in the error text) has to keep working.
 */
export function ryuCacheHoldsAlgo(home: string = homedir()): boolean {
  const base = `${home.replace(/\\/g, "/")}/.ryu/extension/${ALGO_EXTENSION_VERSION}`;
  let platforms: string[];
  try {
    platforms = readdirSync(base);
  } catch {
    return false;
  }
  return platforms.some((p) => existsSync(`${base}/${p}/algo/${ALGO_EXTENSION_FILE}`));
}

/**
 * `null` when `INSTALL ALGO` should be tried; otherwise one sentence saying why
 * it must not be (the download host does not answer). Only asked when there is
 * a bundled file: it never runs in front of a load by path.
 */
export async function algoDownloadBlocker(home?: string): Promise<string | null> {
  if (ryuCacheHoldsAlgo(home)) return null;
  try {
    await (hostProbeOverride ?? probeAlgoHost)();
    return null;
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    const reason =
      name === "TimeoutError" || name === "AbortError"
        ? `no answer within ${ALGO_PROBE_TIMEOUT_MS / 1000} s`
        : err instanceof Error
          ? `${err.message}${(err.cause as { code?: string } | undefined)?.code ? ` (${(err.cause as { code?: string }).code})` : ""}`
          : String(err);
    return (
      `Could not reach ${new URL(ALGO_DOWNLOAD_URL).host} (${reason}). INSTALL ALGO was not attempted: ` +
      `with the host silent, its own connection timeout makes it wait about 75 s before failing the same way.`
    );
  }
}

// --- Where the extension would come from on THIS machine (XSPEC-457 R3) ------

/** The commands that load the ALGO extension. One list, shared by the error text, `doctor` and the tests. */
export const ALGO_BACKED_COMMAND_LIST: readonly string[] = ["god-nodes", "communities", "related"];

/**
 * ryugraph's own platform directory names under `~/.ryu/extension/<version>/`.
 * Only the three that have been observed are listed (linux_amd64 and win_amd64
 * from this repo's CI and its offline help text; osx_arm64 from a real cache
 * directory). darwin-x64 is deliberately absent: its spelling has not been
 * seen, and a guessed directory name would turn "cache present" into a
 * statement about a path that may never exist.
 */
const RYU_PLATFORM_DIR: Readonly<Record<string, string>> = {
  "win32-x64": "win_amd64",
  "linux-x64": "linux_amd64",
  "darwin-arm64": "osx_arm64",
};

export type AlgoSourceKind =
  /** The installed ryugraph package carries this platform's extension file; loaded by path, no network. */
  | "bundled-package"
  /** Not in the package, but ryugraph's own cache already holds the extension; `INSTALL ALGO` finds it locally. */
  | "user-cache"
  /** Neither is present; the first `god-nodes`/`communities`/`related` will download it. */
  | "download"
  /** Cannot tell (a platform whose cache directory name is not known). Said as such, not guessed. */
  | "undetermined";

export interface AlgoSource {
  source: AlgoSourceKind;
  /** The package that holds (or should hold) the extension here — ryugraph — or null when none is built for this platform. */
  package: string | null;
  /** The extension file that would be loaded, when one is present. */
  path: string | null;
  /** One sentence for a human. */
  detail: string;
}

/** The first ryugraph version that carries the extension files (dev-platform #501). */
export const ALGO_MIN_RYUGRAPH_VERSION = "25.9.1-asiaostrich.4";

/** One clause saying why no bundled file was found, for `doctor` and for the error the three commands print. */
export function missingBundledText(bundled: BundledAlgo, platform: string, arch: string): string {
  return bundled.pkg
    ? `the installed ${bundled.pkg} has no ALGO extension at extensions/${platform}-${arch}/${ALGO_EXTENSION_FILE} (it is carried by @asiaostrich/ryugraph ${ALGO_MIN_RYUGRAPH_VERSION} or newer)`
    : `no prebuilt ALGO extension exists for ${platform}-${arch}`;
}

export interface AlgoSourceDeps {
  platform?: string;
  arch?: string;
  home?: string;
  bundled?: BundledAlgo;
  exists?: (path: string) => boolean;
}

/**
 * Work out, from what is on disk, how this machine would get the extension —
 * without loading it and without touching the network.
 *
 * `doctor` used to print a fixed list of commands "that need network". 0.12.0
 * shipped the extension in a per-platform package, so on a normal install the
 * list was wrong: a Windows 11 user with an empty `~/.ryu/extension/25.9.0/win_amd64`
 * ran all three commands and got results. This reads the same resolver the
 * commands use (`currentBundledAlgo`), so `doctor` and the commands cannot
 * disagree about where the extension comes from.
 */
export function describeAlgoSource(deps: AlgoSourceDeps = {}): AlgoSource {
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const bundled = deps.bundled ?? currentBundledAlgo();
  const exists = deps.exists ?? existsSync;
  if (bundled.path) {
    return {
      source: "bundled-package",
      package: bundled.pkg,
      path: bundled.path,
      detail: `loaded from the installed package ${bundled.pkg} (extensions/${platform}-${arch}); no download`,
    };
  }
  const dirName = RYU_PLATFORM_DIR[`${platform}-${arch}`];
  if (!dirName) {
    return {
      source: "undetermined",
      package: bundled.pkg,
      path: null,
      detail:
        `${missingBundledText(bundled, platform, arch)} and this platform's ryugraph cache directory is not known, ` +
        `so whether the first run downloads the extension cannot be determined`,
    };
  }
  const home = deps.home ?? homedir();
  const cached = `${home.replace(/\\/g, "/")}/.ryu/extension/${ALGO_EXTENSION_VERSION}/${dirName}/algo/${ALGO_EXTENSION_FILE}`;
  if (exists(cached)) {
    return {
      source: "user-cache",
      package: bundled.pkg,
      path: cached,
      detail: `${missingBundledText(bundled, platform, arch)}, but ryugraph's cache already holds the extension; no download`,
    };
  }
  return {
    source: "download",
    package: bundled.pkg,
    path: null,
    detail:
      `${missingBundledText(bundled, platform, arch)} and ryugraph's cache has no extension, ` +
      `so the first god-nodes/communities/related downloads it from extension.ryugraph.io`,
  };
}
