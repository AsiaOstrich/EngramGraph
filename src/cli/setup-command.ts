// SPDX-License-Identifier: MIT
// implements XSPEC-542 (R1, R2)
/**
 * The `egr setup <agent>` command, as a function: arguments in, the text for stdout and stderr and the exit status out.
 * `cli/index.ts` calls it; it does no printing and no exiting itself, so a test can run it in its own process.
 * A {@link SetupError} (a file that is not valid JSON, a write that did not read back) is thrown, and the CLI's own
 * error path prints it and exits 1.
 */

import { homedir } from "node:os";

import { DEFAULT_HOOK_COMMAND, findOnPath, formatSetupReport, installClaudeCode, removeClaudeCode, resolveTargets, type SetupScope } from "./agent-setup.js";

export interface RunSetupInput {
  agent: string | undefined;
  scope?: string;
  remove?: boolean;
  dir?: string;
  hookCommand?: string;
  cwd?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
}

export interface RunSetupResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export function runSetup(input: RunSetupInput): RunSetupResult {
  const cwd = input.cwd ?? process.cwd();
  const env = input.env ?? process.env;
  if (input.agent === undefined || input.agent === "") throw new Error("setup requires an <agent>: claude-code");
  if (input.agent === "codex") {
    return { stdout: "", stderr: "egr: setup codex is not provided yet (尚未提供); only \"egr setup claude-code\" works, and it changes nothing for Codex\n", exitCode: 1 };
  }
  if (input.agent !== "claude-code") throw new Error(`setup: unknown agent "${input.agent}" (claude-code is the only one provided; codex: 尚未提供)`);
  if (input.scope !== undefined && input.scope !== "project" && input.scope !== "user") throw new Error(`--scope must be "project" or "user" (got "${input.scope}")`);
  const scope: SetupScope = input.scope === "user" ? "user" : "project";
  const targets = resolveTargets({ scope, dir: input.dir ?? cwd, home: input.home ?? homedir(), claudeConfigDir: env.CLAUDE_CONFIG_DIR });
  const hookCommand = input.hookCommand ?? DEFAULT_HOOK_COMMAND;
  if (input.remove) {
    const report = removeClaudeCode({ targets, hookCommand });
    return { stdout: formatSetupReport(report, cwd) + "\n", stderr: "", exitCode: 0 };
  }
  const report = installClaudeCode({ targets, hookCommand });
  const first = hookCommand.trim().split(/\s+/)[0] ?? "";
  if (first !== "" && !first.includes("/") && !first.includes("\\") && findOnPath(first, env.PATH) === null) {
    report.warnings.push(`"${first}" is not on PATH, so the hook would find no command to run; install egr globally (npm i -g engramgraph) or pass --hook-command`);
  }
  return { stdout: formatSetupReport(report, cwd) + "\n", stderr: "", exitCode: 0 };
}
