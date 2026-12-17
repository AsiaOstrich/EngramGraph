// SPDX-License-Identifier: MIT
// dev-platform #656
/**
 * The built egr as it runs on a machine where some tree-sitter grammar packages did not install.
 *
 * On a Linux ARM64 machine with no compiler, `npm install engramgraph` ends with the ten grammar packages whose
 * `linux-arm64` binary is for another CPU left out of `node_modules` (measured in a `node:22-trixie-slim`
 * `linux/arm64` container: install exit 0, `ls node_modules` has no `tree-sitter-typescript`). This builds that
 * situation on any machine: a `node_modules` of symlinks to this repo's, minus the named packages, and a COPY of
 * the built bundle beside it, so Node resolves the grammars from there and not from the repository next door.
 *
 * `absent` packages are not there at all (what npm leaves). `throwing` packages are there and throw when loaded
 * (a binary that is for another CPU, or a native module built for another Node).
 */
import { cpSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { REPO_ROOT, type BuiltEgr } from "./build-cli.js";

export interface GrammarlessEgr {
  cli: string;
  mcp: string;
}

export function makeGrammarlessEgr(dir: string, built: BuiltEgr, opts: { absent?: string[]; throwing?: string[] }): GrammarlessEgr {
  const absent = new Set(opts.absent ?? []);
  const throwing = opts.throwing ?? [];
  const real = join(REPO_ROOT, "node_modules");
  const nm = join(dir, "node_modules");
  mkdirSync(nm, { recursive: true });
  for (const name of readdirSync(real)) {
    if (absent.has(name) || throwing.includes(name)) continue;
    symlinkSync(join(real, name), join(nm, name), "junction");
  }
  for (const pkg of throwing) {
    mkdirSync(join(nm, pkg), { recursive: true });
    writeFileSync(join(nm, pkg, "package.json"), JSON.stringify({ name: pkg, version: "0.0.0", main: "index.js" }));
    writeFileSync(join(nm, pkg, "index.js"), 'throw new Error("tree-sitter-fake.node: cannot open shared object file: wrong ELF class");\n');
  }
  cpSync(dirname(dirname(built.cli)), join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "grammarless", type: "module" }));
  return { cli: join(dir, "dist", "cli", "index.js"), mcp: join(dir, "dist", "mcp", "stdio.js") };
}
