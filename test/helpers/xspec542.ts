// SPDX-License-Identifier: MIT
// implements XSPEC-542
import { spawnSync } from "node:child_process";

/** Environment for a child process: no GIT_* variable of ours reaches a throwaway repository (a hook exports them). */
export function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
  delete env.CLAUDE_CONFIG_DIR;
  delete env.ENGRAM_DB;
  return { ...env, ...extra };
}

export function git(cwd: string, ...args: string[]): string {
  const r = spawnSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
    { cwd, encoding: "utf8", env: cleanEnv(), stdio: ["ignore", "pipe", "pipe"] },
  );
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

export interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Run the built CLI; `input` goes to its stdin (a closed stdin when absent). */
export function runCli(cli: string, args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; input?: string }): Run {
  const r = spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    cwd: opts.cwd,
    env: opts.env ?? cleanEnv(),
    input: opts.input ?? "",
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 120_000,
    killSignal: "SIGKILL",
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
