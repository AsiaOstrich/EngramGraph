// SPDX-License-Identifier: MIT
/**
 * Run `npm <args>` as a child process on any platform. On Windows npm is `npm.cmd`, which Node only starts through a
 * shell (`spawn("npm")` fails with ENOENT before the script runs); each argument is quoted for that shell.
 */
import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from "node:child_process";

export function runNpm(args: string[], opts: Omit<SpawnSyncOptionsWithStringEncoding, "encoding">): SpawnSyncReturns<string> {
  const options = { ...opts, encoding: "utf8" as const };
  if (process.platform !== "win32") return spawnSync("npm", args, options);
  return spawnSync(["npm", ...args.map((a) => `"${a}"`)].join(" "), { ...options, shell: true });
}
