// SPDX-License-Identifier: MIT
// 0.18 safety fix (CWE-150): text that comes from the indexed project (a file name, a comment in a function) must not reach the
// terminal as control characters. Every case runs the BUILT `egr` as a user runs it and reads back the bytes it printed.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { escapeControlChars } from "../src/cli/safe-output.js";
import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";
import { runEgr } from "./helpers/run-egr.js";

const ESC = "\x1b";
const BEL = "\x07";
// what an attacker puts in a name: clear the screen, then set the window title
const EVIL = `${ESC}[2J${ESC}]0;PWNED${BEL}`;
const EVIL_NAME = `evil${EVIL}.ts`;

// Mutually calling functions, so that `callers` and `explore` have something to say about the file.
const CALLS = "export function alphaProbe() { return betaProbe(); }\nexport function betaProbe() { return alphaProbe(); }\n";

let built: BuiltEgr;
let work: string;

/** What a terminal would act on: any C0 control but newline and tab, DEL, and C1 (U+0080-U+009F). */
function controlsIn(text: string): string[] {
  return [...text].filter((c) => {
    const n = c.codePointAt(0)!;
    return (n < 0x20 && n !== 0x0a && n !== 0x09) || n === 0x7f || (n >= 0x80 && n <= 0x9f);
  });
}

function egr(db: string, args: string[], cwd: string) {
  return runEgr(built.cli, args, { env: { ...process.env, ENGRAM_DB: db }, cwd });
}

beforeAll(() => {
  built = buildEgr();
  work = mkdtempSync(join(tmpdir(), "egr-term-escape-"));
}, 120_000);

afterAll(() => {
  built?.cleanup();
  if (work) rmSync(work, { recursive: true, force: true });
});

describe("0.18 safety fix: control characters from the indexed project do not reach the terminal", () => {
  // A file name with control characters cannot exist on Windows: the same defect is covered below by text inside a file.
  it.skipIf(process.platform === "win32")("[terminal-escape-filename] a file named with ESC and BEL: `callers` and `explore` print it as \\x1b / \\x07, not as the bytes", () => {
    const proj = join(work, "name");
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(proj, EVIL_NAME), CALLS);
    const db = join(work, "name.db");
    const idx = egr(db, ["index", proj], work);
    expect(idx.status, idx.stderr).toBe(0);
    expect(controlsIn(idx.stdout + idx.stderr), "index output").toEqual([]);

    for (const args of [["callers", "betaProbe"], ["explore", "alphaProbe"]]) {
      const r = egr(db, args, work);
      expect(r.status, r.stderr).toBe(0);
      // the file really is in the answer (the test is not passing on an empty answer) ...
      expect(r.stdout, `egr ${args.join(" ")}`).toContain("evil");
      // ... and what is printed has no byte a terminal acts on, the name being shown in a form a person can read
      expect(controlsIn(r.stdout + r.stderr), `egr ${args.join(" ")}`).toEqual([]);
      expect(r.stdout, `egr ${args.join(" ")}`).toContain("\\x1b[2J\\x1b]0;PWNED\\x07");
    }
  }, 120_000);

  it.skipIf(process.platform === "win32")("[terminal-escape-json-unchanged] `--json` still hands back the file name as it is: parsed, it is the original string", () => {
    const db = join(work, "name.db"); // the graph of the case above (same file; ENGRAM_DB)
    const proj = join(work, "name");
    const idx = egr(db, ["index", proj], work);
    expect(idx.status, idx.stderr).toBe(0);
    const r = egr(db, ["callers", "betaProbe", "--json"], work);
    expect(r.status, r.stderr).toBe(0);
    expect(controlsIn(r.stdout), "JSON escapes control characters itself").toEqual([]);
    const parsed = JSON.parse(r.stdout) as Array<{ file?: string }>;
    expect(parsed.map((n) => n.file), r.stdout).toContain(EVIL_NAME);
  }, 120_000);

  it("[terminal-escape-source-text] a control sequence inside the source of a function (all platforms) is printed as text by `explore`", () => {
    const proj = join(work, "text");
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(proj, "plain.ts"), `export function alphaProbe() {\n  // ${EVIL} a comment that a person would read in the editor\n  return betaProbe();\n}\nexport function betaProbe() { return alphaProbe(); }\n`);
    const db = join(work, "text.db");
    const idx = egr(db, ["index", proj], work);
    expect(idx.status, idx.stderr).toBe(0);
    const r = egr(db, ["explore", "alphaProbe"], work);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("a comment that a person would read in the editor"); // the source of the function is in the answer
    expect(controlsIn(r.stdout + r.stderr)).toEqual([]);
    expect(r.stdout).toContain("\\x1b[2J\\x1b]0;PWNED\\x07");
  }, 120_000);
});

describe("0.19: bidirectional controls from the indexed project do not reorder what the terminal shows (CWE-451)", () => {
  const BIDI = ["\u202a", "\u202b", "\u202c", "\u202d", "\u202e", "\u2066", "\u2067", "\u2068", "\u2069"];
  const RLO_NAME = "photo\u202egpj.ts"; // a terminal shows it as photost.jpg
  const bidiIn = (text: string): string[] => [...text].filter((c) => BIDI.includes(c));
  let db: string;

  beforeAll(() => {
    const proj = join(work, "bidi");
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(proj, RLO_NAME), `export function alphaProbe() {\n  // all of them: ${BIDI.join("|")} end\n  return betaProbe();\n}\nexport function betaProbe() { return alphaProbe(); }\n`);
    db = join(work, "bidi.db");
    const idx = egr(db, ["index", proj], work);
    expect(idx.status, idx.stderr).toBe(0);
  }, 120_000);

  it("[terminal-bidi-callers-explore] a file name and a comment that hold them are printed with the characters written out", () => {
    for (const args of [["callers", "betaProbe"], ["explore", "alphaProbe"]]) {
      const r = egr(db, args, work);
      expect(r.status, r.stderr).toBe(0);
      expect(bidiIn(r.stdout + r.stderr), `egr ${args.join(" ")}`).toEqual([]);
      expect(r.stdout, `egr ${args.join(" ")}`).toContain("photo\\u202egpj.ts");
    }
    // every one of the nine, from the source text `explore` prints
    expect(egr(db, ["explore", "alphaProbe"], work).stdout).toContain(BIDI.map((c) => `\\u${c.charCodeAt(0).toString(16)}`).join("|"));
  }, 120_000);

  it("[terminal-bidi-json-round-trip] `--json` holds none of them either, and parses back to the real file name", () => {
    const r = egr(db, ["callers", "betaProbe", "--json"], work);
    expect(r.status, r.stderr).toBe(0);
    expect(bidiIn(r.stdout)).toEqual([]);
    const parsed = JSON.parse(r.stdout) as Array<{ file?: string }>;
    expect(parsed.map((n) => n.file), r.stdout).toContain(RLO_NAME);
  }, 120_000);
});

describe("0.18 safety fix: the other streams", () => {
  it("[terminal-escape-stderr] a message on stderr that repeats a name from the command line is escaped too (all platforms)", () => {
    const db = join(work, "text.db"); // any graph: the symbol is not in it, and the error says its name
    const r = egr(db, ["callers", `${ESC}[2Jnope`], work);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("no function named");
    expect(controlsIn(r.stdout + r.stderr)).toEqual([]);
    expect(r.stderr).toContain("\\x1b[2Jnope");
  }, 120_000);

  it.skipIf(process.platform === "win32")("[terminal-escape-watch] the lines `egr watch` prints name the directory it watches: written out, not sent to the terminal", async () => {
    const dir = join(work, `watched${ESC}[2J`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "plain.ts"), CALLS);
    const child = spawn(process.execPath, [built.cli, "watch", dir, "--debounce", "100"], {
      env: { ...process.env, ENGRAM_DB: join(work, "watch.db") },
      cwd: work,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout!.on("data", (d) => (out += String(d)));
    child.stderr!.on("data", (d) => (out += String(d)));
    try {
      const deadline = Date.now() + 60_000;
      while (!out.includes("[watch] ready") && Date.now() < deadline && child.exitCode === null) await new Promise((r) => setTimeout(r, 100));
      expect(out, "the watcher did not get ready").toContain("[watch] ready");
      expect(controlsIn(out)).toEqual([]);
      expect(out).toContain("watched\\x1b[2J");
    } finally {
      child.kill("SIGINT");
      await new Promise<void>((res) => (child.exitCode !== null ? res() : child.once("exit", () => res())));
    }
  }, 120_000);
});

describe("escapeControlChars", () => {
  it("[escape-table] C0 (not newline, tab), DEL and C1 become visible; everything else is left alone", () => {
    expect(escapeControlChars("a\x00b\x1b[2Jc\x07d\x7fe\x85f\x9bg\rh")).toBe("a\\x00b\\x1b[2Jc\\x07d\\x7fe\\x85f\\x9bg\\x0dh");
    expect(escapeControlChars("line\n\tindented — 檔案 ü 😀")).toBe("line\n\tindented — 檔案 ü 😀");
    expect(escapeControlChars("")).toBe("");
    // the marks that right-to-left text uses (U+200E, U+200F) and the characters next to both ranges stay
    expect(escapeControlChars("\u200e\u200f\u2029\u202f\u2065\u206a עברית")).toBe("\u200e\u200f\u2029\u202f\u2065\u206a עברית");
  });
});
