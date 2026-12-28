// SPDX-License-Identifier: MIT
// implements XSPEC-551
/** A git repository in a temporary directory, with its own graph, driven through a built `egr` (see `build-cli.ts`). */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { realPath } from "../../src/code-graph/path-utils.js";

export interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Environment for a child process: no GIT_* variable of ours reaches a throwaway repository. */
export function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
  return { ...env, ...extra };
}

export class ThrowawayRepo {
  readonly work: string;
  readonly dir: string;
  readonly db: string;
  constructor(private readonly cli: string) {
    // `realPath`, as egr does: `realpathSync` keeps a Windows short name, and a path egr prints would not start with it.
    this.work = realPath(mkdtempSync(join(tmpdir(), "egr-xspec551-")));
    this.dir = join(this.work, "repo");
    this.db = join(this.work, "graph.db");
    mkdirSync(this.dir);
    this.git("init", "-q", "-b", "main");
  }

  git(...args: string[]): string {
    const r = spawnSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-c", "core.autocrlf=false", ...args],
      { cwd: this.dir, encoding: "utf8", env: cleanEnv(), stdio: ["ignore", "pipe", "pipe"] },
    );
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout;
  }

  write(file: string, text: string): void {
    const p = join(this.dir, file);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  }

  commit(message = "base"): void {
    this.git("add", "-A");
    this.git("commit", "-q", "-m", message);
  }

  /** `preload`: a module loaded before egr (`node --import`), for tests that watch what it does. */
  egr(args: string[], opts: { env?: Record<string, string>; preload?: string } = {}): RunResult {
    const r = spawnSync(process.execPath, [...(opts.preload ? ["--import", pathToFileURL(opts.preload).href] : []), this.cli, ...args], {
      encoding: "utf8",
      env: cleanEnv({ ENGRAM_DB: this.db, ...opts.env }),
      cwd: this.dir,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  }

  /** Bring the graph up to the files as they are now. */
  index(): void {
    const r = this.egr(["index", this.dir, "--incremental"]);
    if (r.status !== 0) throw new Error(`fixture index failed: ${r.stderr}`);
  }

  remove(): void {
    rmSync(this.work, { recursive: true, force: true });
  }
}
