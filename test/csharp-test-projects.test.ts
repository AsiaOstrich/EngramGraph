// SPDX-License-Identifier: MIT
// dev-platform #499: a C# test project is a folder named `<Project>.UnitTests`, not `test` / `tests`.
import { it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { isTestPath } from "../src/code-graph/test-path.js";
import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";

/**
 * Before this, `isTestPath` knew only a folder named exactly `test` / `tests` / `__tests__` ... and a file named
 * `*Tests.cs`. A C# test project lives in a folder like `src/MudBlazor.UnitTests/`, and the mocks, helpers and test
 * components in it are not named like a test, so on MudBlazor 24 of 72 `.cs` files of its test projects were told as
 * product code: `affected-tests` did not list them and `diff-impact` called their calls "non-test callers".
 *
 * The fixture (a repository of its own, committed, indexed with the BUILT `egr`; then one product line is edited):
 *
 *   src/Shop/Pricing.cs                          product: Pricing.Total (the line that changes)
 *   src/Shop.UnitTests/Mocks/FakeRepo.cs         a test project: calls Pricing.Total, is NOT named like a test
 *   src/Shop.UnitTests.Shared/Mocks/FakeCart.cs  a second test project folder ("UnitTests" is one dot-part of three)
 *   src/Shop.TestAdapter/Adapter.cs              PRODUCT code (BenchmarkDotNet.TestAdapter's shape): calls Pricing.Total
 */

let built: BuiltEgr;
let work: string;

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
  return { ...env, ...extra };
}

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
    { cwd, encoding: "utf8", env: cleanEnv(), stdio: ["ignore", "pipe", "pipe"] },
  );
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
}

const PRICING = (n: number): string =>
  ["namespace Shop", "{", "    public class Pricing", "    {", "        public static int Total(int a, int b)", "        {", `            return a + b + ${n};`, "        }", "    }", "}", ""].join("\n");
const CALLER = (ns: string, cls: string, method: string): string =>
  [`namespace ${ns}`, "{", `    public class ${cls}`, "    {", `        public int ${method}()`, "        {", "            return Pricing.Total(1, 2);", "        }", "    }", "}", ""].join("\n");

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** A fresh repository: base commit, `egr index`, then the product line edited (not committed). */
function fixture(): { egr(args: string[]): Run } {
  const dir = join(work, `case-${++seq}`);
  const repo = join(dir, "repo");
  const db = join(dir, "graph.db");
  const files: Record<string, string> = {
    "src/Shop/Pricing.cs": PRICING(0),
    "src/Shop.UnitTests/Mocks/FakeRepo.cs": CALLER("Shop.UnitTests.Mocks", "FakeRepo", "Seed"),
    "src/Shop.UnitTests.Shared/Mocks/FakeCart.cs": CALLER("Shop.UnitTests.Shared.Mocks", "FakeCart", "Fill"),
    "src/Shop.TestAdapter/Adapter.cs": CALLER("Shop.TestAdapter", "Adapter", "Run"),
  };
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    writeFileSync(join(repo, rel), text);
  }
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const egr = (args: string[]): Run => {
    const r = spawnSync(process.execPath, [built.cli, ...args], { encoding: "utf8", env: cleanEnv({ ENGRAM_DB: db }), cwd: repo, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const idx = egr(["index", repo]);
  if (idx.status !== 0) throw new Error(`fixture index failed: ${idx.stderr}`);
  writeFileSync(join(repo, "src/Shop/Pricing.cs"), PRICING(1));
  const re = egr(["index", repo, "--incremental"]);
  if (re.status !== 0) throw new Error(`fixture re-index failed: ${re.stderr}`);
  return { egr };
}
let seq = 0;

beforeAll(() => {
  built = buildEgr();
  work = realpathSync.native(mkdtempSync(join(tmpdir(), "egr-csharp-test-projects-")));
}, 120_000);

afterAll(() => {
  built?.cleanup();
  if (work) rmSync(work, { recursive: true, force: true });
});

it("egr affected-tests counts a file of a <Project>.UnitTests folder as a test, and a <Project>.TestAdapter folder as product code [csharp-test-project-affected-tests]", () => {
  const fx = fixture();
  const r = fx.egr(["affected-tests", "HEAD", "--json"]);
  expect(r.status, r.stderr).toBe(0);
  const out = JSON.parse(r.stdout) as { tests: Array<{ file: string; reaches: Array<{ function: string; via: string[] }> }> };
  // Both test-project folders are listed, with the function they go through; the adapter is not.
  expect(out.tests.map((t) => t.file).sort()).toEqual(["src/Shop.UnitTests.Shared/Mocks/FakeCart.cs", "src/Shop.UnitTests/Mocks/FakeRepo.cs"]);
  const repo = out.tests.find((t) => t.file === "src/Shop.UnitTests/Mocks/FakeRepo.cs")!;
  expect(repo.reaches).toEqual([expect.objectContaining({ function: "Total", via: ["Seed"] })]);
  expect(r.stdout).not.toContain("Adapter.cs");
});

it("egr diff-impact marks the callers in a .UnitTests folder as tests and the caller in a .TestAdapter folder as not [csharp-test-project-diff-impact]", () => {
  const fx = fixture();
  const r = fx.egr(["diff-impact", "HEAD", "--json"]);
  expect(r.status, r.stderr).toBe(0);
  const out = JSON.parse(r.stdout) as { functions: Array<{ name: string; hasTestCaller: boolean; callers: Array<{ file: string; isTest: boolean }> }> };
  const total = out.functions.find((f) => f.name === "Total")!;
  const byFile = Object.fromEntries(total.callers.map((c) => [c.file, c.isTest]));
  expect(byFile).toEqual({
    "src/Shop.UnitTests/Mocks/FakeRepo.cs": true,
    "src/Shop.UnitTests.Shared/Mocks/FakeCart.cs": true,
    "src/Shop.TestAdapter/Adapter.cs": false,
  });
  expect(total.hasTestCaller).toBe(true);
});

it("isTestPath: a folder part named Tests / Test / UnitTests / IntegrationTests / FunctionalTests, in any case, marks a .NET source file as test code [csharp-test-project-parts]", () => {
  for (const f of [
    "src/MudBlazor.UnitTests/Mocks/X.cs",
    "src/MudBlazor.UnitTests.Shared/Mocks/Y.cs",
    "src/MudBlazor.UnitTests/Extensions/Z.cs",
    "src/Shop.Tests/Helper.cs",
    "src/Shop.Test/Helper.cs",
    "src/Shop.IntegrationTests/Db/Fixture.cs",
    "src/Shop.FunctionalTests.Api/Client.cs",
    "src/Shop.Tests.Common/Builders/Order.cs",
    "src/shop.unittests/Mocks/lower.cs",
    "src/SHOP.UNITTESTS/Mocks/UPPER.cs",
    "src/Shop.UnitTests/Pages/Counter.razor",
    "src/Shop.UnitTests/Pages/Counter.cshtml",
    "src/Shop.UnitTests/Module.fs",
    "src/Shop.UnitTests/Module.vb",
    "UnitTests/NoDot.cs",
    "src\\Shop.UnitTests\\Mocks\\Windows.cs",
  ]) expect(isTestPath(f), f).toBe(true);
});

it("isTestPath: a folder part that only CONTAINS test, a product folder, or the file name alone is not a test project [csharp-test-project-counterexamples]", () => {
  for (const f of [
    "src/BenchmarkDotNet.TestAdapter/Adapter.cs",
    "src/Shop.Testing/Helper.cs",
    "src/Shop.Contest/X.cs",
    "src/Shop.Latest/X.cs",
    "src/Shop.Protests/X.cs",
    "src/Shop.UnitTestsRunner/X.cs",
    "src/Shop/Pricing.cs",
    "src/Shop/Tests.Helper.cs", // the file name is not a folder part; a file named `...Tests.cs` is the other rule
  ]) expect(isTestPath(f), f).toBe(false);
});

it("isTestPath: the dotted-folder rule is for .NET source files only, so a dot in another ecosystem's folder name is not a test [csharp-test-project-scope]", () => {
  for (const f of ["vendor/gopkg.in/check.v1/check.go", "vendor/jquery.test/jquery.js", "src/foo.tests/lib.py", "src/com.acme.unittests/Main.java", "src/Shop.UnitTests/appsettings.json", "src/Shop.UnitTests/Shop.UnitTests.csproj"]) {
    expect(isTestPath(f), f).toBe(false);
  }
});
