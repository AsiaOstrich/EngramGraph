/**
 * Loading the graph engine's native module (`ryugraph`), and saying what a failure to load it means
 * (dev-platform #502).
 *
 * The engine is a prebuilt C++ addon. On Linux x64 its binary needs glibc 2.38 or newer (measured:
 * the highest `GLIBC_` symbol version in `ryugraph`'s `prebuilt/ryujs-linux-x64.node` is `GLIBC_2.38`;
 * `test/native-load-error.test.ts` re-measures it against the installed binary, so a `ryugraph`
 * upgrade that changes it fails there). Debian 12 (bookworm, glibc 2.36) and Ubuntu 22.04 (2.35) are
 * older. There Node's `dlopen` fails with
 * "/lib/.../libc.so.6: version `GLIBC_2.38' not found (required by .../ryujs.node)", and before this
 * module that text came out of a static `import` of `ryugraph`: a stack trace at start-up, for every
 * command, saying nothing about what to do.
 *
 * The module is loaded the first time a graph is opened, not when egr starts, so `egr --help` and
 * `egr --version` still answer on such a system and the failure arrives as an ordinary error
 * ("egr: ...") of the command that needed the graph.
 */

import { createRequire } from "node:module";

/** The glibc version the Linux x64 `ryugraph` binary needs at least. Pinned by `test/native-load-error.test.ts`. */
export const REQUIRED_GLIBC = "2.38";

type Ryugraph = typeof import("ryugraph");

/**
 * What to tell the user about a failure to load the native module: the engine's own text always,
 * plus, when that text names a glibc version the system does not have, the cause and the way to check.
 * Any other failure (a binary for another architecture, a missing file) is passed on with its own
 * text only: guessing "glibc" for those would send the reader to the wrong place.
 */
export function describeNativeLoadError(err: unknown): string {
  const original = err instanceof Error ? err.message : String(err);
  const head = `egr could not load its graph database engine (the native module of ryugraph): ${original}`;
  const glibc = /version [`'"]?GLIBC_(\d+(?:\.\d+)+)[`'"]? not found/.exec(original);
  if (!glibc) return head;
  return (
    `${head}\n` +
    `This usually means the system's glibc is too old: the engine's Linux x64 binary needs glibc ${REQUIRED_GLIBC} or newer ` +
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
    throw new Error(describeNativeLoadError(err), { cause: err });
  }
}
