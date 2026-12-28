// SPDX-License-Identifier: MIT
/**
 * Small projects for tests that ask the built CLI: write the files, `egr index`, then `egr callees` / `egr callers`,
 * each project with its own directory, home and graph.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { buildEgr, type BuiltEgr } from "./build-cli.js";
import { runEgr } from "./run-egr.js";

export interface EgrProject {
  /** The graph file of the project. */
  db: string;
  put(rel: string, content: string): void;
  remove(rel: string): void;
  /** `egr index <project>`, which has to succeed; its output. */
  index(...extra: string[]): string;
  /** `egr index` of one directory of the project instead of the whole. */
  indexDir(rel: string, ...extra: string[]): string;
  /** The ids `egr callees <name>` lists, sorted. */
  callees(name: string, ...extra: string[]): string[];
  callers(name: string, ...extra: string[]): string[];
  egr(...args: string[]): { status: number | null; stdout: string; stderr: string };
}

export interface EgrProjects {
  /** A new project with these files, not indexed yet. */
  project(files: Record<string, string>): EgrProject;
  /** The same, indexed. */
  indexed(files: Record<string, string>): EgrProject;
  cleanup(): void;
}

export function egrProjects(prefix: string): EgrProjects {
  const built: BuiltEgr = buildEgr();
  const work = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  const home = join(work, "home");
  mkdirSync(home);
  // git's own variables (set inside a hook) would send every git call below to the real repository
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" }).split("\n")) if (name.trim()) delete env[name.trim()];
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    GIT_CONFIG_GLOBAL: join(home, "empty-gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CEILING_DIRECTORIES: work,
  });
  let n = 0;
  const project = (files: Record<string, string>): EgrProject => {
    const dir = join(work, `p${++n}`);
    const proj = join(dir, "proj");
    mkdirSync(proj, { recursive: true });
    const childEnv = { ...env, ENGRAM_DB: join(dir, "g.db") };
    const egr = (...args: string[]) => runEgr(built.cli, args, { env: childEnv, cwd: dir });
    const ok = (...args: string[]): string => {
      const r = egr(...args);
      if (r.status !== 0) throw new Error(`egr ${args.join(" ")} exited ${r.status}: ${r.stderr}`);
      return r.stdout;
    };
    const ids = (...args: string[]): string[] => (JSON.parse(ok(...args, "--json")) as Array<{ id: string }>).map((x) => x.id).sort();
    const put = (rel: string, content: string): void => {
      const full = join(proj, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    };
    for (const [rel, content] of Object.entries(files)) put(rel, content);
    return { db: childEnv.ENGRAM_DB, put, remove: (rel) => rmSync(join(proj, rel)), egr, index: (...extra) => ok("index", proj, ...extra), indexDir: (rel, ...extra) => ok("index", join(proj, rel), ...extra), callees: (name, ...extra) => ids("callees", name, ...extra), callers: (name, ...extra) => ids("callers", name, ...extra) };
  };
  return {
    project,
    indexed: (files) => {
      const p = project(files);
      p.index();
      return p;
    },
    cleanup: () => {
      rmSync(work, { recursive: true, force: true });
      built.cleanup();
    },
  };
}
