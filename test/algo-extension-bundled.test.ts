/**
 * XSPEC-416 — the ALGO extension ships with the engine and loads offline.
 *
 * Until dev-platform #501 it shipped as per-platform packages; since @asiaostrich/ryugraph
 * 25.9.1-asiaostrich.4 it is inside the ryugraph package (extensions/<platform>-<arch>/).
 * test/algo-in-ryugraph.test.ts drives that through the built CLI; this file holds the
 * resolver, the version pin and the error paths.
 *
 * Consumer feedback on 0.11.0 (Windows 11, corporate intranet): `god-nodes`,
 * `communities` and `related` failed because INSTALL ALGO downloads from
 * extension.ryugraph.io. Measured 2026-09-16/17 before any of this was written:
 *   - the extension loads from an arbitrary path with `LOAD EXTENSION`, no INSTALL,
 *     no network, nothing written to the home directory (Mac + Windows, control arms);
 *   - on Windows a backslash path is a parser error — only forward slashes load;
 *   - a path containing an apostrophe breaks a single-quoted statement.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GraphConnection } from "../src/graph-db/connection.js";
import { initSchema } from "../src/graph-db/schema.js";
import {
  ALGO_EXTENSION_VERSION,
  ALGO_MIN_RYUGRAPH_VERSION,
  ALGO_PLATFORMS,
  algoDownloadBlocker,
  algoLoadStatement,
  algoPlatformKey,
  resolveBundledAlgo,
  ryuCacheHoldsAlgo,
  setAlgoHostProbe,
  setBundledAlgoResolver,
} from "../src/structural-memory/algo-extension.js";
import { godNodes, resetAlgoStateForTests } from "../src/structural-memory/query.js";
import { buildEntry } from "./helpers/build-cli.js";

const ROOT = join(__dirname, "..");
const KEY = `${process.platform}-${process.arch}`;
/** The extension file inside the installed ryugraph package, found without egr's resolver. */
const BUNDLED_FILE = join(dirname(createRequire(import.meta.url).resolve("ryugraph")), "extensions", KEY, "libalgo.ryu_extension");

describe("algoPlatformKey", () => {
  it("returns the key of each platform ryugraph's engine runs on", () => {
    expect(algoPlatformKey("win32", "x64")).toBe("win32-x64");
    expect(algoPlatformKey("linux", "x64")).toBe("linux-x64");
    expect(algoPlatformKey("darwin", "arm64")).toBe("darwin-arm64");
    expect(algoPlatformKey("darwin", "x64")).toBe("darwin-x64");
    expect(algoPlatformKey("linux", "arm64")).toBe("linux-arm64");
  });

  it("returns null for a platform nothing is built for", () => {
    expect(algoPlatformKey("win32", "arm64")).toBeNull();
    expect(algoPlatformKey("freebsd", "x64")).toBeNull();
  });
});

/** `e_machine` of an ELF file: two bytes at offset 18, little-endian on every platform ryugraph ships for Linux. */
function elfMachine(file: string): number {
  const head = readFileSync(file).subarray(0, 20);
  expect(head.subarray(0, 4).toString("latin1"), `${file} is not an ELF file`).toBe("\x7fELF");
  return head.readUInt16LE(18);
}

describe("linux-arm64 is supported because ryugraph's arm64 engine is really aarch64 (dev-platform #501)", () => {
  const prebuilt = join(ROOT, "node_modules/ryugraph/prebuilt");

  it("the linux-arm64 engine file is aarch64 (ELF e_machine 0xb7) and differs from the linux-x64 one (0x3e)", () => {
    const arm = join(prebuilt, "ryujs-linux-arm64.node");
    const x64 = join(prebuilt, "ryujs-linux-x64.node");
    expect(elfMachine(x64), "linux-x64 engine is not x86-64").toBe(0x3e);
    expect(
      elfMachine(arm),
      "ryugraph's linux-arm64 engine is not aarch64 again (the 25.9.1 / .2 x86-64-under-an-arm64-name defect, predictable-labs/ryugraph#48): " +
        "take linux-arm64 back out of ALGO_PLATFORMS, and restore the README 'broken upstream' row",
    ).toBe(0xb7);
    expect(readFileSync(arm).equals(readFileSync(x64)), "the two engine files are byte-identical").toBe(false);
  });

  it("the platform list, which the resolver reads, has it", () => {
    expect(ALGO_PLATFORMS).toContain("linux-arm64");
  });
});

describe("R4 — the extension version is pinned to the engine", () => {
  it("ALGO_EXTENSION_VERSION matches RYU_EXTENSION_VERSION in the ryugraph source", () => {
    const cmake = readFileSync(join(ROOT, "node_modules/ryugraph/ryu-source/CMakeLists.txt"), "utf8");
    const m = /RYU_EXTENSION_VERSION="([^"]+)"/.exec(cmake);
    expect(m, "RYU_EXTENSION_VERSION not found in ryugraph's CMakeLists.txt").toBeTruthy();
    expect(
      ALGO_EXTENSION_VERSION,
      "ryugraph's extension version changed: rebuild the platform packages (XSPEC-416 R2) before releasing",
    ).toBe(m?.[1]);
  });

  it("package.json depends on a ryugraph that carries the extension, and on no per-platform algo package any more", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    expect(pkg.dependencies?.ryugraph).toBe(`npm:@asiaostrich/ryugraph@${ALGO_MIN_RYUGRAPH_VERSION}`);
    expect(
      Object.keys(pkg.optionalDependencies ?? {}).filter((n) => n.startsWith("@asiaostrich/engramgraph-algo-")),
      "the ALGO extension comes from inside ryugraph now (dev-platform #501); a leftover per-platform package is dead weight",
    ).toEqual([]);
  });

  it("the installed ryugraph carries an extension file for every platform in ALGO_PLATFORMS", () => {
    const root = dirname(createRequire(import.meta.url).resolve("ryugraph"));
    const missing = ALGO_PLATFORMS.filter((k) => !existsSync(join(root, "extensions", k, "libalgo.ryu_extension")));
    expect(missing, `node_modules/ryugraph lacks extensions/ for ${missing.join(", ")}`).toEqual([]);
  });
});

describe("resolveBundledAlgo", () => {
  it("returns a forward-slash path inside the ryugraph package (Windows backslashes are a parser error)", () => {
    const r = resolveBundledAlgo({
      platform: "win32",
      arch: "x64",
      resolve: (specifier) => {
        expect(specifier).toBe("ryugraph");
        return "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\engramgraph\\node_modules\\ryugraph\\index.js";
      },
      exists: () => true,
    });
    expect(r.pkg).toBe("ryugraph");
    expect(r.path).toBe(
      "C:/Users/me/AppData/Roaming/npm/node_modules/engramgraph/node_modules/ryugraph/extensions/win32-x64/libalgo.ryu_extension",
    );
  });

  it("names ryugraph as the package it looked in when ryugraph cannot be resolved", () => {
    const r = resolveBundledAlgo({
      platform: "linux",
      arch: "x64",
      resolve: () => {
        throw new Error("Cannot find module");
      },
      exists: () => true,
    });
    expect(r.pkg).toBe("ryugraph");
    expect(r.path).toBeNull();
  });

  it("does not claim a ryugraph whose extension file is missing (an older ryugraph)", () => {
    const r = resolveBundledAlgo({
      platform: "linux",
      arch: "x64",
      resolve: () => "/n/node_modules/ryugraph/index.js",
      exists: () => false,
    });
    expect(r.pkg).toBe("ryugraph");
    expect(r.path).toBeNull();
  });

  it("says nothing is built for a platform ryugraph's engine does not run on", () => {
    expect(resolveBundledAlgo({ platform: "win32", arch: "arm64", resolve: () => "/n/ryugraph/index.js", exists: () => true })).toEqual({ pkg: null, path: null });
  });
});

describe("algoLoadStatement", () => {
  it("survives an apostrophe in the path (a Windows user name can have one)", () => {
    expect(algoLoadStatement("C:/Users/o'brien/x/libalgo.ryu_extension")).toBe(
      'LOAD EXTENSION "C:/Users/o\'brien/x/libalgo.ryu_extension";',
    );
  });
});

describe("ensureAlgoExtension with the extension bundled in ryugraph (real ryugraph)", () => {
  let dir: string;
  let conn: GraphConnection;
  const statements: string[] = [];
  const cached: string | undefined = existsSync(BUNDLED_FILE) ? BUNDLED_FILE : undefined;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "engram-test-algo-bundled-"));
    conn = GraphConnection.open(join(dir, "graph.db"));
    await initSchema(conn);
    await conn.execute(`CREATE (:Function {id: 'f.core', name: 'core', file: 'a.ts', start_line: 1, confidence: 1.0})`);
    await conn.execute(`CREATE (:Function {id: 'f.a', name: 'a', file: 'a.ts', start_line: 1, confidence: 1.0})`);
    await conn.execute(`MATCH (a:Function {id: 'f.a'}), (b:Function {id: 'f.core'}) CREATE (a)-[:CALLS {call_count: 1}]->(b)`);
    const original = conn.execute.bind(conn);
    conn.execute = async (cypher, params) => {
      statements.push(cypher);
      return original(cypher, params);
    };
  });

  afterEach(() => {
    setBundledAlgoResolver(null);
    resetAlgoStateForTests();
  });

  afterAll(async () => {
    await conn.close();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      // Windows does not delete a library this process still has loaded (the copy under the apostrophe directory);
      // the temporary folder is left to the system. Anywhere else the removal must work.
      if (process.platform !== "win32") throw e;
    }
  });

  it("with the real resolver, loads the file inside node_modules/ryugraph and never runs INSTALL", async () => {
    if (!cached) {
      if (process.env.CI) throw new Error(`${BUNDLED_FILE} is missing — node_modules/ryugraph must be @asiaostrich/ryugraph >= ${ALGO_MIN_RYUGRAPH_VERSION}`);
      return;
    }
    statements.length = 0;

    const ranked = await godNodes(conn, 5);

    expect(ranked[0]?.id).toBe("f.core");
    expect(statements.some((s) => /INSTALL\s+ALGO/i.test(s)), `INSTALL ran: ${statements.join(" | ")}`).toBe(false);
    expect(statements).toContain(`LOAD EXTENSION "${BUNDLED_FILE.replace(/\\/g, "/")}";`);
  });

  it("loads from a package directory whose path has an apostrophe and never runs INSTALL", async () => {
    if (!cached) {
      if (process.env.CI) throw new Error(`${BUNDLED_FILE} is missing — node_modules/ryugraph must be @asiaostrich/ryugraph >= ${ALGO_MIN_RYUGRAPH_VERSION}`);
      return; // local machine without a built extension: nothing real to load
    }
    // A package directory whose path has an apostrophe, like a real user's home might.
    const pkgDir = join(dir, "node_modules", "@asiaostrich", "o'brien-algo");
    mkdirSync(pkgDir, { recursive: true });
    copyFileSync(cached, join(pkgDir, "libalgo.ryu_extension"));
    setBundledAlgoResolver(() => ({ pkg: "ryugraph", path: join(pkgDir, "libalgo.ryu_extension").replace(/\\/g, "/") }));
    statements.length = 0;

    const ranked = await godNodes(conn, 5);

    expect(ranked[0]?.id).toBe("f.core");
    expect(statements.some((s) => /INSTALL\s+ALGO/i.test(s)), `INSTALL ran: ${statements.join(" | ")}`).toBe(false);
    expect(statements.some((s) => s.startsWith("LOAD EXTENSION \"") && s.includes("o'brien-algo"))).toBe(true);
  });

  it("a graph still opens after the package that loaded ALGO is gone", async () => {
    if (!cached) {
      if (process.env.CI) throw new Error(`${BUNDLED_FILE} is missing — node_modules/ryugraph must be @asiaostrich/ryugraph >= ${ALGO_MIN_RYUGRAPH_VERSION}`);
      return;
    }
    // Its own folder: the library this test loads must be one no process still holds when it is removed.
    const own = mkdtempSync(join(tmpdir(), "engram-test-algo-moved-"));
    const loader = buildEntry("test/helpers/load-algo-and-die.ts");
    try {
      const pkgDir = join(own, "node_modules", "@asiaostrich", "moved-algo");
      mkdirSync(pkgDir, { recursive: true });
      const extFile = join(pkgDir, "libalgo.ryu_extension").replace(/\\/g, "/");
      copyFileSync(cached, extFile);
      const db = join(own, "graph.db");

      // The process ends without closing the graph: that is what egr leaves on disk when it is stopped. Closing
      // first would checkpoint and hide the defect.
      const load = spawnSync(process.execPath, [loader.file, db, extFile], { encoding: "utf8", timeout: 120_000 });
      expect(load.stdout, `the loading process said nothing:\n${load.stderr}`).not.toBe("");
      const loaded = JSON.parse(load.stdout.trim()) as { top: string; statements: string[] };
      expect(loaded.top).toBe("f.core");
      expect(loaded.statements).toContain(`LOAD EXTENSION "${extFile}";`);

      rmSync(join(own, "node_modules"), { recursive: true, force: true });

      // Reopen in a fresh process: the library is loaded in neither, so a replayed load has to find the file.
      const ryugraph = pathToFileURL(join(ROOT, "node_modules/ryugraph/index.mjs")).href;
      const script =
        `import ryu from ${JSON.stringify(ryugraph)};` +
        `const c = new ryu.Connection(new ryu.Database(${JSON.stringify(db)}));` +
        `const r = await c.query("MATCH (f:Function) RETURN count(f) AS n");` +
        `console.log(JSON.stringify(await r.getAll()));`;
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
      expect(child.status, `reopen failed:\n${child.stderr}`).toBe(0);
      expect(JSON.parse(child.stdout.trim())[0]?.n).toBe(2);
    } finally {
      loader.cleanup();
      rmSync(own, { recursive: true, force: true });
    }
  });
});

describe("ensureAlgoExtension without a bundled extension", () => {
  beforeEach(() => {
    // The download host is reachable unless a test says otherwise: these tests are about
    // what happens after that question, and must not depend on this machine's network.
    setAlgoHostProbe(async () => {});
  });

  afterEach(() => {
    setBundledAlgoResolver(null);
    setAlgoHostProbe(null);
    resetAlgoStateForTests();
  });

  it("an INSTALL failure says first that the installed ryugraph has no extension file, and which ryugraph has it", async () => {
    setBundledAlgoResolver(() => ({ pkg: "ryugraph", path: null }));
    const fake = {
      execute: async (cypher: string) => {
        if (/INSTALL\s+ALGO/i.test(cypher)) {
          throw new Error("IO exception: Failed to download extension: algo (ERROR: Could not establish connection)");
        }
      },
      query: async () => [],
    } as unknown as GraphConnection;

    const err = await godNodes(fake, 5).then(
      () => null,
      (e: unknown) => e as Error,
    );

    expect(err).toBeInstanceOf(Error);
    const firstLine = (err?.message ?? "").split("\n")[0] ?? "";
    expect(firstLine).toContain(`the installed ryugraph has no ALGO extension at extensions/${process.platform}-${process.arch}/libalgo.ryu_extension`);
    expect(err?.message).toContain(ALGO_MIN_RYUGRAPH_VERSION);
    expect(err?.message).toMatch(/mirror/i);
  });

  it("a platform nothing is built for says so instead of naming a package", async () => {
    setBundledAlgoResolver(() => ({ pkg: null, path: null }));
    const fake = {
      execute: async (cypher: string) => {
        if (/INSTALL\s+ALGO/i.test(cypher)) throw new Error("IO exception: Failed to download extension: algo");
      },
      query: async () => [],
    } as unknown as GraphConnection;

    const err = await godNodes(fake, 5).then(
      () => null,
      (e: unknown) => e as Error,
    );

    expect(err?.message).not.toContain("extensions/");
    expect(err?.message).toMatch(/no prebuilt/i);
  });

  it("a load by name from ~/.ryu is checkpointed too — its WAL record names the cached file's absolute path", async () => {
    setBundledAlgoResolver(() => ({ pkg: null, path: null }));
    const statements: string[] = [];
    const fake = {
      execute: async (cypher: string) => {
        statements.push(cypher);
      },
      query: async () => [],
    } as unknown as GraphConnection;

    await godNodes(fake, 5);

    const load = statements.findIndex((s) => /^LOAD EXTENSION ALGO/i.test(s));
    expect(load, statements.join(" | ")).toBeGreaterThanOrEqual(0);
    expect(statements[load + 1]).toBe("CHECKPOINT;");
  });
});

describe("a download host that does not answer is not waited for (dev-platform #501: INSTALL ALGO alone waited 75 s)", () => {
  let home: string;
  let savedHome: { HOME?: string; USERPROFILE?: string };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "engram-test-algo-nohost-"));
    savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = home; // os.homedir() reads these: an empty ryugraph cache, not this developer's
    process.env.USERPROFILE = home;
    setBundledAlgoResolver(() => ({ pkg: null, path: null }));
  });

  afterEach(() => {
    for (const k of ["HOME", "USERPROFILE"] as const) {
      if (savedHome[k] === undefined) delete process.env[k];
      else process.env[k] = savedHome[k];
    }
    setBundledAlgoResolver(null);
    setAlgoHostProbe(null);
    resetAlgoStateForTests();
    rmSync(home, { recursive: true, force: true });
  });

  function recordingConn(statements: string[]): GraphConnection {
    return {
      execute: async (cypher: string) => {
        statements.push(cypher);
      },
      query: async () => [],
    } as unknown as GraphConnection;
  }

  it("with no package and an empty cache, an unreachable host fails fast and INSTALL ALGO never runs", async () => {
    setAlgoHostProbe(async () => {
      throw Object.assign(new Error("fetch failed"), { cause: { code: "ETIMEDOUT" } });
    });
    const statements: string[] = [];
    const t0 = Date.now();

    const err = await godNodes(recordingConn(statements), 5).then(() => null, (e: unknown) => e as Error);

    expect(err, "god-nodes must fail, not hang or succeed").toBeInstanceOf(Error);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(statements.some((s) => /INSTALL\s+ALGO/i.test(s)), statements.join(" | ")).toBe(false);
    expect(err?.message).toContain("Could not reach extension.ryugraph.io");
    expect(err?.message).toContain("ETIMEDOUT");
    expect(err?.message, "the reader still gets the way out").toMatch(/make extension-release/);
  });

  it("a probe that times out names the limit, not an error code", async () => {
    setAlgoHostProbe(async () => {
      throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    });
    expect(await algoDownloadBlocker(home)).toMatch(/no answer within 5 s/);
  });

  it("when ryugraph's cache already holds the extension the host is not even asked, and INSTALL ALGO runs", async () => {
    const dir = join(home, ".ryu", "extension", ALGO_EXTENSION_VERSION, "some_platform", "algo");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "libalgo.ryu_extension"), "stand-in; only its presence matters here");
    let asked = 0;
    setAlgoHostProbe(async () => {
      asked++;
      throw new Error("unreachable");
    });
    const statements: string[] = [];

    await godNodes(recordingConn(statements), 5);

    expect(asked).toBe(0);
    expect(ryuCacheHoldsAlgo(home)).toBe(true);
    expect(statements.some((s) => /INSTALL\s+ALGO/i.test(s))).toBe(true);
  });

  it("a reachable host goes on to INSTALL ALGO as before", async () => {
    setAlgoHostProbe(async () => {});
    const statements: string[] = [];
    await godNodes(recordingConn(statements), 5);
    expect(statements.some((s) => /INSTALL\s+ALGO/i.test(s))).toBe(true);
    expect(statements.some((s) => /^LOAD EXTENSION ALGO/i.test(s))).toBe(true);
  });

  it("an empty cache directory does not count as a cache", () => {
    mkdirSync(join(home, ".ryu", "extension", ALGO_EXTENSION_VERSION, "p", "algo"), { recursive: true });
    expect(ryuCacheHoldsAlgo(home)).toBe(false);
    expect(ryuCacheHoldsAlgo(join(home, "nowhere"))).toBe(false);
  });
});
