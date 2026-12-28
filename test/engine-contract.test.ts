// implements XSPEC-549 R5
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { isLockContention } from "../src/graph-db/lease.js";
import { mergeEdgesHead } from "../src/graph-db/writer.js";

/**
 * The graph engine's behaviour that EngramGraph depends on, measured against the real engine (XSPEC-549 R5).
 *
 * Every test opens a real database file in a temp directory and talks to the engine package directly. Nothing
 * here goes through `GraphConnection` or `openGraph` on purpose: if it did, a change in egr could hide a change in
 * the engine, and this file exists to say "the engine still does what egr was written against". The one piece of egr
 * code it does call is `isLockContention`, because the claim being pinned is "the engine's refusal is recognised by
 * the function egr uses to recognise it" (`src/graph-db/lease.ts`).
 *
 * ## Changing the engine
 *
 * The package under test is `EGR_ENGINE_PACKAGE`, default `ryugraph`. In this repo `ryugraph` is an npm alias
 * (`"ryugraph": "npm:@asiaostrich/ryugraph@…"` in package.json), so to run the same contract against another
 * engine, point the alias at it and run this file again, for example
 *
 *     npm install --legacy-peer-deps --no-save ryugraph@npm:@ladybugdb/core@<version>
 *     npx vitest run test/engine-contract.test.ts
 *
 * or, without touching the alias, install it under its own name and set `EGR_ENGINE_PACKAGE=@ladybugdb/core`.
 * Not every test is expected to pass on a different engine: a red test is an itemised difference, and
 * `docs/engine-dependencies.md` says which egr code each one belongs to. Tests marked "(characterization)" pin a
 * quirk egr works around: if one of those turns red on a new engine the quirk is gone, which is good news, and the
 * workaround named in the doc can be reconsidered. The engine-specific constants that a swap changes are all in the
 * block below.
 *
 * Every test sets itself up (its own directory, its own holder process), so any one of them can run alone with
 * `-t "<name>"`.
 */

// --- What a different engine changes -----------------------------------------------------------------------------
const ENGINE = process.env.EGR_ENGINE_PACKAGE ?? "ryugraph";
/** Position of the read-only flag in `new Database(path, bufferPool, compression, readOnly)`. 0-based index 3. */
const READ_ONLY_ARG = 3;
/** The file the engine's ALGO extension is called inside the engine package (`libalgo.ryu_extension`, `libalgo.lbug_extension`, …). */
const ALGO_FILE = /^libalgo\./;
// ------------------------------------------------------------------------------------------------------------------

const require_ = createRequire(import.meta.url);
const ENGINE_ENTRY = require_.resolve(ENGINE);
const ENGINE_DIR = dirname(ENGINE_ENTRY);
const KEY = `${process.platform}-${process.arch}`;

/** Source for a child process: `E` is the engine, `DB` the database path, `RO` the read-only flag position helper. */
function prelude(db: string): string {
  return `
    const E = require(${JSON.stringify(ENGINE_ENTRY)});
    const DB = ${JSON.stringify(db)};
    function open(readOnly) {
      const args = [DB, undefined, undefined, undefined];
      args[${READ_ONLY_ARG}] = readOnly === true;
      const db = new E.Database(...args);
      return { db, conn: new E.Connection(db) };
    }
    async function rows(conn, cypher, params) {
      let r = params ? await conn.execute(await conn.prepare(cypher), params) : await conn.query(cypher);
      const all = Array.isArray(r) ? r : [r];
      const out = await all[all.length - 1].getAll();
      all.forEach((x) => x.close());
      return out;
    }
    const show = (v) => JSON.stringify(v, (k, x) => (typeof x === "bigint" ? "bigint:" + x : x));
  `;
}

/** Run a script in a child node process to completion; the script prints one JSON value on its last line. */
function runChild(db: string, body: string, env: NodeJS.ProcessEnv = {}): { out: unknown; stderr: string; status: number | null } {
  const r = spawnSync(process.execPath, ["-e", `${prelude(db)}\n(async () => {\n${body}\n})().catch((e) => { console.error(String(e && e.stack || e)); process.exit(9); });`], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 60_000,
  });
  const last = (r.stdout ?? "").trim().split("\n").pop() ?? "";
  let out: unknown = null;
  try {
    out = last ? JSON.parse(last) : null;
  } catch {
    out = { unparsed: last };
  }
  return { out, stderr: r.stderr ?? "", status: r.status };
}

interface Probe {
  /** "open" = `new Database` threw; "query" = the first query threw; "ok" = both worked. */
  phase: "open" | "query" | "ok";
  message: string | null;
  rows: unknown;
}

/** Open the database in a child (read-only or not), run one query, report where it failed and with what text. */
function probe(db: string, readOnly: boolean, cypher: string): Probe {
  const r = runChild(
    db,
    `
    let handle;
    try { handle = open(${readOnly}); } catch (e) { console.log(show({ phase: "open", message: String(e.message), rows: null })); process.exit(0); }
    try {
      const got = await rows(handle.conn, ${JSON.stringify(cypher)});
      console.log(show({ phase: "ok", message: null, rows: got }));
    } catch (e) {
      console.log(show({ phase: "query", message: String(e.message), rows: null }));
    }
    process.exit(0);
    `,
  );
  if (r.status !== 0 && !r.out) throw new Error(`probe child failed (${r.status}): ${r.stderr}`);
  return r.out as Probe;
}

/** Create the database file with one `Spec` row, folded into the main file (no .wal left). */
function seed(db: string): void {
  const r = runChild(
    db,
    `
    const { db: d, conn } = open(false);
    await conn.query("CREATE NODE TABLE Spec(id STRING, title STRING, PRIMARY KEY(id))");
    await conn.query("CREATE (:Spec {id: 'SPEC-1', title: 'seed'})");
    await conn.query("CHECKPOINT");
    await conn.close();
    await d.close();
    console.log("true");
    process.exit(0);
    `,
  );
  if (r.out !== true) throw new Error(`seed failed (${r.status}): ${r.stderr}`);
}

/**
 * A process that opens the database (for writing, or read-only) and keeps it until told otherwise on stdin:
 * `close` closes the connection and the database and the process stays alive (the shape of `GraphLease.release()`:
 * a long-lived process lets go of the file without exiting), `exit` ends it with `process.exit(0)` and no close (the
 * way `egr` ends). Its Database and Connection stay on globalThis and it forces two collections before it says
 * "held" (the same reason as in `test/cli-exit-codes.test.ts`: a holder whose handles are collected lets go of the
 * lock while still running, and the test then measures an unlocked file).
 */
function startHolder(db: string, readOnly = false): Promise<ChildProcess> {
  const child = spawn(
    process.execPath,
    [
      "--expose-gc",
      "-e",
      `${prelude(db)}
       try {
         const h = open(${readOnly});
         globalThis.__held = [h.db, h.conn];
         h.conn.query("RETURN 1")
           .then(async () => { for (let i = 0; i < 2; i++) { global.gc(); await new Promise((r) => setTimeout(r, 100)); } process.stdout.write("held\\n"); })
           .catch((e) => { console.error(String(e)); process.exit(3); });
         process.stdin.on("data", async (d) => {
           const cmd = String(d).trim();
           if (cmd === "close") {
             try { await h.conn.close(); await h.db.close(); process.stdout.write("closed\\n"); }
             catch (e) { console.error("close failed: " + String(e)); process.exit(4); }
           } else if (cmd === "exit") { process.exit(0); }
         });
         setInterval(() => {}, 1000);
       } catch (e) { console.error(String(e)); process.exit(3); }`,
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr!.on("data", (d) => (stderr += String(d)));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`lock holder did not start: ${stderr}`)), 30_000);
    child.stdout!.on("data", (d) => {
      if (String(d).includes("held")) {
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`lock holder exited ${code}: ${stderr}`));
    });
  });
}

/** Tell the holder to `close` its handles (it stays alive) and wait until it says so. */
function closeHandles(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the holder did not report closing")), 30_000);
    child.stdout!.on("data", (d) => {
      if (String(d).includes("closed")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", (code) => reject(new Error(`the holder exited (${code}) instead of closing`)));
    child.stdin!.write("close\n");
  });
}

/** Tell the holder to end with `process.exit(0)` and no close, and wait until it has. */
async function endWithoutClose(child: ChildProcess): Promise<void> {
  const done = exited(child);
  child.stdin!.write("exit\n");
  await done;
}

function exited(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("exit", () => resolve());
  });
}

let dir: string;
let db: string;
const holders: ChildProcess[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "egr-engine-contract-"));
  db = join(dir, "graph.db");
});

afterEach(async () => {
  for (const h of holders.splice(0)) {
    h.kill("SIGKILL");
    await exited(h);
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("engine contract: locks (src/graph-db/lease.ts, open.ts, cli/index.ts, cli/watch.ts)", () => {
  it("[engine-lock-ro-refused] a read-only open is refused while another process holds the database for writing, and isLockContention recognizes the refusal", async () => {
    seed(db);
    holders.push(await startHolder(db));

    const p = probe(db, true, "MATCH (s:Spec) RETURN count(*) AS n");

    expect(p.phase, `the read-only reader must be refused, not served (got ${JSON.stringify(p)})`).not.toBe("ok");
    expect(p.message).toBeTruthy();
    // The function egr uses to tell "someone else has the file" from every other failure, fed the engine's real text.
    expect(isLockContention(new Error(p.message!)), `engine text not recognised as lock contention: ${p.message}`).toBe(true);
  });

  it("[engine-lock-rw-refused] a second read-write open is refused while another process holds the database for writing (single writer)", async () => {
    seed(db);
    holders.push(await startHolder(db));

    const p = probe(db, false, "RETURN 1 AS ok");

    expect(p.phase).not.toBe("ok");
    expect(isLockContention(new Error(p.message!)), p.message ?? "").toBe(true);
  });

  it("[engine-lock-at-first-query] opening alone does not take the lock: the refusal arrives at the first query, which is why lease.ts runs one", async () => {
    seed(db);
    holders.push(await startHolder(db));

    const p = probe(db, true, "RETURN 1 AS ok");

    // `openAndTakeLock` (lease.ts) runs `RETURN 1` right after the open for this reason. If an engine refuses at
    // open instead, the retry loop still sees it (the open is inside the same try), so this is a documented
    // difference rather than a break: the test names it.
    expect(p.phase).toBe("query");
  });

  it("[engine-lock-released-on-close] a writer that closes its handles and stays alive releases the file: a read-only open succeeds and reads the data (the release path of a long-lived process)", async () => {
    seed(db);
    const holder = await startHolder(db);
    holders.push(holder);
    expect(probe(db, true, "RETURN 1 AS ok").phase, "precondition: the holder really holds the file").not.toBe("ok");

    await closeHandles(holder);
    expect(holder.exitCode, "the holder must still be running: this test is about close(), not about the process ending").toBeNull();

    const p = probe(db, true, "MATCH (s:Spec) RETURN s.id AS id");
    expect(p, JSON.stringify(p)).toMatchObject({ phase: "ok", rows: [{ id: "SPEC-1" }] });
  });

  it("[engine-lock-reader-released-on-close] a READ-ONLY holder that closes its handles and stays alive releases the file for a writer (GraphLease.release: the MCP server must not block egr index)", async () => {
    seed(db);
    const holder = await startHolder(db, true);
    holders.push(holder);
    // XSPEC-457: a reader that stays open refuses every writer. That is the reason the lease closes after each query.
    expect(probe(db, false, "RETURN 1 AS ok").phase, "precondition: an open read-only handle must refuse a writer").not.toBe("ok");

    await closeHandles(holder);
    expect(holder.exitCode).toBeNull();

    const w = probe(db, false, "MATCH (s:Spec) RETURN s.id AS id");
    expect(w, JSON.stringify(w)).toMatchObject({ phase: "ok", rows: [{ id: "SPEC-1" }] });
  });

  it("[engine-lock-released-on-exit] a holder that ends with process.exit(0) and no close, the way egr ends, releases the file: a read-only open succeeds and reads the data", async () => {
    seed(db);
    const holder = await startHolder(db);
    holders.push(holder);
    expect(probe(db, true, "RETURN 1 AS ok").phase, "precondition: the holder really holds the file").not.toBe("ok");

    await endWithoutClose(holder);
    expect(holder.exitCode, "the holder must have ended by process.exit(0), not by a signal").toBe(0);

    const p = probe(db, true, "MATCH (s:Spec) RETURN s.id AS id");
    expect(p, JSON.stringify(p)).toMatchObject({ phase: "ok", rows: [{ id: "SPEC-1" }] });
  });

  it("[engine-lock-released-on-kill] once the holder was killed with SIGKILL, a read-only open succeeds and reads the data (a crash must not leave the graph locked)", async () => {
    seed(db);
    const holder = await startHolder(db);
    holders.push(holder);
    expect(probe(db, true, "RETURN 1 AS ok").phase, "precondition: the holder really holds the file").not.toBe("ok");

    holder.kill("SIGKILL");
    await exited(holder);

    const p = probe(db, true, "MATCH (s:Spec) RETURN s.id AS id");
    expect(p, JSON.stringify(p)).toMatchObject({ phase: "ok", rows: [{ id: "SPEC-1" }] });
    // And a writer can take it again: a stale lock would show up here as a refusal.
    const w = probe(db, false, "RETURN 1 AS ok");
    expect(w.phase, JSON.stringify(w)).toBe("ok");
  });
});

describe("engine contract: read-only flag (src/graph-db/connection.ts)", () => {
  it("[engine-readonly-fourth-arg] the 4th positional argument of Database is the read-only flag: a read is served and a write is refused, and without it the write works", () => {
    seed(db);

    const ro = runChild(
      db,
      `
      const { conn } = open(true);
      const read = await rows(conn, "MATCH (s:Spec) RETURN count(*) AS n");
      let write = "accepted";
      try { await conn.query("CREATE (:Spec {id: 'SPEC-2', title: 'x'})"); } catch (e) { write = String(e.message); }
      console.log(show({ read, write }));
      process.exit(0);
      `,
    );
    expect(ro.out, ro.stderr).toMatchObject({ read: [{ n: expect.anything() }] });
    expect(String((ro.out as { write: string }).write)).not.toBe("accepted");
    expect(String((ro.out as { write: string }).write)).toMatch(/read.?only/i);
    // A refused write is not a lock refusal: isLockContention must not take every engine error for one.
    expect(isLockContention(new Error(String((ro.out as { write: string }).write)))).toBe(false);

    const rw = runChild(
      db,
      `
      const { conn } = open(false);
      await conn.query("CREATE (:Spec {id: 'SPEC-3', title: 'x'})");
      const n = await rows(conn, "MATCH (s:Spec) RETURN count(*) AS n");
      console.log(show(n));
      process.exit(0);
      `,
    );
    // SPEC-1 (seed) + SPEC-3. SPEC-2 was refused above.
    expect(Number(String((rw.out as Array<{ n: unknown }>)[0]!.n).replace("bigint:", "")), rw.stderr).toBe(2);
  });
});

describe("engine contract: UNWIND parameters (src/graph-db/writer.ts)", () => {
  /** Create a table with a DOUBLE and two STRING columns, run one `UNWIND` write with `rows`, read everything back ordered by id. */
  let unwindRuns = 0;
  function unwind(rows: unknown[], setClause: string): { stored: Array<Record<string, unknown>> } {
    // A fresh database per call: the table is created inside, and a second call must not meet the first one's.
    const r = runChild(
      join(dir, `unwind-${(unwindRuns += 1)}.db`),
      `
      const { conn } = open(false);
      await conn.query("CREATE NODE TABLE T(id STRING, name STRING, dl STRING, c DOUBLE, PRIMARY KEY(id))");
      await rows(conn, "UNWIND $rows AS r MERGE (n:T {id: r.id}) SET ${setClause}", { rows: ${JSON.stringify(rows)} });
      const stored = await rows(conn, "MATCH (n:T) RETURN n.id AS id, n.name AS name, n.dl AS dl, n.c AS c ORDER BY n.id");
      console.log(show({ stored }));
      process.exit(0);
      `,
    );
    if (!r.out || (r.out as { stored?: unknown }).stored === undefined) throw new Error(`unwind child failed (${r.status}): ${r.stderr}`);
    return r.out as { stored: Array<Record<string, unknown>> };
  }

  it("[engine-unwind-same-types] rows whose values have the same types round-trip exactly, integers bound into a DOUBLE column included (what writer.ts's grouping relies on)", () => {
    const fractions = unwind([{ id: "a", c: 0.5 }, { id: "b", c: 0.25 }], "n.c = r.c");
    expect(fractions.stored.map((r) => r.c)).toEqual([0.5, 0.25]);

    // `confidence` of 1 arrives as a JS integer: a group of integers is written into a DOUBLE column.
    const integers = unwind([{ id: "a", c: 1 }, { id: "b", c: 2 }], "n.c = r.c");
    expect(integers.stored.map((r) => r.c)).toEqual([1, 2]);
  });

  /** The operators of the plan for one statement over an empty `F` table. */
  function plan(statement: string): string {
    const r = runChild(
      join(dir, `plan-${(unwindRuns += 1)}.db`),
      `
      const { conn } = open(false);
      await conn.query("CREATE NODE TABLE F(id STRING, PRIMARY KEY(id))");
      console.log(show(await rows(conn, ${JSON.stringify(`EXPLAIN ${statement.replace("$rows", "[{f: 'a', t: 'b'}]")} RETURN a.id`)})));
      process.exit(0);
      `,
    );
    return JSON.stringify(r.out);
  }

  it("[engine-edge-ends-join] the ends of edges are found by a hash join, not by pairing every row with every node (what keeps the index time of a large project in proportion)", () => {
    const used = plan(mergeEdgesHead("F", "F"));
    expect(used).toContain("HASH_JOIN_PROBE");
    expect(used).not.toContain("CROSS_PRODUCT");
  });

  it("[engine-edge-ends-cross] the shorter form pairs every row with every node (characterization)", () => {
    expect(plan("UNWIND $rows AS r MATCH (a:F {id: r.f}), (b:F {id: r.t})")).toContain("CROSS_PRODUCT");
  });

  it("[engine-unwind-first-row-type] UNWIND takes the element type from the first row: an integer first row makes a later 0.5 come back as something else (characterization)", () => {
    const mixed = unwind([{ id: "a", c: 1 }, { id: "b", c: 0.5 }], "n.c = r.c");
    // writer.ts groups rows by value type so this never happens in egr. This test pins that the hazard still exists:
    // if it goes red on another engine, the grouping is no longer needed there.
    expect(mixed.stored[1]!.c, "the second row's 0.5 was stored correctly: the engine no longer infers the type from the first row").not.toBe(0.5);
  });

  it("[engine-unwind-struct-by-position] fields of the struct in an UNWIND list are read by position, not by name: a row listing its keys in another order lands in the wrong columns (characterization)", () => {
    const swapped = unwind(
      [
        { id: "a", p_name: "A", p_dl: "x" },
        { id: "b", p_dl: "y", p_name: "B" },
      ],
      "n.name = r.p_name, n.dl = r.p_dl",
    );
    // writer.ts binds every row in the key order of its group (`boundProps`), so this never happens in egr.
    expect(swapped.stored[0]).toMatchObject({ name: "A", dl: "x" });
    expect(swapped.stored[1], "row b was stored by name: the engine no longer reads struct fields by position").not.toMatchObject({ name: "B", dl: "y" });
  });

  it("[engine-unwind-same-key-order] rows that list their keys in the same order land in the right columns (what boundProps relies on)", () => {
    const ordered = unwind(
      [
        { id: "a", p_name: "A", p_dl: "x" },
        { id: "b", p_name: "B", p_dl: "y" },
      ],
      "n.name = r.p_name, n.dl = r.p_dl",
    );
    expect(ordered.stored).toEqual([
      { id: "a", name: "A", dl: "x", c: null },
      { id: "b", name: "B", dl: "y", c: null },
    ]);
  });
});

describe("engine contract: exit without close (src/cli/index.ts, graph-db/checkpoint.ts, backup.ts, cmdGc)", () => {
  it("[engine-exit-wal] a process that writes and ends with process.exit() without closing leaves the data in <db>.wal, and a reopen sees it", () => {
    seed(db);
    const r = runChild(
      db,
      `
      const { conn } = open(false);
      await conn.query("CREATE (:Spec {id: 'SPEC-W', title: 'written, never closed'})");
      console.log("true");
      process.exit(0);
      `,
    );
    expect(r.out, r.stderr).toBe(true);

    // egr never awaits close (flush-output.ts, cli/index.ts). What it relies on: the write is not lost, and it sits
    // in the sidecar named `<db>.wal` that backup.ts copies, cmdGc removes and watch.ts ignores.
    expect(existsSync(`${db}.wal`), "no .wal sidecar after an unclosed write: backup.ts / cmdGc / watch.ts assume this name").toBe(true);
    const p = probe(db, true, "MATCH (s:Spec) RETURN s.id AS id ORDER BY id");
    expect(p, JSON.stringify(p)).toMatchObject({ phase: "ok", rows: [{ id: "SPEC-1" }, { id: "SPEC-W" }] });
  });

  it("[engine-exit-checkpoint] CHECKPOINT folds the write-ahead log into the one database file and the data stays readable", () => {
    seed(db);
    const r = runChild(
      db,
      `
      const { conn } = open(false);
      await conn.query("CREATE (:Spec {id: 'SPEC-C', title: 'checkpointed'})");
      await conn.query("CHECKPOINT");
      console.log("true");
      process.exit(0);
      `,
    );
    expect(r.out, r.stderr).toBe(true);

    expect(statSync(db).isFile(), "the database is no longer a single regular file: backup.ts copies it with copyFileAllowingOpenSource").toBe(true);
    expect(existsSync(`${db}.wal`), "the .wal is still there after CHECKPOINT").toBe(false);
    const p = probe(db, true, "MATCH (s:Spec) RETURN s.id AS id ORDER BY id");
    expect(p, JSON.stringify(p)).toMatchObject({ phase: "ok", rows: [{ id: "SPEC-1" }, { id: "SPEC-C" }] });
    expect(readdirSync(dir).filter((f) => f !== "graph.db"), "the engine left other files next to the database").toEqual([]);
  });
});

describe("engine contract: DDL and error texts egr parses (schema.ts, schema-migration.ts, cli/run.ts, cli/diff-impact.ts)", () => {
  it("[engine-ddl-error-texts] duplicate CREATE says 'already exists', table_info lists columns by name, ALTER ... ADD IF NOT EXISTS adds a column once, and a missing property is a Binder exception naming it", () => {
    seed(db);
    const r = runChild(
      db,
      `
      const { conn } = open(false);
      const msg = async (cypher) => { try { await conn.query(cypher); return null; } catch (e) { return String(e.message); } };
      const duplicate = await msg("CREATE NODE TABLE Spec(id STRING, title STRING, PRIMARY KEY(id))");
      const before = (await rows(conn, "CALL table_info('Spec') RETURN *")).map((x) => x.name);
      const alterOk = await msg("ALTER TABLE Spec ADD IF NOT EXISTS extra STRING DEFAULT NULL");
      const alterAgain = await msg("ALTER TABLE Spec ADD IF NOT EXISTS extra STRING DEFAULT NULL");
      const after = (await rows(conn, "CALL table_info('Spec') RETURN *")).map((x) => x.name);
      const missingProperty = await msg("MATCH (s:Spec) RETURN s.provider AS provider LIMIT 1");
      const missingTable = await msg("CALL table_info('NoSuchTable') RETURN *");
      console.log(show({ duplicate, before, alterOk, alterAgain, after, missingProperty, missingTable }));
      process.exit(0);
      `,
    );
    const o = r.out as Record<string, unknown>;
    expect(o, r.stderr).toBeTruthy();
    // schema.ts isAlreadyExistsError, query.ts isAlreadyProjectedError: /already exists/i
    expect(String(o.duplicate)).toMatch(/already exists/i);
    // schema-migration.ts getExistingColumnNames: rows of `CALL table_info('<t>') RETURN *`, column `name`
    expect(o.before).toEqual(["id", "title"]);
    expect(o.alterOk).toBeNull();
    expect(o.alterAgain).toBeNull();
    expect(o.after).toEqual(["id", "title", "extra"]);
    // cli/run.ts isMissingProvenanceColumnError: /binder exception/i AND /(provider|confidence)/i
    expect(String(o.missingProperty)).toMatch(/binder exception/i);
    expect(String(o.missingProperty)).toMatch(/provider/i);
    // cli/diff-impact.ts: /(Cannot find property|does not have property) (end_line|definition_end_lines)/
    expect(String(o.missingProperty)).toMatch(/(Cannot find property|does not have property) provider/);
    // schema-migration.ts getExistingColumnNames: /does not exist/i means "no such table"
    expect(String(o.missingTable)).toMatch(/does not exist/i);
    // None of these ordinary engine errors is a lock refusal (cli/index.ts would tell the user to wait for another process).
    for (const text of [o.duplicate, o.missingProperty, o.missingTable]) expect(isLockContention(new Error(String(text))), String(text)).toBe(false);
  });
});

describe("engine contract: ALGO extension inside the engine package (structural-memory/algo-extension.ts, query.ts)", () => {
  it("[engine-algo-from-package] the extension file in the engine package loads by path with an empty HOME, page_rank answers, and a repeated projection says 'already exists'", () => {
    const extDir = join(ENGINE_DIR, "extensions", KEY);
    const file = existsSync(extDir) ? readdirSync(extDir).find((f) => ALGO_FILE.test(f)) : undefined;
    expect(file, `no ALGO extension file in ${extDir}: algo-extension.ts looks for <package>/extensions/<platform>-<arch>/libalgo.*`).toBeTruthy();
    const extension = join(extDir, file!).replace(/\\/g, "/");
    const emptyHome = join(dir, "empty-home");
    mkdirSync(emptyHome);

    seed(db);
    const r = runChild(
      db,
      `
      const { conn } = open(false);
      await conn.query("CREATE NODE TABLE Function(id STRING, PRIMARY KEY(id))");
      await conn.query("CREATE REL TABLE CALLS(FROM Function TO Function)");
      await conn.query("CREATE (:Function {id: 'hub'}), (:Function {id: 'a'}), (:Function {id: 'b'})");
      await conn.query("MATCH (x:Function {id: 'a'}), (h:Function {id: 'hub'}) CREATE (x)-[:CALLS]->(h)");
      await conn.query("MATCH (x:Function {id: 'b'}), (h:Function {id: 'hub'}) CREATE (x)-[:CALLS]->(h)");
      const msg = async (cypher) => { try { await conn.query(cypher); return null; } catch (e) { return String(e.message); } };
      // The statement text algoLoadStatement() builds: double-quoted, forward slashes.
      const load = await msg('LOAD EXTENSION "${extension}";');
      const project = await msg("CALL PROJECT_GRAPH('g', ['Function'], ['CALLS'])");
      const projectAgain = await msg("CALL PROJECT_GRAPH('g', ['Function'], ['CALLS'])");
      let ranked = null;
      try {
        ranked = await rows(conn, "CALL page_rank('g', dampingFactor := $d) RETURN node.id AS id, label(node) AS label, rank ORDER BY rank DESC LIMIT 3", { d: 0.85 });
      } catch (e) { ranked = String(e.message); }
      let louvain = null;
      try {
        louvain = await rows(conn, "CALL louvain('g') RETURN node.id AS id, louvain_id AS communityId");
      } catch (e) { louvain = String(e.message); }
      console.log(show({ load, project, projectAgain, ranked, louvain }));
      process.exit(0);
      `,
      { HOME: emptyHome, USERPROFILE: emptyHome },
    );
    const o = r.out as Record<string, unknown>;
    expect(o, r.stderr).toBeTruthy();
    expect(o.load, `LOAD EXTENSION by path failed: ${String(o.load)}`).toBeNull();
    // query.ts: ensureProjectedGraph tolerates /already exists/i
    expect(o.project).toBeNull();
    expect(String(o.projectAgain)).toMatch(/already exists/i);
    // god-nodes: the node with two callers ranks first, with the columns query.ts reads (id, label, rank)
    expect(Array.isArray(o.ranked), `page_rank failed: ${String(o.ranked)}`).toBe(true);
    const ranked = o.ranked as Array<{ id: string; label: string; rank: number }>;
    expect(ranked[0]).toMatchObject({ id: "hub", label: "Function" });
    expect(ranked[0]!.rank).toBeGreaterThan(ranked[1]!.rank);
    // communities: the columns query.ts reads (id, label, louvain_id)
    expect(Array.isArray(o.louvain), `louvain failed: ${String(o.louvain)}`).toBe(true);
    expect((o.louvain as unknown[]).length).toBe(3);
    // Loaded by path, so nothing was written to the home directory (no INSTALL, no cache).
    expect(readdirSync(emptyHome), "the engine wrote into HOME").toEqual([]);
  });
});

describe("feedback record", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "egr-contract-fb-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Run `body` on a new database that has one `Function` table and one record table. */
  function withTables(body: string): unknown {
    const r = runChild(
      join(dir, "g.db"),
      `
      const { conn, db } = open(false);
      await conn.query("CREATE NODE TABLE F(id STRING, c DOUBLE, PRIMARY KEY(id))");
      await conn.query("CREATE NODE TABLE L(key STRING, n INT64, PRIMARY KEY(key))");
      await conn.query("CREATE (:F {id: 'a', c: 1.0})");
      const at = async () => (await rows(conn, "MATCH (n:F {id: 'a'}) RETURN offset(id(n)) AS o"))[0].o;
      ${body}
      `,
    );
    expect(r.out, r.stderr).toBeTruthy();
    return r.out;
  }

  it("[engine-offset-not-reused] a node deleted and created again gets a row position no node had before, also after a reopen", () => {
    const seen = withTables(`
      const seen = [await at()];
      await conn.query("MATCH (n:F) DETACH DELETE n");
      await conn.query("CREATE (:F {id: 'a', c: 1.0})");
      seen.push(await at());
      await conn.query("MATCH (n:F) DETACH DELETE n");
      await conn.query("CHECKPOINT");
      await conn.close();
      await db.close();
      const again = open(false);
      await again.conn.query("CREATE (:F {id: 'a', c: 1.0})");
      seen.push((await rows(again.conn, "MATCH (n:F) RETURN offset(id(n)) AS o"))[0].o);
      console.log(show(seen));
      process.exit(0);
    `) as number[];
    expect(new Set(seen).size, `row positions: ${seen.join(", ")}`).toBe(3);
  });

  it("[engine-set-merge-atomic] a SET followed by a MERGE in one statement is applied whole or not at all", () => {
    const out = withTables(`
      let error = null;
      try {
        await conn.query("MATCH (n:F {id: 'a'}) SET n.c = 0.25 WITH n MERGE (l:L {key: 'a'}) SET l.n = CAST(n.id AS INT64)");
      } catch (e) { error = String(e.message); }
      console.log(show({ error, c: (await rows(conn, "MATCH (n:F) RETURN n.c AS c"))[0].c }));
      process.exit(0);
    `) as { error: string | null; c: number };
    expect(out.error).toMatch(/cast/i);
    expect(out.c).toBe(1);
  });
});
