#!/usr/bin/env node
// SPDX-License-Identifier: MIT
//
// 引擎預編譯檔架構閘門（issue #63）
//
// 它防的是什麼：
//   ryugraph 25.9.1（上游）與我們的 25.9.1-asiaostrich.1／.2 都帶一個叫
//   `prebuilt/ryujs-linux-arm64.node` 的檔案，內容卻和 `ryujs-linux-x64.node` 逐位元組相同——
//   `file` 回報 "ELF 64-bit LSB shared object, x86-64"。在 ARM Linux 上 egr 載入引擎時失敗，
//   而訊息只說 "cannot open shared object file"，像是檔案不見了。
//   打包流程只看「檔名在不在」，沒有人讀過檔案裡面到底是哪個架構。
//
// 它怎麼防：
//   讀已安裝的 `node_modules/ryugraph/prebuilt/` 底下每個 `ryujs-<os>-<cpu>.node` 的**檔頭**
//   （ELF `e_machine`、Mach-O `cputype`、PE `Machine`），和檔名宣告的 os／cpu 對照：
//     - 檔案格式要符合 os（linux=ELF、darwin=Mach-O、win32=PE）
//     - 檔頭的 CPU 要符合檔名的 cpu（x64、arm64）
//     - 預期的五個平台檔都在
//     - 兩個不同檔名不可以是同一份內容（#63 的徵狀：arm64 與 x64 逐位元組相同）
//   這是 egr 會出貨的那一份：package.json 把 ryugraph 釘成精確版本的別名，
//   所以安裝後的樹就是使用者安裝到的樹。
//
// 第二段：語法套件（tree-sitter 本體與每個 tree-sitter-* 語法）
//   同一個問題在語法套件身上：`prebuilds/<os>-<cpu>/*.node` 的目錄名說是 linux-arm64，檔頭卻是 x86-64
//   （2026-12-17 實測，9 個套件，原因與版本見 language-support.js 的 KNOWN_BROKEN_PREBUILDS）。
//   這 9 個我們修不了（升版解不了：要嘛核心要升到 0.25、要嘛最新版還是錯的），所以：
//     - 檔頭的 CPU 和目錄名不符，而且不在「已知錯」清單上 → 紅（新壞的）
//     - 在「已知錯」清單上，但檔頭其實已經對了 → 紅（清單只准變短：逼人把它刪掉）
//     - 在「已知錯」清單上，但那個套件／平台的檔量不到 → 紅（量不到不算通過）
//     - 清單本身只有一份（language-support.js），安裝時的訊息、`egr doctor` 也讀它
//   登記在清單上的錯是「已知、不擋」：npm 會把編不起來的選用語法套件移除，egr 照常安裝，缺的語言在索引時與
//   `egr doctor` 裡說出來。它不是「沒事」，而是「有人看到、有人負責、只會變少」。
//
// 用法：
//   node scripts/check-prebuilt-arch.mjs              檢查
//   node scripts/check-prebuilt-arch.mjs --self-test  只驗判別式自己（用合成的檔頭，不碰真檔）
//   node scripts/check-prebuilt-arch.mjs --json       機器可讀輸出
//   node scripts/check-prebuilt-arch.mjs --root <dir> 檢查另一份複本（test/prebuilt-arch-check.test.ts 用它放錯架構的檔）
//
// 退出碼：0 通過｜1 有違規｜2 量不到（找不到 prebuilt 目錄、一個檔都沒有）
//   2 也是不通過：「量不到就放行」會讓弄壞安裝樹變成繞過的方法。

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { GRAMMARS, KNOWN_BROKEN_PREBUILDS, OTHER_NATIVE_DEPENDENCIES } from "../language-support.js";

// ═══════════════════════════════════════════════════════════════════════════
// CONFIG
// ═══════════════════════════════════════════════════════════════════════════
const CONFIG = {
  /** 引擎套件在 node_modules 裡的目錄名（package.json 別名）。 */
  enginePackage: "ryugraph",
  /** 檔案格式應該是什麼，依檔名的 os。 */
  formatByOs: { linux: "elf", darwin: "macho", win32: "pe" },
  /** 預期一定要有的平台檔（os-cpu）。少一個也是違規：缺檔的平台載入失敗，和錯架構同一種後果。 */
  requiredPlatforms: ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"],
};
// ═══════════════════════════════════════════════════════════════════════════

/** ELF `e_machine` → Node 的 `process.arch` 寫法。 */
const ELF_MACHINES = { 3: "ia32", 40: "arm", 62: "x64", 183: "arm64" };
/** Mach-O `cputype` → `process.arch` 寫法。 */
const MACHO_CPUS = { 0x01000007: "x64", 0x0100000c: "arm64", 7: "ia32", 12: "arm" };
/** PE `Machine` → `process.arch` 寫法。 */
const PE_MACHINES = { 0x8664: "x64", 0xaa64: "arm64", 0x14c: "ia32", 0x1c0: "arm" };

/**
 * 從檔案開頭的位元組認出格式與 CPU。
 * 回傳 `{ format, archs }`；`format` 是 "elf"｜"macho"｜"pe"｜"unknown"，
 * `archs` 是陣列（Mach-O universal 檔可含多個 CPU），認不出的 CPU 寫成 `unknown(<數值>)`。
 */
export function detectBinary(buf) {
  if (buf.length >= 20 && buf.readUInt32BE(0) === 0x7f454c46) {
    // "\x7fELF"；EI_DATA 在位元組 5（1=小端、2=大端），e_machine 在位移 18。
    const big = buf[5] === 2;
    const m = big ? buf.readUInt16BE(18) : buf.readUInt16LE(18);
    return { format: "elf", archs: [ELF_MACHINES[m] ?? `unknown(${m})`] };
  }
  if (buf.length >= 8 && buf.readUInt32LE(0) === 0xfeedfacf) {
    // 64 位元 Mach-O，小端：cputype 在位移 4。
    const c = buf.readUInt32LE(4);
    return { format: "macho", archs: [MACHO_CPUS[c] ?? `unknown(${c})`] };
  }
  if (buf.length >= 8 && buf.readUInt32BE(0) === 0xcafebabe) {
    // Mach-O universal（fat）檔：位元組序為大端，nfat_arch 在位移 4，每筆 fat_arch 20 位元組、cputype 在筆內位移 0。
    const n = buf.readUInt32BE(4);
    const archs = [];
    for (let i = 0; i < n && 8 + 20 * i + 4 <= buf.length; i++) {
      const c = buf.readUInt32BE(8 + 20 * i);
      archs.push(MACHO_CPUS[c] ?? `unknown(${c})`);
    }
    return { format: "macho", archs };
  }
  if (buf.length >= 0x40 && buf[0] === 0x4d && buf[1] === 0x5a) {
    // "MZ"；位移 0x3c 是 PE 標頭位置，那裡是 "PE\0\0"，接著 2 位元組 Machine。
    const pe = buf.readUInt32LE(0x3c);
    if (pe + 6 <= buf.length && buf.readUInt32BE(pe) === 0x50450000) {
      const m = buf.readUInt16LE(pe + 4);
      return { format: "pe", archs: [PE_MACHINES[m] ?? `unknown(${m})`] };
    }
  }
  return { format: "unknown", archs: [] };
}

/** 檔名 `ryujs-<os>-<cpu>.node` → `{ os, cpu }`，不符回 null。 */
export function parsePrebuiltName(name) {
  const m = /^ryujs-([a-z0-9]+)-([a-z0-9]+)\.node$/.exec(name);
  return m ? { os: m[1], cpu: m[2] } : null;
}

/**
 * 檢查一組檔案（`{ name, buf }`），回傳違規字串陣列與每個檔的紀錄。純函式：不讀磁碟，self-test 與真實檢查共用。
 */
export function checkPrebuilt(files) {
  const violations = [];
  const records = [];
  const seen = new Map(); // sha256 → 第一個用這份內容的檔名
  const present = new Set();

  for (const { name, buf } of files) {
    const parsed = parsePrebuiltName(name);
    const sha = createHash("sha256").update(buf).digest("hex");
    const det = detectBinary(buf);
    const rec = { name, sha256: sha.slice(0, 12), format: det.format, archs: det.archs, ok: true };
    records.push(rec);

    if (!parsed) {
      violations.push(`${name}: 檔名不是 ryujs-<os>-<cpu>.node，無法知道它宣告的平台，也就無法核對`);
      rec.ok = false;
      continue;
    }
    present.add(`${parsed.os}-${parsed.cpu}`);

    const expectedFormat = CONFIG.formatByOs[parsed.os];
    if (!expectedFormat) {
      violations.push(`${name}: 不認得的 os「${parsed.os}」（認得：${Object.keys(CONFIG.formatByOs).join("、")}）`);
      rec.ok = false;
    } else if (det.format !== expectedFormat) {
      violations.push(`${name}: 檔名宣告 ${parsed.os}，應是 ${expectedFormat} 檔，實際檔頭是 ${det.format}`);
      rec.ok = false;
    } else if (!det.archs.includes(parsed.cpu)) {
      violations.push(
        `${name}: 檔名宣告 ${parsed.os}/${parsed.cpu}，但 ${det.format} 檔頭的 CPU 是 ${det.archs.join("、") || "無"}（在 ${parsed.cpu} 機器上載入會失敗）`,
      );
      rec.ok = false;
    }

    const first = seen.get(sha);
    if (first) {
      violations.push(`${name}: 與 ${first} 逐位元組相同（sha256 ${sha.slice(0, 12)}…）——同一份內容放在兩個平台名下，至少有一個是錯的`);
      rec.ok = false;
    } else {
      seen.set(sha, name);
    }
  }

  for (const p of CONFIG.requiredPlatforms) {
    if (!present.has(p)) violations.push(`缺 ryujs-${p}.node：${p} 的使用者載不到引擎`);
  }
  return { violations, records };
}

/**
 * 語法套件的檢查（純函式，不讀磁碟）。`packages` 是 `{ package, expected, files }`：
 *   expected  登記表（language-support.js）說這個套件出貨的平台（os-cpu）
 *   files     實際讀到的 `{ platform, name, buf }`，platform 是 `prebuilds/` 底下的目錄名
 * `knownBroken` 是 `{ package, platform, reason }` 清單。回傳 `{ violations, records }`；每筆 record 有
 * `status`：ok｜known-wrong（錯，但在清單上）｜BAD。
 */
export function checkGrammarPrebuilds(packages, knownBroken) {
  const violations = [];
  const records = [];
  const listed = new Map(knownBroken.map((b) => [`${b.package}@${b.platform}`, b]));
  const seenListed = new Set();

  for (const { package: pkg, expected, files } of packages) {
    const seen = new Map(); // sha256 → 第一個用這份內容的平台
    const present = new Set();
    for (const { platform, name, buf } of files) {
      const label = `${pkg} ${platform}/${name}`;
      const sha = createHash("sha256").update(buf).digest("hex");
      const det = detectBinary(buf);
      const m = /^([a-z0-9]+)-([a-z0-9]+)$/.exec(platform);
      const rec = { package: pkg, platform, name, format: det.format, archs: det.archs, sha256: sha.slice(0, 12), status: "ok" };
      records.push(rec);
      if (!m) {
        violations.push(`${label}: 目錄名不是 <os>-<cpu>，無法知道它宣告的平台，也就無法核對`);
        rec.status = "BAD";
        continue;
      }
      present.add(platform);
      const expectedFormat = CONFIG.formatByOs[m[1]];
      const entry = listed.get(`${pkg}@${platform}`);
      let wrong = false;
      if (!expectedFormat) {
        violations.push(`${label}: 不認得的 os「${m[1]}」（認得：${Object.keys(CONFIG.formatByOs).join("、")}）`);
        rec.status = "BAD";
        continue;
      } else if (det.format !== expectedFormat) {
        wrong = true;
        if (!entry) violations.push(`${label}: 目錄宣告 ${m[1]}，應是 ${expectedFormat} 檔，實際檔頭是 ${det.format}`);
      } else if (!det.archs.includes(m[2])) {
        wrong = true;
        if (!entry) {
          violations.push(
            `${label}: 目錄宣告 ${platform}，但 ${det.format} 檔頭的 CPU 是 ${det.archs.join("、") || "無"}（在 ${m[2]} 機器上載入會失敗，npm 會改從原始碼編譯）。` +
              `新出現的錯：先查是不是升了版；真的是上游的錯就登記進 language-support.js 的 KNOWN_BROKEN_PREBUILDS，並寫原因`,
          );
        }
      }
      if (entry) {
        seenListed.add(`${pkg}@${platform}`);
        if (wrong) rec.status = "known-wrong";
        else {
          violations.push(
            `${label}: 在已知錯清單上（${entry.reason}），但檔頭現在是 ${det.format}/${det.archs.join("、")}，已經對了。` +
              `把 ${pkg}@${platform} 從 language-support.js 的 KNOWN_BROKEN_PREBUILDS 刪掉（清單只准變短），並更新 README 的 ARM64 說明`,
          );
          rec.status = "BAD";
        }
      } else if (wrong) {
        rec.status = "BAD";
      }

      // 同一個套件兩個平台逐位元組相同：已知錯的那個檔本來就是 x64 的複本，檔頭檢查已經說了；沒登記的才在這裡說。
      // 已知錯的檔不進這個比對（它既不當「第一個」也不被報成「第二個」），否則排在它後面的 x64 正確檔會被誤報成複本。
      if (!entry) {
        const first = seen.get(sha);
        if (first) {
          violations.push(`${label}: 與 ${pkg} ${first} 逐位元組相同（sha256 ${sha.slice(0, 12)}…）——同一份內容放在兩個平台名下，至少有一個是錯的`);
          rec.status = "BAD";
        } else {
          seen.set(sha, platform);
        }
      }
    }
    for (const p of expected) {
      if (!present.has(p)) violations.push(`缺 ${pkg} 的 prebuilds/${p}/*.node：登記表說它出貨 ${p}，${p} 的使用者拿不到`);
    }
  }
  for (const [key, entry] of listed) {
    if (!seenListed.has(key) && packages.some((p) => p.package === entry.package)) {
      violations.push(`已知錯清單上的 ${key} 量不到（那個套件裡沒有這個平台的檔）：清單與安裝的樹對不上，不能當成通過`);
    }
    if (!packages.some((p) => p.package === entry.package)) {
      violations.push(`已知錯清單上的 ${key} 不是 language-support.js 登記的語法套件：清單寫錯了名字，或套件已經移除（那就把這一項刪掉）`);
    }
  }
  return { violations, records };
}

/** 登記表裡每個語法套件（含 tree-sitter 本體）在 `node_modules/<pkg>/prebuilds/` 底下的檔，讀成 `checkGrammarPrebuilds` 要的形狀。 */
function readGrammarPackages(root) {
  const registered = new Map(); // package → expected platforms
  for (const g of GRAMMARS) registered.set(g.package, g.prebuilds);
  for (const d of OTHER_NATIVE_DEPENDENCIES) if (d.package === "tree-sitter") registered.set(d.package, d.prebuilds);
  const packages = [];
  const unmeasurable = [];
  for (const [pkg, expected] of registered) {
    const dir = join(root, "node_modules", ...pkg.split("/"), "prebuilds");
    if (!existsSync(dir)) {
      unmeasurable.push(`${pkg}（找不到 ${dir}）`);
      continue;
    }
    const files = [];
    for (const platform of readdirSync(dir).sort()) {
      const pdir = join(dir, platform);
      let names;
      try {
        names = readdirSync(pdir).filter((n) => n.endsWith(".node")).sort();
      } catch {
        continue; // 不是目錄
      }
      for (const name of names) files.push({ platform, name, buf: readFileSync(join(pdir, name)) });
    }
    packages.push({ package: pkg, expected, files });
  }
  return { packages, unmeasurable };
}

// ── self-test：合成檔頭，確認判別式自己有在判別 ─────────────────────────────

function stubElf(machine, big = false) {
  const b = Buffer.alloc(64);
  b.write("\x7fELF", 0, "latin1");
  b[4] = 2;
  b[5] = big ? 2 : 1;
  if (big) b.writeUInt16BE(machine, 18);
  else b.writeUInt16LE(machine, 18);
  return b;
}
function stubMacho(cpu) {
  const b = Buffer.alloc(64);
  b.writeUInt32LE(0xfeedfacf, 0);
  b.writeUInt32LE(cpu, 4);
  return b;
}
function stubPe(machine) {
  const b = Buffer.alloc(0x80);
  b[0] = 0x4d;
  b[1] = 0x5a;
  b.writeUInt32LE(0x40, 0x3c);
  b.writeUInt32BE(0x50450000, 0x40);
  b.writeUInt16LE(machine, 0x44);
  return b;
}
/** 內容加一個標記，讓不同平台的合成檔不會互相逐位元組相同。 */
function tag(buf, t) {
  const b = Buffer.from(buf);
  b.write(t, b.length - 8, "latin1");
  return b;
}

function goodSet() {
  return [
    { name: "ryujs-darwin-arm64.node", buf: tag(stubMacho(0x0100000c), "da") },
    { name: "ryujs-darwin-x64.node", buf: tag(stubMacho(0x01000007), "dx") },
    { name: "ryujs-linux-arm64.node", buf: tag(stubElf(183), "la") },
    { name: "ryujs-linux-x64.node", buf: tag(stubElf(62), "lx") },
    { name: "ryujs-win32-x64.node", buf: tag(stubPe(0x8664), "wx") },
  ];
}

function selfTest() {
  const failures = [];
  const expect = (label, cond) => {
    if (!cond) failures.push(label);
  };

  // 偵測：每種格式／CPU 讀對
  expect("ELF x86-64", detectBinary(stubElf(62)).archs[0] === "x64");
  expect("ELF aarch64", detectBinary(stubElf(183)).archs[0] === "arm64");
  expect("ELF 大端 aarch64", detectBinary(stubElf(183, true)).archs[0] === "arm64");
  expect("ELF 其他機器", detectBinary(stubElf(8)).archs[0] === "unknown(8)");
  expect("Mach-O arm64", detectBinary(stubMacho(0x0100000c)).archs[0] === "arm64");
  expect("Mach-O x86_64", detectBinary(stubMacho(0x01000007)).archs[0] === "x64");
  expect("PE x64", detectBinary(stubPe(0x8664)).archs[0] === "x64");
  expect("PE arm64", detectBinary(stubPe(0xaa64)).archs[0] === "arm64");
  expect("純文字不是任何格式", detectBinary(Buffer.from("not a binary at all, but long enough to read")).format === "unknown");
  expect("空檔不是任何格式", detectBinary(Buffer.alloc(0)).format === "unknown");

  // 全對的一組要通過
  expect("乾淨的一組通過", checkPrebuilt(goodSet()).violations.length === 0);

  // 各種壞法都要紅
  const swap = (name, buf) => goodSet().map((f) => (f.name === name ? { name, buf } : f));
  const dup = checkPrebuilt(swap("ryujs-linux-arm64.node", goodSet().find((f) => f.name === "ryujs-linux-x64.node").buf));
  expect("#63：arm64 檔是 x86-64 且與 x64 相同 → 紅", dup.violations.some((v) => v.startsWith("ryujs-linux-arm64.node") && v.includes("x64")));
  expect("#63：與 x64 逐位元組相同要單獨被指出", dup.violations.some((v) => v.includes("逐位元組相同")));
  expect(
    "arm64 檔是 x86-64 但內容不同 → 紅（不能只靠 hash 比對）",
    checkPrebuilt(swap("ryujs-linux-arm64.node", tag(stubElf(62), "zz"))).violations.some((v) => v.includes("CPU 是 x64")),
  );
  expect("x64 檔是 aarch64 → 紅", checkPrebuilt(swap("ryujs-linux-x64.node", tag(stubElf(183), "zz"))).violations.length > 0);
  expect("darwin-arm64 放了 x86_64 Mach-O → 紅", checkPrebuilt(swap("ryujs-darwin-arm64.node", tag(stubMacho(0x01000007), "zz"))).violations.length > 0);
  expect("win32 放了 ELF → 紅", checkPrebuilt(swap("ryujs-win32-x64.node", tag(stubElf(62), "zz"))).violations.some((v) => v.includes("實際檔頭是 elf")));
  expect("linux 放了純文字 → 紅", checkPrebuilt(swap("ryujs-linux-x64.node", Buffer.from("oops".repeat(30)))).violations.length > 0);
  expect("少一個平台檔 → 紅", checkPrebuilt(goodSet().filter((f) => f.name !== "ryujs-linux-arm64.node")).violations.some((v) => v.includes("缺 ryujs-linux-arm64.node")));
  expect("檔名不合規則 → 紅", checkPrebuilt([...goodSet(), { name: "mystery.node", buf: stubElf(62) }]).violations.some((v) => v.includes("mystery.node")));
  expect(
    "Mach-O universal 檔含該 CPU 就通過",
    (() => {
      const fat = Buffer.alloc(8 + 40 + 16);
      fat.writeUInt32BE(0xcafebabe, 0);
      fat.writeUInt32BE(2, 4);
      fat.writeUInt32BE(0x01000007, 8);
      fat.writeUInt32BE(0x0100000c, 28);
      return checkPrebuilt(swap("ryujs-darwin-arm64.node", fat)).violations.length === 0;
    })(),
  );
  // 語法套件：合成一個套件，有 linux-arm64 與 linux-x64 兩個平台
  const gpkg = (arm, x64 = tag(stubElf(62), "gx")) => [
    {
      package: "tree-sitter-demo",
      expected: ["linux-arm64", "linux-x64"],
      files: [
        { platform: "linux-arm64", name: "demo.node", buf: arm },
        { platform: "linux-x64", name: "demo.node", buf: x64 },
      ],
    },
  ];
  const brokenDemo = [{ package: "tree-sitter-demo", platform: "linux-arm64", reason: "x86-64 under the arm64 name" }];
  const goodArm = tag(stubElf(183), "ga");
  expect("語法：乾淨、清單空 → 過", checkGrammarPrebuilds(gpkg(goodArm), []).violations.length === 0);
  expect(
    "語法：arm64 目錄放 x86-64 檔、不在清單 → 紅，且指到套件與平台",
    (() => {
      const v = checkGrammarPrebuilds(gpkg(tag(stubElf(62), "gz")), []).violations;
      return v.length === 1 && v[0].includes("tree-sitter-demo linux-arm64/demo.node") && v[0].includes("CPU 是 x64");
    })(),
  );
  expect("語法：錯的檔在清單上 → 過（已知、不擋），且 record 標 known-wrong", (() => {
    const r = checkGrammarPrebuilds(gpkg(tag(stubElf(62), "gz")), brokenDemo);
    return r.violations.length === 0 && r.records.some((x) => x.status === "known-wrong");
  })());
  expect(
    "語法：已知錯的檔與 x64 逐位元組相同，清單上的不重複報，x64 也不被誤報",
    checkGrammarPrebuilds(gpkg(tag(stubElf(62), "gx")), brokenDemo).violations.length === 0,
  );
  expect(
    "語法：清單上的其實已經對了 → 紅，要求刪掉（清單只准變短）",
    checkGrammarPrebuilds(gpkg(goodArm), brokenDemo).violations.some((v) => v.includes("已經對了") && v.includes("刪掉")),
  );
  expect(
    "語法：不在清單、與別的平台逐位元組相同 → 紅",
    checkGrammarPrebuilds(gpkg(tag(stubElf(62), "gx")), []).violations.some((v) => v.includes("逐位元組相同")),
  );
  expect(
    "語法：登記表說有、目錄裡沒有 → 紅",
    checkGrammarPrebuilds([{ package: "tree-sitter-demo", expected: ["linux-arm64", "linux-x64"], files: [{ platform: "linux-x64", name: "demo.node", buf: tag(stubElf(62), "gx") }] }], []).violations.some((v) => v.includes("缺 tree-sitter-demo")),
  );
  expect(
    "語法：清單上的平台在套件裡量不到 → 紅",
    checkGrammarPrebuilds([{ package: "tree-sitter-demo", expected: ["linux-x64"], files: [{ platform: "linux-x64", name: "demo.node", buf: tag(stubElf(62), "gx") }] }], brokenDemo).violations.some((v) => v.includes("量不到")),
  );
  expect(
    "語法：清單上的套件不是登記的語法套件 → 紅",
    checkGrammarPrebuilds(gpkg(goodArm), [{ package: "tree-sitter-typo", platform: "linux-arm64", reason: "x" }]).violations.some((v) => v.includes("tree-sitter-typo")),
  );
  expect(
    "語法：darwin 目錄放 ELF → 紅",
    checkGrammarPrebuilds([{ package: "tree-sitter-demo", expected: ["darwin-arm64"], files: [{ platform: "darwin-arm64", name: "demo.node", buf: tag(stubElf(183), "gm") }] }], []).violations.some((v) => v.includes("實際檔頭是 elf")),
  );
  expect(
    "語法：真實登記表的清單每一項都是 linux-arm64、都有寫原因",
    KNOWN_BROKEN_PREBUILDS.every((b) => b.platform === "linux-arm64" && b.reason.length > 20),
  );
  return failures;
}

// ── 入口 ──────────────────────────────────────────────────────────────────

function main() {
  const argv = process.argv.slice(2);

  if (argv.includes("--self-test")) {
    const failures = selfTest();
    if (failures.length) {
      for (const f of failures) console.error(`self-test 失敗：${f}`);
      process.exit(1);
    }
    console.log("prebuilt-arch self-test: ok");
    return;
  }

  const rootFlag = argv.indexOf("--root");
  const root = rootFlag >= 0 && argv[rootFlag + 1] ? resolve(argv[rootFlag + 1]) : join(dirname(fileURLToPath(import.meta.url)), "..");
  const asJson = argv.includes("--json");
  const dir = join(root, "node_modules", CONFIG.enginePackage, "prebuilt");

  if (!existsSync(dir)) {
    console.error(`prebuilt-arch: 量不到——找不到 ${dir}（引擎沒有安裝？）。這不算通過。`);
    process.exit(2);
  }
  const names = readdirSync(dir)
    .filter((n) => n.endsWith(".node"))
    .sort();
  if (names.length === 0) {
    console.error(`prebuilt-arch: 量不到——${dir} 底下一個 .node 檔都沒有。這不算通過。`);
    process.exit(2);
  }

  const { violations, records } = checkPrebuilt(names.map((name) => ({ name, buf: readFileSync(join(dir, name)) })));

  // 語法套件：量不到（少一個登記的套件）也是不通過，理由同上。
  const { packages, unmeasurable } = readGrammarPackages(root);
  if (unmeasurable.length > 0) {
    console.error(`prebuilt-arch: 量不到語法套件——${unmeasurable.join("；")}。這不算通過（選用套件在這台機器沒裝起來時，這個檢查要在裝得全的機器上跑，CI 就是）。`);
    process.exit(2);
  }
  const grammar = checkGrammarPrebuilds(packages, KNOWN_BROKEN_PREBUILDS);
  const allViolations = [...violations, ...grammar.violations];
  const knownWrong = grammar.records.filter((r) => r.status === "known-wrong");

  if (asJson) {
    console.log(JSON.stringify({ dir, records, grammars: grammar.records, violations: allViolations }, null, 2));
  } else {
    for (const r of records) {
      console.log(`${r.ok ? "ok       " : "BAD      "}${r.name}  ${r.format}/${r.archs.join(",") || "?"}  sha256:${r.sha256}`);
    }
    for (const v of violations) console.log(`VIOLATION ${v}`);
    console.log(`prebuilt-arch: checked ${records.length} files in ${dir}: ${violations.length === 0 ? "ok" : `${violations.length} violation(s)`}`);
    for (const r of grammar.records.filter((x) => x.status !== "ok")) {
      console.log(`${r.status === "known-wrong" ? "KNOWN-WRONG " : "BAD         "}${r.package} ${r.platform}/${r.name}  ${r.format}/${r.archs.join(",") || "?"}`);
    }
    for (const v of grammar.violations) console.log(`VIOLATION ${v}`);
    console.log(
      `prebuilt-arch: grammars: checked ${grammar.records.length} files in ${packages.length} packages: ` +
        `${grammar.violations.length === 0 ? "ok" : `${grammar.violations.length} violation(s)`}; ${knownWrong.length} known-wrong (listed in language-support.js KNOWN_BROKEN_PREBUILDS, may only shrink)`,
    );
  }
  process.exit(allViolations.length === 0 ? 0 : 1);
}

// 比對真實路徑：argv[1] 走符號連結進來（macOS 的 /var → /private/var、複本目錄）時，字串不同但是同一個檔。
// 這個判斷錯了不會報錯，只會讓閘門一行都不跑就以 0 結束——正是它要防的那種「看起來過了」。
function isEntry() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync.native(resolve(process.argv[1])) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}
if (isEntry()) main();
