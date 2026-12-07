// implements XSPEC-416
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";

/**
 * dev-platform #501 (decision 932): the ALGO extension ships INSIDE the ryugraph package
 * (`extensions/<platform>-<arch>/libalgo.ryu_extension`, from @asiaostrich/ryugraph
 * 25.9.1-asiaostrich.4), so `god-nodes`, `communities` and `related` load it from there and
 * need no download and no separate @asiaostrich/engramgraph-algo-* package.
 *
 * Everything here goes through the built `egr` CLI as a child process, the way a user runs it,
 * with HOME pointing at an EMPTY directory: ryugraph's own `~/.ryu` cache cannot be what makes
 * it work, and a fallback to `INSTALL ALGO` would write there (or fail offline).
 *
 * The path the extension was loaded from is asserted, not just the ranking: with the resolver
 * cut, a machine that has network or a `~/.ryu` copy would still produce a ranking, and a test
 * that only read the ranking would stay green.
 */

const KEY = `${process.platform}-${process.arch}`;
const require_ = createRequire(import.meta.url);

/** ryugraph's package directory, found by this test itself, not by egr's resolver. */
function ryugraphDir(): string {
  return dirname(require_.resolve("ryugraph"));
}

interface DoctorJson {
  networkStatus: string;
  algo: { source: string; package: string | null; path: string | null; detail: string };
}

let built: BuiltEgr;
let work: string;
let emptyHome: string;
let db: string;

function egr(argv: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [built.cli, ...argv], {
    encoding: "utf8",
    env: { ...process.env, HOME: emptyHome, USERPROFILE: emptyHome, ENGRAM_DB: db, ...extraEnv },
    cwd: work,
    timeout: 120_000,
  });
}

beforeAll(() => {
  built = buildEgr();
  work = mkdtempSync(join(tmpdir(), "egr-algo-in-ryugraph-"));
  emptyHome = join(work, "empty-home");
  mkdirSync(emptyHome);
  const proj = join(work, "proj");
  mkdirSync(proj);
  // `hub` is called by three functions, so PageRank puts it first; `c` also calls `a`, so there is one cluster.
  writeFileSync(
    join(proj, "a.ts"),
    [
      "export function hub() { return 1; }",
      "export function a() { return hub(); }",
      "export function b() { return hub(); }",
      "export function c() { return hub() + a(); }",
      "",
    ].join("\n"),
  );
  db = join(work, "graph.db");
  const r = spawnSync(process.execPath, [built.cli, "index", proj], { encoding: "utf8", env: { ...process.env, HOME: emptyHome, ENGRAM_DB: db } });
  if (r.status !== 0) throw new Error(r.stderr);
}, 180_000);

afterAll(() => {
  built?.cleanup();
  rmSync(work, { recursive: true, force: true });
});

describe("dev-platform #501: the ALGO extension comes from inside the ryugraph package", () => {
  it("the installed ryugraph carries the extension for this machine (precondition, found without egr)", () => {
    const file = join(ryugraphDir(), "extensions", KEY, "libalgo.ryu_extension");
    expect(existsSync(file), `${file} is missing: node_modules/ryugraph must be @asiaostrich/ryugraph >= 25.9.1-asiaostrich.4`).toBe(true);
  });

  it("egr god-nodes ranks the hub first, loading the extension from node_modules/ryugraph and writing nothing to HOME [algo-in-ryugraph-god-nodes]", () => {
    const expected = join(ryugraphDir(), "extensions", KEY, "libalgo.ryu_extension").replace(/\\/g, "/");

    const doctor = JSON.parse(egr(["doctor", "--json"]).stdout) as DoctorJson;
    expect(doctor.algo.source).toBe("bundled-package");
    expect(doctor.algo.path).toBe(expected);
    expect(doctor.networkStatus).toBe("none");

    const r = egr(["god-nodes", "--json"]);
    expect(r.status, `egr god-nodes: ${r.stderr}`).toBe(0);
    const ranked = JSON.parse(r.stdout) as Array<{ name: string; label: string; rank: number }>;
    const functions = ranked.filter((n) => n.label === "Function");
    expect(functions.map((n) => n.name).slice(0, 1), JSON.stringify(ranked)).toEqual(["hub"]);
    expect(functions[0]!.rank).toBeGreaterThan(functions[1]!.rank);

    expect(existsSync(join(emptyHome, ".ryu")), "the extension must load by path from the package, not INSTALL into the home directory").toBe(false);
  });

  it("egr communities clusters the functions from the same bundled file [algo-in-ryugraph-communities]", () => {
    const r = egr(["communities", "--json"]);
    expect(r.status, `egr communities: ${r.stderr}`).toBe(0);
    const out = JSON.parse(r.stdout) as { communities: Array<{ name: string; communityId: number }>; communityCount: number };
    expect(out.communityCount).toBeGreaterThanOrEqual(1);
    expect(out.communities.map((m) => m.name).sort(), JSON.stringify(out)).toEqual(["a", "b", "c", "hub"]);
    expect(existsSync(join(emptyHome, ".ryu"))).toBe(false);
  });
});
