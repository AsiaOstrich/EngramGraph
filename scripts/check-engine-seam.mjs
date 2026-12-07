#!/usr/bin/env node
// SPDX-License-Identifier: MIT
//
// 引擎接縫閘門（XSPEC-549 R5）
//
// 它防的是什麼：
//   EGR 的圖資料庫引擎（現為 ryugraph）可能有一天換掉（候選：LadybugDB）。
//   換的時候，要改的地方應該是一份看得見的短清單，而不是散在整個 repo 裡、
//   每個都「剛好也 import 了引擎」的檔案。2026-12-07 的 R1 實測就是這樣：
//   LadybugDB 把 `RyuValue` 叫 `LbugValue`，一個型別名字就牽動 4 個檔。
//
// 它怎麼防：
//   只有「引擎層」可以直接引用引擎套件（`ryugraph`）：
//     - src/graph-db/ 底下的檔案
//     - src/structural-memory/algo-extension.ts（要從引擎套件目錄找擴充檔）
//   其他檔案要引擎的型別或功能，一律經由引擎層匯出（例：`EngineValue` 在 graph-db/types.ts）。
//   這支腳本走訪 src/ 與 clients/，列出每個引用引擎套件的檔案，不在允許清單內就紅。
//   「引用」＝程式碼（非註解）裡任何恰好等於套件名的字串字面值（或套件名加子路徑）：
//   `import`、`import type`、`export ... from`、`import("ryugraph")`、`require(...)`、
//   `resolve("ryugraph")`，連同「把名字存成常數再傳出去」都算；註解裡提到的不算。
//
// 允許清單與 docs/engine-dependencies.md 的第 1 節是同一份事實：新增引擎層檔案時，
// 兩邊一起改（本腳本會檢查清單內的檔案確實存在、且真的引用了引擎，避免清單變成擺設）。
//
// 用法：
//   node scripts/check-engine-seam.mjs              檢查
//   node scripts/check-engine-seam.mjs --self-test  只驗判別式自己
//   node scripts/check-engine-seam.mjs --json       機器可讀輸出
//   node scripts/check-engine-seam.mjs --root <dir> 檢查另一份複本（test/engine-seam-check.test.ts 用它在拋棄式複本上加違規）
//
// 退出碼：0 通過｜1 有違規｜2 量不到（走訪不到檔案、允許清單與事實不符）
//   2 也是不通過：「解析不了就放行」會讓弄壞設定變成繞過的方法。

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const rootFlag = argv.indexOf("--root");
const REPO_ROOT = rootFlag >= 0 && argv[rootFlag + 1] ? resolve(argv[rootFlag + 1]) : join(dirname(fileURLToPath(import.meta.url)), "..");

// ═══════════════════════════════════════════════════════════════════════════
// CONFIG
// ═══════════════════════════════════════════════════════════════════════════
const CONFIG = {
  /** 引擎的 npm 套件名（package.json 的別名）。換引擎時用 npm 別名，所以這個名字通常不變。 */
  enginePackage: "ryugraph",
  /** 走訪哪些目錄（相對 repo 根）。clients/ 也算：它是公開 API 的一部分，不能繞過引擎層。 */
  scanDirs: ["src", "clients"],
  /**
   * 允許直接引用引擎套件的檔案（相對 repo 根、正斜線）。以 `/` 結尾＝整個目錄。
   * 與 docs/engine-dependencies.md 第 1 節同步。
   */
  allowed: ["src/graph-db/", "src/structural-memory/algo-extension.ts"],
  skipDirs: ["node_modules", "dist", "build", ".vite", "coverage"],
  extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"],
  /** 走訪至少要看到幾個檔——低於這個數代表走訪器壞了，而那與「全部通過」輸出相同。 */
  minFilesScanned: 60,
};
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 去掉註解，字串字面值原樣保留。用一個小的掃描器而不是正規式：glob 字串 `"**\/*.ts"` 裡的 `/*`
 * 不是註解的開頭，把它當註解會一路吃掉後面的程式碼，而被吃掉的可能正好是一個違規的 import。
 * 樣板字串裡 `${...}` 的巢狀不處理（引用語句不會出現在那裡）。
 */
function stripComments(src) {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === "/" && n === "/") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "/" && n === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end < 0 ? src.length : end + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\") j++;
        else if (src[j] === "\n" && c !== "`") break; // an unterminated ' or " ends at the line (a regex literal, an apostrophe)
        j++;
      }
      out += src.slice(i, Math.min(j + 1, src.length));
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/**
 * 引用引擎套件的地方：程式碼（非註解）裡任何一個「恰好等於套件名」的字串字面值，
 * 或套件名加子路徑（`"ryugraph/sub"`）。這比逐一列舉語法（import／import type／export from／
 * 動態 import／require／createRequire(...).resolve）更嚴：把名字存進常數再傳給 resolve 也抓得到。
 * 回傳每個命中的 { line, text }。
 */
function findEngineReferences(src, pkg) {
  const esc = pkg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const literal = new RegExp(`(["'\`])${esc}(?:/[^"'\`]*)?\\1`);
  const hits = [];
  stripComments(src)
    .split("\n")
    .forEach((text, i) => {
      if (literal.test(text)) hits.push({ line: i + 1, text: text.trim() });
    });
  return hits;
}

function isAllowed(relPath, allowed) {
  return allowed.some((a) => (a.endsWith("/") ? relPath.startsWith(a) : relPath === a));
}

function walk(dir, files, cfg) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (cfg.skipDirs.includes(name)) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, files, cfg);
    else if (cfg.extensions.some((e) => name.endsWith(e))) files.push(full);
  }
}

/** 掃一組 { relPath → source }，回傳 { violations, allowedHits }。純函式，self-test 也用它。 */
export function evaluate(sources, cfg) {
  const violations = [];
  const allowedHits = [];
  for (const [rel, src] of Object.entries(sources)) {
    const hits = findEngineReferences(src, cfg.enginePackage);
    if (hits.length === 0) continue;
    if (isAllowed(rel, cfg.allowed)) allowedHits.push({ file: rel, count: hits.length });
    else for (const h of hits) violations.push({ file: rel, line: h.line, text: h.text });
  }
  return { violations, allowedHits };
}

function selfTest() {
  const cfg = { ...CONFIG, allowed: ["src/graph-db/", "src/structural-memory/algo-extension.ts"] };
  const bad = [
    ['import type { X } from "ryugraph";', "import type"],
    ['import { Database } from "ryugraph";', "import"],
    ['export type { RyuValue } from "ryugraph";', "export from"],
    ['import "ryugraph";', "bare import"],
    ['const m = await import("ryugraph");', "dynamic import"],
    ['type R = typeof import("ryugraph");', "typeof import"],
    ['const r = require("ryugraph");', "require"],
    ['const p = createRequire(import.meta.url).resolve("ryugraph");', "createRequire resolve"],
    ['const r = createRequire(import.meta.url)("ryugraph");', "createRequire call"],
    ["import type { X } from 'ryugraph/sub';", "single quote + subpath"],
    ['const glob = "**/*.ts"; import type { X } from "ryugraph";', "a /* inside a string does not hide what follows"],
    ["const re = /it's/; import type { X } from \"ryugraph\";", "an apostrophe in a regex literal does not hide what follows"],
  ];
  const good = [
    ['// import type { X } from "ryugraph";', "line comment"],
    ['/* import { Database } from "ryugraph"; */', "block comment"],
    ['import { graphConnection } from "../graph-db/connection.js";', "unrelated import"],
    ['const name = "ryugraph-not-an-import";', "name inside a longer string"],
    ['import type { Y } from "ryugraph-other";', "different package"],
    ["const msg = `ryugraph's extension is missing`;", "prose in a template string that starts with the name"],
    ['/* the engine is "ryugraph" */ export const x = 1;', "block comment with a quoted name"],
    ["// it's the engine: import type { X } from \"ryugraph\";", "line comment with an apostrophe"],
  ];
  let failed = 0;
  for (const [src, label] of bad) {
    const { violations } = evaluate({ "src/cli/x.ts": src }, cfg);
    if (violations.length !== 1) {
      console.error(`self-test FAIL (should be flagged): ${label}: ${src}`);
      failed++;
    }
  }
  for (const [src, label] of good) {
    const { violations } = evaluate({ "src/cli/x.ts": src }, cfg);
    if (violations.length !== 0) {
      console.error(`self-test FAIL (should pass): ${label}: ${src}`);
      failed++;
    }
  }
  // 允許清單：同樣的引用，在引擎層內不算違規，在 clients/ 裡算。
  const inLayer = evaluate({ "src/graph-db/x.ts": bad[0][0], "src/structural-memory/algo-extension.ts": bad[6][0] }, cfg);
  if (inLayer.violations.length !== 0 || inLayer.allowedHits.length !== 2) {
    console.error("self-test FAIL: engine-layer files should be allowed");
    failed++;
  }
  const outside = evaluate({ "clients/node-sdk/embedded.ts": bad[0][0], "src/structural-memory/query.ts": bad[0][0] }, cfg);
  if (outside.violations.length !== 2) {
    console.error("self-test FAIL: clients/ and non-listed src files should be violations");
    failed++;
  }
  // 目錄前綴要精確：`src/graph-db-extra/` 不是 `src/graph-db/`。
  if (isAllowed("src/graph-db-extra/x.ts", cfg.allowed) || isAllowed("src/structural-memory/algo-extension.ts.bak", cfg.allowed)) {
    console.error("self-test FAIL: allow-list prefix matching is too loose");
    failed++;
  }
  if (failed > 0) {
    console.error(`self-test: ${failed} failure(s)`);
    process.exit(1);
  }
  console.log(`self-test: ${bad.length} flagged + ${good.length} passed + 3 allow-list cases, all as expected`);
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes("--self-test")) return selfTest();
  const json = args.includes("--json");

  const files = [];
  for (const d of CONFIG.scanDirs) walk(join(REPO_ROOT, d), files, CONFIG);
  const sources = {};
  for (const f of files) {
    const rel = relative(REPO_ROOT, f).split(sep).join("/");
    sources[rel] = readFileSync(f).toString();
  }

  const problems = [];
  if (files.length < CONFIG.minFilesScanned) {
    problems.push(`walked only ${files.length} files (< ${CONFIG.minFilesScanned}): the walker is broken or the scan dirs moved, and "nothing found" would read as "all clear"`);
  }
  for (const a of CONFIG.allowed) {
    if (!existsSync(join(REPO_ROOT, a))) problems.push(`allow-list entry does not exist: ${a} (update CONFIG.allowed and docs/engine-dependencies.md section 1 together)`);
  }

  const { violations, allowedHits } = evaluate(sources, CONFIG);

  // 允許清單內的每一項都該真的引用引擎；否則它是擺設，下一個人會以為那裡有東西受保護。
  for (const a of CONFIG.allowed) {
    if (!allowedHits.some((h) => isAllowed(h.file, [a]))) problems.push(`allow-list entry references the engine nowhere: ${a} (remove it, or the engine package name in CONFIG is wrong)`);
  }

  if (json) {
    console.log(JSON.stringify({ scanned: files.length, allowedHits, violations, problems }, null, 2));
  } else {
    console.log(`engine seam: scanned ${files.length} files in ${CONFIG.scanDirs.join(", ")}; files referencing "${CONFIG.enginePackage}":`);
    for (const h of allowedHits) console.log(`  allowed  ${h.file} (${h.count})`);
    for (const v of violations) console.log(`  VIOLATION ${v.file}:${v.line}  ${v.text}`);
    for (const p of problems) console.log(`  UNMEASURABLE ${p}`);
    if (violations.length > 0) {
      console.log(`\n${violations.length} reference(s) to "${CONFIG.enginePackage}" outside the engine layer. Import what you need through src/graph-db/ ` +
        `(a re-exported type or a thin wrapper), or, if the file really belongs to the engine layer, add it to CONFIG.allowed here AND to docs/engine-dependencies.md section 1.`);
    }
  }
  if (violations.length > 0) process.exit(1);
  if (problems.length > 0) process.exit(2);
}

main();
