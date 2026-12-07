// SPDX-License-Identifier: MIT
// implements XSPEC-416
/**
 * A `node_modules` for the machine that has the engine but NOT the ALGO extension: every dependency
 * of this repo, with `ryugraph` as a real directory that has no `extensions/` (dev-platform #501:
 * the extension ships inside the ryugraph package, so "no extension" means a ryugraph without it,
 * the way an older ryugraph, or a mirror serving one, looks).
 *
 * ryugraph must be a COPY, not a symlink: node follows a symlink to the real package, whose
 * `extensions/` would still be there. The engine's source tree and its other platforms' binaries
 * (`ryu-source`, `prebuilt`, hundreds of MB) are left out; the engine itself, `ryujs.node`, is copied.
 */
import { cpSync, mkdirSync, readdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";

import { REPO_ROOT } from "./build-cli.js";

export function makeBareNodeModules(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const real = join(REPO_ROOT, "node_modules");
  for (const name of readdirSync(real)) {
    if (name === "@asiaostrich" || name === "ryugraph") continue;
    symlinkSync(join(real, name), join(dir, name), "junction");
  }
  const ryugraph = join(real, "ryugraph");
  cpSync(ryugraph, join(dir, "ryugraph"), {
    recursive: true,
    filter: (src) => !/^[\\/](extensions|ryu-source|prebuilt)([\\/]|$)/.test(src.slice(ryugraph.length)),
  });
}
