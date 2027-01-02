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

/**
 * A minified build output, by its own name: `bootstrap.bundle.min.js`, `site.min.css`. The pattern allows no `/` after
 * `.min.`, so it can only match in the file's name: a folder named `x.min.y` does not count.
 */
export function isMinifiedPath(file: string): boolean {
  return /\.min\.[^./]*(?:\.[^./]*)*$/i.test(toPosixPath(file));
}

/** One character (code point): what a minifier names things. */
export function isSingleCharName(name: string): boolean {
  return [...name].length === 1;
}

export type NoiseKind = "generic-name" | "build-tooling" | "minified-file" | "single-char-name";

/** What a topic forgives; see {@link noiseKind}. */
export interface Forgiven {
  tooling?: boolean;
  genericName?: boolean;
  minified?: boolean;
  singleChar?: boolean;
}

/**
 * The two rules about what a file or a name looks like, whatever it means: a minified file and a one-character name.
 * They are apart from {@link noiseKind} because a class is judged by these two only (a class called `Config` or `Error`
 * is a real part of a project, a class of a minified bundle is not).
 */
export function shapeNoiseKind(name: string, file: string | null, forgive: Forgiven = {}): NoiseKind | undefined {
  if (file !== null && isMinifiedPath(file) && !forgive.minified) return "minified-file";
  if (isSingleCharName(name) && !forgive.singleChar) return "single-char-name";
  return undefined;
}

/**
 * Why a function is pushed down, or `undefined` when it is not. `forgive` is for a caller that was asked about
 * something (`explore` with a topic); a ranking with no question forgives nothing. The first rule that holds is the one
 * named.
 */
export function noiseKind(name: string, file: string | null, forgive: Forgiven = {}): NoiseKind | undefined {
  if (file !== null && isToolingPath(file) && !forgive.tooling) return "build-tooling";
  if (GENERIC_NAMES.has(name.toLowerCase()) && !forgive.genericName) return "generic-name";
  return shapeNoiseKind(name, file, forgive);
}
