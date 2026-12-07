/**
 * XSPEC-416 — the ALGO extension ships as per-platform packages and loads offline.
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
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GraphConnection } from "../src/graph-db/connection.js";
import { initSchema } from "../src/graph-db/schema.js";
import {
  ALGO_EXTENSION_VERSION,
  ALGO_PACKAGES_NOT_YET_PUBLISHED,
  ALGO_PLATFORM_PACKAGES,
  algoDownloadBlocker,
  algoLoadStatement,
  algoPackageFor,
  resolveBundledAlgo,
  ryuCacheHoldsAlgo,
  setAlgoHostProbe,
  setBundledAlgoResolver,
} from "../src/structural-memory/algo-extension.js";
import { godNodes, resetAlgoStateForTests } from "../src/structural-memory/query.js";

const ROOT = join(__dirname, "..");

describe("algoPackageFor", () => {
  it("maps each ryugraph prebuilt platform to its package", () => {
    expect(algoPackageFor("win32", "x64")).toBe("@asiaostrich/engramgraph-algo-win32-x64");
    expect(algoPackageFor("linux", "x64")).toBe("@asiaostrich/engramgraph-algo-linux-x64");
    expect(algoPackageFor("darwin", "arm64")).toBe("@asiaostrich/engramgraph-algo-darwin-arm64");
    expect(algoPackageFor("darwin", "x64")).toBe("@asiaostrich/engramgraph-algo-darwin-x64");
    expect(algoPackageFor("linux", "arm64")).toBe("@asiaostrich/engramgraph-algo-linux-arm64");
  });

  it("returns null for a platform nothing is built for", () => {
    expect(algoPackageFor("win32", "arm64")).toBeNull();
    expect(algoPackageFor("freebsd", "x64")).toBeNull();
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
        "take linux-arm64 back out of ALGO_PLATFORM_PACKAGES and the algo-packages.yml matrix, and restore the README 'broken upstream' row",
    ).toBe(0xb7);
    expect(readFileSync(arm).equals(readFileSync(x64)), "the two engine files are byte-identical").toBe(false);
  });

  it("the table, which is what the package script and the resolver read, lists it", () => {
    expect(ALGO_PLATFORM_PACKAGES["linux-arm64"]).toBe("@asiaostrich/engramgraph-algo-linux-arm64");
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

  it("optionalDependencies pin every platform package at that version, except those still waiting for their first publish", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      optionalDependencies?: Record<string, string>;
    };
    const pinned = Object.entries(pkg.optionalDependencies ?? {}).filter(([n]) =>
      n.startsWith("@asiaostrich/engramgraph-algo-"),
    );
    for (const [name, version] of pinned) {
      expect(version, name).toBe(ALGO_EXTENSION_VERSION);
    }
    const pinnedNames = pinned.map(([n]) => n);
    const all = Object.values(ALGO_PLATFORM_PACKAGES);
    // A package waiting for its first publish is in the table but must not be pinned: npm cannot install a name that does not exist.
    for (const waiting of ALGO_PACKAGES_NOT_YET_PUBLISHED) {
      expect(all, `${waiting} is listed as not yet published but is not a platform package`).toContain(waiting);
      expect(
        pinnedNames,
        `${waiting} is pinned in optionalDependencies: it has been published, so remove it from ALGO_PACKAGES_NOT_YET_PUBLISHED`,
      ).not.toContain(waiting);
    }
    expect(
      pinnedNames.sort(),
      "every platform package not waiting for its first publish must be pinned in optionalDependencies (and so in package-lock.json)",
    ).toEqual(all.filter((n) => !ALGO_PACKAGES_NOT_YET_PUBLISHED.includes(n)).sort());
  });
});

describe("resolveBundledAlgo", () => {
  it("returns a forward-slash path when the package resolves (Windows backslashes are a parser error)", () => {
    const r = resolveBundledAlgo({
      platform: "win32",
      arch: "x64",
      resolve: () => "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@asiaostrich\\engramgraph-algo-win32-x64\\package.json",
      exists: () => true,
    });
    expect(r.pkg).toBe("@asiaostrich/engramgraph-algo-win32-x64");
    expect(r.path).toBe(
      "C:/Users/me/AppData/Roaming/npm/node_modules/@asiaostrich/engramgraph-algo-win32-x64/libalgo.ryu_extension",
    );
  });

  it("names the package it looked for when it is not installed", () => {
    const r = resolveBundledAlgo({
      platform: "linux",
      arch: "x64",
      resolve: () => {
        throw new Error("Cannot find module");
      },
      exists: () => true,
    });
    expect(r.pkg).toBe("@asiaostrich/engramgraph-algo-linux-x64");
    expect(r.path).toBeNull();
  });

  it("does not claim a package whose file is missing", () => {
    const r = resolveBundledAlgo({
      platform: "linux",
      arch: "x64",
      resolve: () => "/n/@asiaostrich/engramgraph-algo-linux-x64/package.json",
      exists: () => false,
    });
    expect(r.path).toBeNull();
  });
});

describe("algoLoadStatement", () => {
  it("survives an apostrophe in the path (a Windows user name can have one)", () => {
    expect(algoLoadStatement("C:/Users/o'brien/x/libalgo.ryu_extension")).toBe(
      'LOAD EXTENSION "C:/Users/o\'brien/x/libalgo.ryu_extension";',
    );
  });
});

describe("ensureAlgoExtension with a bundled package (real ryugraph)", () => {
  let dir: string;
  let conn: GraphConnection;
  const statements: string[] = [];
  let cached: string | undefined;

  beforeAll(async () => {
    // The file CI builds into ryugraph's cache (ci.yml), or a developer's own copy.
    const base = join(homedir(), ".ryu", "extension", ALGO_EXTENSION_VERSION);
    if (existsSync(base)) {
      for (const platform of readdirSync(base)) {
        const f = join(base, platform, "algo", "libalgo.ryu_extension");
        if (existsSync(f)) cached = f;
      }
    }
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
    rmSync(dir, { recursive: true, force: true });
  });

  it("loads from the package directory and never runs INSTALL", async () => {
    if (!cached) {
      if (process.env.CI) throw new Error(`no ALGO extension in ~/.ryu/extension/${ALGO_EXTENSION_VERSION} — ci.yml should have built one`);
      return; // local machine without a built extension: nothing real to load
    }
    // A package directory whose path has an apostrophe, like a real user's home might.
    const pkgDir = join(dir, "node_modules", "@asiaostrich", "o'brien-algo");
    mkdirSync(pkgDir, { recursive: true });
    copyFileSync(cached, join(pkgDir, "libalgo.ryu_extension"));
    setBundledAlgoResolver(() => ({ pkg: "@asiaostrich/engramgraph-algo-test", path: join(pkgDir, "libalgo.ryu_extension").replace(/\\/g, "/") }));
    statements.length = 0;

    const ranked = await godNodes(conn, 5);

    expect(ranked[0]?.id).toBe("f.core");
    expect(statements.some((s) => /INSTALL\s+ALGO/i.test(s)), `INSTALL ran: ${statements.join(" | ")}`).toBe(false);
    expect(statements.some((s) => s.startsWith("LOAD EXTENSION \"") && s.includes("o'brien-algo"))).toBe(true);
  });

  it("a graph still opens after the package that loaded ALGO is gone", async () => {
    if (!cached) {
      if (process.env.CI) throw new Error(`no ALGO extension in ~/.ryu/extension/${ALGO_EXTENSION_VERSION} — ci.yml should have built one`);
      return;
    }
    const pkgDir = join(dir, "node_modules", "@asiaostrich", "moved-algo");
    mkdirSync(pkgDir, { recursive: true });
    const extFile = join(pkgDir, "libalgo.ryu_extension");
    copyFileSync(cached, extFile);
    setBundledAlgoResolver(() => ({ pkg: "@asiaostrich/engramgraph-algo-test", path: extFile.replace(/\\/g, "/") }));

    await godNodes(conn, 5);

    // Copy the files while the connection is still open: that is what egr leaves
    // on disk when it exits. Closing first would checkpoint and hide the defect.
    const snap = join(dir, "snapshot");
    mkdirSync(snap);
    for (const f of readdirSync(dir).filter((n) => n.startsWith("graph.db"))) copyFileSync(join(dir, f), join(snap, f));
    // Remove every package this connection loaded from, not just this one: a
    // second LOAD of an already-loaded library writes no new record, so the WAL
    // may still name the previous test's directory.
    rmSync(join(dir, "node_modules"), { recursive: true, force: true });

    // Reopen in a fresh process. In this one the library is still loaded, so a
    // replayed load finds it in memory and the missing file never matters.
    const ryugraph = pathToFileURL(join(ROOT, "node_modules/ryugraph/index.mjs")).href;
    const script =
      `import ryu from ${JSON.stringify(ryugraph)};` +
      `const c = new ryu.Connection(new ryu.Database(${JSON.stringify(join(snap, "graph.db"))}));` +
      `const r = await c.query("MATCH (f:Function) RETURN count(f) AS n");` +
      `console.log(JSON.stringify(await r.getAll()));`;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
    expect(child.status, `reopen failed:\n${child.stderr}`).toBe(0);
    expect(JSON.parse(child.stdout.trim())[0]?.n).toBe(2);
  });
});

describe("ensureAlgoExtension without a bundled package", () => {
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

  it("an INSTALL failure names the platform package that was missing, first", async () => {
    setBundledAlgoResolver(() => ({ pkg: "@asiaostrich/engramgraph-algo-win32-x64", path: null }));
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
    expect(firstLine).toContain("@asiaostrich/engramgraph-algo-win32-x64");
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

    expect(err?.message).not.toContain("@asiaostrich/engramgraph-algo-");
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

describe("a missing platform package that was never published (linux-arm64 before its first publish)", () => {
  beforeEach(() => setAlgoHostProbe(async () => {}));
  afterEach(() => {
    setBundledAlgoResolver(null);
    setAlgoHostProbe(null);
    resetAlgoStateForTests();
  });

  it("says the package has not been published, and does not send the reader to check an npm mirror for it", async () => {
    setBundledAlgoResolver(() => ({ pkg: "@asiaostrich/engramgraph-algo-linux-arm64", path: null }));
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

    const firstLine = (err?.message ?? "").split("\n")[0] ?? "";
    expect(firstLine).toContain("@asiaostrich/engramgraph-algo-linux-arm64 has not been published to npm yet");
    expect(err?.message).not.toMatch(/mirror/i);
    expect(err?.message, "the offline recipe is still there").toMatch(/make extension-release/);
  });

  it("a published package that is missing still gets the mirror advice", async () => {
    setBundledAlgoResolver(() => ({ pkg: "@asiaostrich/engramgraph-algo-linux-x64", path: null }));
    const fake = {
      execute: async (cypher: string) => {
        if (/INSTALL\s+ALGO/i.test(cypher)) throw new Error("IO exception: Failed to download extension: algo");
      },
      query: async () => [],
    } as unknown as GraphConnection;
    const err = await godNodes(fake, 5).then(() => null, (e: unknown) => e as Error);
    expect(err?.message).toMatch(/mirror/i);
    expect(err?.message).not.toContain("has not been published");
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
