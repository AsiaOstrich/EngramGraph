#!/usr/bin/env node
// SPDX-License-Identifier: MIT
//
// 增量索引＝重建 閘門（release gate: an incremental index must equal a rebuild）
//
// 它防的是什麼：
//   `egr index --incremental` 只重讀改過的檔案，`egr index --clean` 整個重建。兩者做出來的圖必須相同；
//   不同就代表有人查到的是過期或缺漏的答案，而且沒有任何訊息會說。單元測試只試作者想得到的改法，
//   真實的提交紀錄會帶來作者沒想到的組合（同時改名、刪檔、搬函式）。
//   想法來自 arXiv 2607.25431：拿真實的變更歷史逐次重播，與從頭計算的結果比對。
//
// 它怎麼做：
//   把一個 repo 的最近 N 個提交依序 checkout 到暫存複本。每一步：同一個圖做一次增量索引，另一個圖整個重建，
//   再逐表逐列比對兩個圖（所有節點表與關係表、所有欄位）。來源 repo 只讀，全部在暫存區進行。
//
// 用法：
//   node scripts/check-incremental-equals-rebuild.mjs              重播這個 repo 的最近 10 個提交（約 45 秒）
//   node scripts/check-incremental-equals-rebuild.mjs --self-test  只驗判別式自己（合成的 repo，含對照組）
//   選項：--repo <dir>   要重播的 repo（預設：這個 repo）
//         --steps <N>    重播幾個提交（預設 10）
//         --paths a,b    只取動到這些路徑的提交（預設 src,test；--paths "" 表示不篩選）
//         --docs         兩邊都連文件一起索引
//         --cli <file>   用哪一份 egr（預設 dist/cli/index.js；要先 npm run build）
//         --json         機器可讀輸出
//
// 退出碼：0 每一步都相同｜1 有差異｜2 量不到（沒有建置產物、歷史太短或是淺層 clone、圖是空的、egr 執行失敗）
//   2 也是不通過：「量不到就放行」會讓淺層 checkout 變成永遠綠。

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_CLI = join(REPO_ROOT, "dist", "cli", "index.js");

// 在 git hook 裡執行時，git 會帶著 GIT_DIR／GIT_INDEX_FILE 等變數，它們比 `-C` 優先：下面的 checkout 與 commit 會落在使用者真正的 repo。
// 一開始就清掉，子行程（git 與 egr）都不會繼承。
for (const name of execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" }).split("\n")) {
  if (name) delete process.env[name];
}

/** 量不到（退出碼 2），和「量到了、不相同」（退出碼 1）是兩件事。 */
class CannotMeasure extends Error {}

const git = (cwd, ...args) => {
  try {
    return execFileSync("git", ["-C", cwd, "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8", maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (e) {
    throw new CannotMeasure(`git ${args.slice(0, 2).join(" ")}: ${String(e.stderr || e.message).trim().slice(0, 300)}`);
  }
};

/** 建置產物比原始碼舊時不量：那會拿上一個版本比對，然後說這一版通過（同 test/helpers/dist-freshness.ts 擋的事）。 */
function refuseStaleBuild() {
  if (!existsSync(DEFAULT_CLI)) return; // replay() 會說「先跑 npm run build」
  const built = statSync(DEFAULT_CLI).mtimeMs;
  const src = join(REPO_ROOT, "src");
  const newer = readdirSync(src, { recursive: true, withFileTypes: true }).find((e) => e.isFile() && statSync(join(e.parentPath, e.name)).mtimeMs > built);
  if (newer) throw new CannotMeasure(`dist/ 比 ${join(newer.parentPath, newer.name)} 舊，量到的會是上一個版本；先跑 npm run build`);
}

/** 一份圖的全部內容：表名 → 排序過的列。欄位全部比對，只去掉引擎自己的內部鍵（底線開頭）。 */
async function dump(GraphConnection, db) {
  const conn = GraphConnection.open(db, { readOnly: true });
  try {
    const row = (o) => JSON.stringify(Object.entries(o).filter(([k]) => !k.startsWith("_")).sort(([a], [b]) => (a < b ? -1 : 1)), (_k, v) => (typeof v === "bigint" ? String(v) : v));
    const out = new Map();
    for (const t of await conn.query("CALL show_tables() RETURN *")) {
      const rows =
        t.type === "NODE"
          ? (await conn.query(`MATCH (n:\`${t.name}\`) RETURN n`)).map((x) => row(x.n))
          : (await conn.query(`MATCH (a)-[r:\`${t.name}\`]->(b) RETURN a.id AS a, r, b.id AS b`)).map((x) => `${x.a} -> ${x.b} ${row(x.r)}`);
      out.set(t.name, rows.sort());
    }
    return out;
  } finally {
    await conn.close();
  }
}

/** `a` 有而 `b` 沒有的列（重複的列要算次數：多一條一樣的邊也是差異）。 */
function extra(a, b) {
  const left = new Map();
  for (const x of b) left.set(x, (left.get(x) ?? 0) + 1);
  return a.filter((x) => {
    const n = left.get(x) ?? 0;
    if (n > 0) left.set(x, n - 1);
    return n === 0;
  });
}

/**
 * 重播並比對。`skipIncremental` 只給自測用：那幾步不做增量索引，圖停在舊的內容，比對必須抓到。
 * 回傳每一步的結果；量不到就丟 CannotMeasure。
 */
async function replay({ repo, steps, paths, docs, cli, skipIncremental = false, log = () => {} }) {
  if (!existsSync(cli)) throw new CannotMeasure(`找不到 ${cli}，先跑 npm run build`);
  const lib = join(dirname(cli), "..", "index.js");
  if (!existsSync(lib)) throw new CannotMeasure(`找不到 ${lib}，先跑 npm run build`);
  const { GraphConnection } = await import(pathToFileURL(lib).href);

  const work = realpathSync.native(mkdtempSync(join(tmpdir(), "egr-replay-")));
  try {
    const tree = join(work, "tree");
    if (git(repo, "rev-parse", "--is-shallow-repository") === "true") throw new CannotMeasure(`${repo} 是淺層 clone，沒有歷史可以重播（CI 的 checkout 要 fetch-depth: 0）`);
    git(work, "clone", "-q", "--shared", "--no-checkout", repo, tree);
    // 在 repo 本身查 HEAD：clone 的 HEAD 在 detached 的來源上可能指到別的分支。
    const head = git(repo, "rev-parse", "HEAD");
    const commits = git(tree, "log", "--first-parent", "--format=%H", "-n", String(steps + 1), head, "--", ...paths).split("\n").filter(Boolean).reverse();
    if (commits.length < 2) throw new CannotMeasure(`只有 ${commits.length} 個提交動到 ${paths.join(", ") || "任何檔案"}，至少要 2 個`);

    const index = (db, flag) => {
      const started = Date.now();
      const r = spawnSync(process.execPath, [cli, "index", tree, flag, ...(docs ? ["--docs"] : []), "--json"], {
        cwd: work,
        encoding: "utf8",
        maxBuffer: 1 << 30,
        env: { ...process.env, ENGRAM_DB: db },
      });
      if (r.status !== 0) throw new CannotMeasure(`egr index ${flag} 結束碼 ${r.status}：${(r.stderr || String(r.error ?? "")).trim().slice(0, 400)}`);
      return { mode: JSON.parse(r.stdout).incremental?.mode, ms: Date.now() - started };
    };
    const incDb = join(work, "inc", "graph.db");
    const fullDb = join(work, "full", "graph.db");
    mkdirSync(dirname(incDb));
    mkdirSync(dirname(fullDb));

    git(tree, "checkout", "-q", "--detach", commits[0]);
    index(incDb, "--incremental");
    const results = [];
    for (const commit of commits.slice(1)) {
      git(tree, "checkout", "-q", "--detach", commit);
      const inc = skipIncremental ? { mode: "skipped", ms: 0 } : index(incDb, "--incremental");
      const full = index(fullDb, "--clean");
      const a = await dump(GraphConnection, incDb);
      const b = await dump(GraphConnection, fullDb);
      const tables = [];
      let rows = 0;
      for (const name of new Set([...a.keys(), ...b.keys()])) {
        const x = a.get(name) ?? [];
        const y = b.get(name) ?? [];
        rows += y.length;
        const onlyIncremental = extra(x, y);
        const onlyRebuild = extra(y, x);
        if (onlyIncremental.length + onlyRebuild.length > 0) tables.push({ name, onlyIncremental: onlyIncremental.length, onlyRebuild: onlyRebuild.length, examples: [...onlyIncremental.slice(0, 2).map((s) => `多 ${s.slice(0, 200)}`), ...onlyRebuild.slice(0, 2).map((s) => `缺 ${s.slice(0, 200)}`)] });
      }
      const step = { commit: commit.slice(0, 8), mode: inc.mode, rows, differences: tables.reduce((n, t) => n + t.onlyIncremental + t.onlyRebuild, 0), tables, incrementalMs: inc.ms, rebuildMs: full.ms };
      results.push(step);
      log(`${step.differences === 0 ? "✓" : "✗"} ${step.commit} ${step.mode}：${rows} 列，差異 ${step.differences}（增量 ${inc.ms} ms，重建 ${full.ms} ms）${tables.map((t) => `\n    ${t.name}：增量多 ${t.onlyIncremental}、少 ${t.onlyRebuild}${t.examples.map((e) => `\n      ${e}`).join("")}`).join("")}`);
    }
    // 兩個空的圖永遠相同，那不是通過。
    if (results.every((r) => r.rows === 0)) throw new CannotMeasure("每一步的圖都是空的，比不出任何事");
    // 每一步都退回整份重建的話，量到的是「重建＝重建」。
    if (!skipIncremental && !results.some((r) => r.mode === "incremental")) throw new CannotMeasure(`沒有任何一步真的走增量（模式：${[...new Set(results.map((r) => r.mode))].join(", ")}），等於拿重建比重建`);
    return results;
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/** 合成的 repo：改內容、搬函式、改名、刪檔、加檔，每種一個提交。 */
function syntheticRepo(dir, { commits = 6 } = {}) {
  mkdirSync(join(dir, "src"), { recursive: true });
  const write = (name, text) => writeFileSync(join(dir, "src", name), text);
  const run = (...a) => git(dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a);
  git(dir, "init", "-q");
  const edits = [
    () => { write("a.ts", `import { hello } from "./b.js";\nexport function greet() { return hello(); }\n`); write("b.ts", "export function hello() { return 1; }\nexport function bye() { return 2; }\n"); },
    () => write("b.ts", "// moved down\n\nexport function hello() { return bye(); }\nexport function bye() { return 2; }\n"),
    () => write("c.ts", `import { greet } from "./a.js";\nexport class Door { open() { return greet(); } }\n`),
    () => { renameSync(join(dir, "src", "b.ts"), join(dir, "src", "d.ts")); write("a.ts", `import { hello } from "./d.js";\nexport function greet() { return hello(); }\n`); },
    () => rmSync(join(dir, "src", "c.ts")),
    () => write("d.ts", "export function hello() { return 1; }\n"),
  ];
  edits.slice(0, commits).forEach((edit, i) => { edit(); run("add", "-A"); run("commit", "-q", "-m", `step ${i}`); });
}

async function selfTest(cli) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "egr-replay-self-")));
  const failed = [];
  const arm = async (name, want, fn) => {
    let got;
    try {
      const results = await fn();
      got = results.some((r) => r.differences > 0) ? 1 : 0;
    } catch (e) {
      if (!(e instanceof CannotMeasure)) throw e;
      got = 2;
    }
    console.log(`${got === want ? "✓" : "✗"} ${name}：預期 ${want}，得到 ${got}`);
    if (got !== want) failed.push(name);
  };
  try {
    const many = join(base, "many");
    syntheticRepo(many);
    const one = join(base, "one");
    syntheticRepo(one, { commits: 1 });
    const common = { steps: 20, paths: [], docs: false, cli };
    await arm("改內容、搬函式、改名、刪檔、加檔：增量＝重建", 0, () => replay({ ...common, repo: many }));
    await arm("對照組：故意不做增量，必須抓到差異", 1, () => replay({ ...common, repo: many, skipIncremental: true }));
    await arm("只有一個提交：量不到", 2, () => replay({ ...common, repo: one }));
    await arm("沒有建置產物：量不到", 2, () => replay({ ...common, repo: many, cli: join(base, "no", "cli", "index.js") }));
    const shallow = join(base, "shallow");
    git(base, "clone", "-q", "--depth", "1", pathToFileURL(many).href, shallow);
    await arm("淺層 clone：量不到", 2, () => replay({ ...common, repo: shallow }));
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  if (failed.length > 0) {
    console.error(`自測失敗：${failed.join("；")}`);
    return 1;
  }
  console.log("自測通過");
  return 0;
}

async function main() {
  const argv = process.argv.slice(2);
  const value = (flag, fallback) => {
    const i = argv.indexOf(flag);
    if (i < 0) return fallback;
    if (argv[i + 1] === undefined || argv[i + 1].startsWith("--")) throw new CannotMeasure(`${flag} 後面要有值`);
    return argv[i + 1];
  };
  const known = new Set(["--self-test", "--docs", "--json", "--repo", "--steps", "--paths", "--cli"]);
  const unknown = argv.find((a) => a.startsWith("--") && !known.has(a));
  if (unknown) throw new CannotMeasure(`不認得的選項 ${unknown}`);
  const cli = resolve(value("--cli", DEFAULT_CLI));
  if (cli === DEFAULT_CLI) refuseStaleBuild();
  if (argv.includes("--self-test")) return selfTest(cli);

  const steps = Number(value("--steps", "10"));
  if (!Number.isInteger(steps) || steps < 1) throw new CannotMeasure("--steps 要是 1 以上的整數");
  const json = argv.includes("--json");
  const results = await replay({
    repo: resolve(value("--repo", REPO_ROOT)),
    steps,
    paths: value("--paths", "src,test").split(",").filter(Boolean),
    docs: argv.includes("--docs"),
    cli,
    log: json ? undefined : (line) => console.log(line),
  });
  const bad = results.filter((r) => r.differences > 0);
  if (json) console.log(JSON.stringify({ steps: results.length, identical: results.length - bad.length, results }, null, 2));
  else console.log(`${bad.length === 0 ? "✓" : "✗"} ${results.length - bad.length}/${results.length} 步相同（真的走增量的 ${results.filter((r) => r.mode === "incremental").length} 步）`);
  return bad.length === 0 ? 0 : 1;
}

main().then(
  (code) => { process.exitCode = code; },
  (e) => {
    console.error(e instanceof CannotMeasure ? `量不到：${e.message}` : e);
    process.exitCode = 2;
  },
);
