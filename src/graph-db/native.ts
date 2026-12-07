/**
 * Loading the graph engine's native module (`ryugraph`), and saying what a failure to load it means
 * (dev-platform #502).
 *
 * The engine is a prebuilt C++ addon. On Linux (x64 and arm64) its binary needs glibc 2.38 or newer (measured:
 * the highest `GLIBC_` symbol version in `ryugraph`'s `prebuilt/ryujs-linux-x64.node` and
 * `prebuilt/ryujs-linux-arm64.node` is `GLIBC_2.38` in both; the arm64 one re-measured 2026-12-07 on
 * 25.9.1-asiaostrich.3, in a linux/arm64 container where Debian 12 refused to load it and Debian 13 loaded it;
 * `test/native-load-error.test.ts` re-measures both against the installed binaries, so a `ryugraph`
 * upgrade that changes it fails there). Debian 12 (bookworm, glibc 2.36) and Ubuntu 22.04 (2.35) are
 * older. There Node's `dlopen` fails with
 * "/lib/.../libc.so.6: version `GLIBC_2.38' not found (required by .../ryujs.node)", and before this
 * module that text came out of a static `import` of `ryugraph`: a stack trace at start-up, for every
 * command, saying nothing about what to do.
 *
 * dev-platform #501: on Linux ARM64 the load used to fail for a different reason, and the check below stays
 * for installs that still carry the old file. `ryugraph` 25.9.1 and its first fork build
 * (25.9.1-asiaostrich.2) ship
 * `prebuilt/ryujs-linux-arm64.node` byte-identical to the x86-64 file (measured: both SHA-256
 * `d03950c6…`, `file` says "ELF 64-bit LSB shared object, x86-64"; predictable-labs/ryugraph#48), so
 * `ryujs.node` copied for an arm64 machine is an x86-64 binary. glibc then reports it as
 * "cannot open shared object file: No such file or directory" although the file is there, which sends
 * the reader looking for a missing file. The loader below reads the binary's ELF header and, when its
 * machine is not the one Node runs on, says so. 25.9.1-asiaostrich.3 ships a real aarch64 binary
 * (ELF e_machine 0xb7), which is what engramgraph depends on now.
 *
 * The module is loaded the first time a graph is opened, not when egr starts, so `egr --help` and
 * `egr --version` still answer on such a system and the failure arrives as an ordinary error
 * ("egr: ...") of the command that needed the graph.
 */

import { closeSync, openSync, readSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/** The glibc version the Linux `ryugraph` binaries (x64 and arm64) need at least. Pinned by `test/native-load-error.test.ts`. */
export const REQUIRED_GLIBC = "2.38";

type Ryugraph = typeof import("ryugraph");

/** ELF `e_machine` values, by the name Node uses in `process.arch`. */
const ELF_MACHINES: Readonly<Record<number, string>> = { 62: "x64", 183: "arm64" };

/**
 * The CPU architecture an ELF file is built for, in Node's `process.arch` spelling (`x64`, `arm64`),
 * `"unknown"` for an ELF file of another machine, and `null` when the file is not an ELF file or
 * cannot be read (macOS and Windows binaries are not ELF; no claim is made about them).
 */
export function elfArchitecture(file: string): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const head = Buffer.alloc(20);
    if (readSync(fd, head, 0, 20, 0) < 20) return null;
    if (head.readUInt32BE(0) !== 0x7f454c46) return null; // "\x7fELF"
    const machine = head[5] === 2 ? head.readUInt16BE(18) : head.readUInt16LE(18);
    return ELF_MACHINES[machine] ?? "unknown";
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** What {@link describeNativeLoadError} knows about the system besides the error text. Tests inject it. */
export interface NativeLoadContext {
  /** The architecture the loaded `ryujs.node` is built for ({@link elfArchitecture}), or null when unknown. */
  binaryArch?: string | null;
  platform?: string;
  arch?: string;
}

/**
 * What to tell the user about a failure to load the native module: the engine's own text always,
 * plus the cause when it is one we have evidence for:
 *  - the binary is built for another CPU architecture than Node runs on (ELF header read, not guessed);
 *    on Linux ARM64 this is the known upstream packaging error;
 *  - the text names a glibc version the system does not have.
 * Any other failure (a missing file) is passed on with its own text only: guessing a cause for those
 * would send the reader to the wrong place.
 */
export function describeNativeLoadError(err: unknown, context: NativeLoadContext = {}): string {
  const original = err instanceof Error ? err.message : String(err);
  const head = `could not load the graph database engine (the native module of ryugraph): ${original}`;
  const platform = context.platform ?? process.platform;
  const arch = context.arch ?? process.arch;
  const binaryArch = context.binaryArch ?? null;
  if (binaryArch !== null && binaryArch !== arch) {
    const built = binaryArch === "unknown" ? "another architecture" : binaryArch === "x64" ? "x86-64" : binaryArch;
    const where = `the engine's binary (ryujs.node) is built for ${built}, but this machine runs ${arch === "x64" ? "x86-64" : arch}`;
    if (platform === "linux" && arch === "arm64" && binaryArch === "x64") {
      return (
        `${head}\n` +
        `${where}. This is an upstream packaging error: ryugraph 25.9.1 and 25.9.1-asiaostrich.2 ship their x86-64 binary under the Linux arm64 file name ` +
        `(predictable-labs/ryugraph#48). The loader's "No such file or directory" ` +
        `is how glibc reports a binary of the wrong architecture; the file is there. ` +
        `Fix: install an engramgraph release whose ryugraph is 25.9.1-asiaostrich.3 or newer, which ships a real arm64 binary. ` +
        `Until then, workaround: run egr as x86-64, for example in Docker with "--platform linux/amd64" on an image with glibc ${REQUIRED_GLIBC} or newer ` +
        `(node:22-trixie works; the default node:22 image is Debian 12 and is too old), at the cost of emulation on ARM64 hardware. ` +
        `On macOS, Windows x64 and Linux x64 egr runs natively.`
      );
    }
    return `${head}\n${where}. A binary of the wrong architecture cannot be loaded; reinstall egr on this machine so its native module is built or fetched for ${arch}.`;
  }
  const glibc = /version [`'"]?GLIBC_(\d+(?:\.\d+)+)[`'"]? not found/.exec(original);
  if (!glibc) return head;
  return (
    `${head}\n` +
    `This usually means the system's glibc is too old: the engine's Linux binary (x64 and arm64) needs glibc ${REQUIRED_GLIBC} or newer ` +
    `(the loader names GLIBC_${glibc[1]}). Check with "ldd --version". ` +
    `Debian 12 "bookworm" (glibc 2.36) and Ubuntu 22.04 (2.35) are too old; Debian 13 and Ubuntu 24.04 are new enough. ` +
    `Run egr on a newer distribution, or in a container based on one.`
  );
}

let loaded: Ryugraph | undefined;

/**
 * The `ryugraph` module, loaded on first use. A failure to load throws an `Error` whose message is
 * {@link describeNativeLoadError} and whose `cause` is the engine's own error; it is not cached, so a
 * later call tries again.
 */
export function loadRyugraph(): Ryugraph {
  if (loaded) return loaded;
  try {
    loaded = createRequire(import.meta.url)("ryugraph") as Ryugraph;
    return loaded;
  } catch (err) {
    throw new Error(describeNativeLoadError(err, { binaryArch: installedBinaryArchitecture() }), { cause: err });
  }
}

/** The architecture of the `ryujs.node` that `require("ryugraph")` loads, or null when it cannot be found. */
function installedBinaryArchitecture(): string | null {
  try {
    return elfArchitecture(join(dirname(createRequire(import.meta.url).resolve("ryugraph")), "ryujs.node"));
  } catch {
    return null;
  }
}
