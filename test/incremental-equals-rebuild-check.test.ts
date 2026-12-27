// SPDX-License-Identifier: MIT
// The release gate "an incremental index equals a rebuild" (scripts/check-incremental-equals-rebuild.mjs), run as publish.yml and ci.yml run it.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { buildEgr, REPO_ROOT, type BuiltEgr } from "./helpers/build-cli.js";

const SCRIPT = join(REPO_ROOT, "scripts", "check-incremental-equals-rebuild.mjs");
let built: BuiltEgr;
let work: string;
let repo: string;

/** Without the variables git exports to a hook: the fixture commits must not land in the repository whose hook runs this suite. */
const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
for (const n of execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8", env: process.env }).split("\n")) delete cleanEnv[n];

function commitFile(dir: string, body: string) {
  const git = (...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...a], { stdio: "pipe", env: cleanEnv });
  mkdirSync(dir, { recursive: true });
  git("init", "-q");
  writeFileSync(join(dir, "a.ts"), `export function main() { ${body} }\n`);
  git("add", "-A");
  git("commit", "-q", "-m", body);
}

function check(args: string[], env: NodeJS.ProcessEnv = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", cwd: work, timeout: 110_000, env: { ...cleanEnv, ...env } });
  return { code: r.status, out: r.stdout + r.stderr };
}

beforeAll(() => {
  built = buildEgr({ lib: true });
  work = mkdtempSync(join(tmpdir(), "egr-inc-gate-"));
  repo = join(work, "repo");
  for (const body of ["return 1;", "return helper(); } export function helper() { return 2;", "return 3;"]) commitFile(repo, body);
}, 120_000);

afterAll(() => {
  built?.cleanup();
  if (work) rmSync(work, { recursive: true, force: true });
});

describe("release gate: an incremental index equals a rebuild", () => {
  it("[inc-rebuild-self-test] the script's own arms hold, the arm with the skipped incremental index among them", () => {
    const r = check(["--self-test", "--cli", built.cli]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("對照組：故意不做增量，必須抓到差異：預期 1，得到 1");
  }, 120_000);

  it("[inc-rebuild-same] with this egr every replayed commit gives the same graph: exit 0", () => {
    const r = check(["--repo", repo, "--paths", "", "--cli", built.cli, "--json"]);
    expect(r.code, r.out).toBe(0);
    const j = JSON.parse(r.out);
    expect([j.steps, j.identical]).toEqual([2, 2]);
    expect(j.results.every((s: { mode: string; rows: number }) => s.mode === "incremental" && s.rows > 0)).toBe(true);
  }, 120_000);

  it("[inc-rebuild-broken-egr] an egr whose incremental index keeps the old content is refused: exit 1, and the table is named", () => {
    // Stands in for a released egr with the defect: the first incremental run is real, every later one says it worked and does nothing.
    const fake = join(work, "fake", "cli", "index.js");
    mkdirSync(dirname(fake), { recursive: true });
    writeFileSync(join(work, "fake", "package.json"), '{"type":"module"}');
    writeFileSync(join(work, "fake", "index.js"), `export * from ${JSON.stringify(pathToFileURL(join(dirname(dirname(built.cli)), "index.js")).href)};\n`);
    writeFileSync(
      fake,
      `import { spawnSync } from "node:child_process"; import { existsSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--incremental") && existsSync(process.env.ENGRAM_DB)) { console.log(JSON.stringify({ incremental: { mode: "incremental" } })); process.exit(0); }
process.exit(spawnSync(process.execPath, [${JSON.stringify(built.cli)}, ...args], { stdio: "inherit" }).status);\n`,
    );
    const r = check(["--repo", repo, "--paths", "", "--cli", fake]);
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain("Function：增量多");
  }, 120_000);

  it("[inc-rebuild-cannot-measure] no commit touches the paths, or an option is misspelt: exit 2, never a pass", () => {
    expect(check(["--repo", repo, "--paths", "no-such-dir", "--cli", built.cli]).code).toBe(2);
    expect(check(["--step", "3", "--cli", built.cli]).code).toBe(2);
  }, 120_000);

  it("[inc-rebuild-stale-build] dist/ older than src/ is refused: the check would measure the previous version and pass", () => {
    const root = join(work, "stale");
    for (const d of ["scripts", "src", "dist/cli"]) mkdirSync(join(root, d), { recursive: true });
    copyFileSync(SCRIPT, join(root, "scripts", "check.mjs"));
    writeFileSync(join(root, "dist", "cli", "index.js"), "");
    writeFileSync(join(root, "src", "a.ts"), "");
    utimesSync(join(root, "dist", "cli", "index.js"), new Date(1_000_000), new Date(1_000_000));
    const r = spawnSync(process.execPath, [join(root, "scripts", "check.mjs")], { encoding: "utf8", env: cleanEnv });
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stderr).toContain("先跑 npm run build");
    expect(r.stderr).toContain("a.ts");
  });

  it("[inc-rebuild-hook-env] run from a git hook (GIT_DIR set), it replays the repository it was given and leaves the hook's repository alone", () => {
    const other = join(work, "other");
    commitFile(other, "return 9;");
    const state = () => ["HEAD", "index"].map((f) => readFileSync(join(other, ".git", f)).toString("hex")).join() + execFileSync("git", ["-C", other, "status", "--porcelain=v2", "--branch"], { encoding: "utf8", env: cleanEnv });
    const before = state();
    const hook = { GIT_DIR: join(other, ".git"), GIT_INDEX_FILE: join(other, ".git", "index") };
    const r = check(["--repo", repo, "--paths", "", "--cli", built.cli, "--json"], hook);
    expect(r.code, r.out).toBe(0);
    expect(JSON.parse(r.out).steps).toBe(2);
    expect(check(["--self-test", "--cli", built.cli], hook).code).toBe(0);
    expect(state()).toBe(before);
  }, 120_000);

  /** The steps of one job of a workflow, comment lines left out. */
  function jobSteps(file: string, name: string): { yml: string; code: string } {
    const yml = readFileSync(join(REPO_ROOT, ".github", "workflows", file), "utf8").replace(/\r\n/g, "\n");
    const job = new RegExp(`\\n {2}${name}:\\n([\\s\\S]*?)(?=\\n {2}[a-z][\\w-]*:\\n|$)`).exec(yml)?.[1] ?? "";
    expect(job, `${file} has no ${name} job`).not.toBe("");
    return { yml, code: job.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n") + "\n" };
  }

  /** Both steps, the self-test first, after the build, on a checkout that has the history they replay. */
  function expectReplaySteps(code: string) {
    expect(code).toMatch(/uses: actions\/checkout@v4\n\s+with:\n\s+fetch-depth: 0/);
    const build = code.indexOf("- run: npm run build\n");
    const self = code.indexOf("- run: npm run check:incremental-rebuild:self-test\n");
    const real = code.indexOf("- run: npm run check:incremental-rebuild\n");
    expect(build).toBeGreaterThan(-1);
    expect(self).toBeGreaterThan(build);
    expect(real).toBeGreaterThan(self);
  }

  it("[inc-rebuild-release] publish.yml runs the self-test and the check, on a full checkout, in a job that `npm publish` waits for", () => {
    const { yml, code } = jobSteps("publish.yml", "consumer-resolution");
    expectReplaySteps(code);
    expect(yml).toMatch(/\n {2}publish:\n[\s\S]*?needs: \[[^\]]*consumer-resolution/);
  });

  it("[inc-rebuild-ci] ci.yml runs them too, on a full checkout, for every pull request and push to main or pretest/**", () => {
    const { yml, code } = jobSteps("ci.yml", "test");
    expectReplaySteps(code);
    expect(yml).toMatch(/\non:\n {2}push:\n {4}(?:#[^\n]*\n {4})*branches: \[main, 'pretest\/\*\*'\]\n {2}pull_request:\n {4}branches: \[main\]\n/);
  });
});
