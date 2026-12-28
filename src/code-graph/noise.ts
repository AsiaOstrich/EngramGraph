// SPDX-License-Identifier: MIT
/**
 * Which functions say nothing about a project, so a ranked list puts them after the ones that do. `explore` and
 * `god-nodes` ask the same rule here, and must not disagree about the same function. Such a function is pushed down
 * (its rank is multiplied by {@link NOISE_FACTOR}), never dropped, and the answer says why.
 */

import { toPosixPath } from "./path-utils.js";

/**
 * A pushed-down result's rank is multiplied by this. 0.1 puts a hub such as `has` (which can hold 2-3x the share of a
 * real match in a small neighbourhood) below the real matches without hiding it when nothing better is left.
 */
export const NOISE_FACTOR = 0.1;

/**
 * Names so common that a function carrying one says nothing about the topic. Deliberately a list and not "short
 * names": gin's answer to "how are requests routed through the middleware chain" is `Use`, `Next` and `addRoute`, so
 * three or four letters is not a sign of noise. Verbs that name a real job (`handle`, `render`, `update`, `create`,
 * `parse`) are not here for the same reason.
 */
export const GENERIC_NAMES: ReadonlySet<string> = new Set([
  "has", "get", "set", "put", "add", "del", "delete", "remove", "save", "load", "read", "write", "open", "close",
  "start", "stop", "run", "do", "is", "new", "init", "main", "config", "error", "log", "on", "off", "emit", "each",
]);

/** Build/tool configuration files: `vite.config.ts`, `woff2-vite-plugins.js`, `eslint.config.mjs`, anything `*.config.*`, anything under `scripts/`. */
const TOOLING_FILE_PATTERNS: readonly RegExp[] = [
  /(?:^|[/._-])(?:vite|vitest|webpack|rollup|eslint|babel|jest|karma|tsup|esbuild|postcss|tailwind|prettier|gulpfile|gruntfile)(?:[._-][^/]*)?\.[cm]?[jt]sx?$/i,
  /\.config\.[^/]+$/i,
  /(?:^|\/)scripts\//,
];

export function isToolingPath(file: string): boolean {
  const p = toPosixPath(file);
  return TOOLING_FILE_PATTERNS.some((re) => re.test(p));
}

export type NoiseKind = "generic-name" | "build-tooling";

/**
 * Why a function is pushed down, or `undefined` when it is not. `forgive` is for a caller that was asked about
 * something (`explore` with a topic); a ranking with no question forgives nothing.
 */
export function noiseKind(name: string, file: string | null, forgive: { tooling?: boolean; genericName?: boolean } = {}): NoiseKind | undefined {
  if (file !== null && isToolingPath(file) && !forgive.tooling) return "build-tooling";
  if (GENERIC_NAMES.has(name.toLowerCase()) && !forgive.genericName) return "generic-name";
  return undefined;
}
