import type { Database, Connection, QueryResult } from "ryugraph";

import { loadRyugraph } from "./native.js";
import { describeOpenError, enginePath } from "./open-error.js";

import type { EngineValue, GraphRow } from "./types.js";

/** Normalise the `QueryResult | QueryResult[]` shape to a plain array (a single multi-statement `query`/`execute` call can return either). */
function asResultArray(result: QueryResult | QueryResult[]): QueryResult[] {
  return Array.isArray(result) ? result : [result];
}

/** How a {@link GraphConnection} is opened. */
export interface OpenConnectionOptions {
  readOnly?: boolean;
  /** Test seam: the platform whose failures to open are described. Defaults to `process.platform`. */
  platform?: string;
  /** Test seam: the step at which the engine opens the database file. Defaults to the engine's `Database.init()`. */
  openDatabase?: (db: Database) => Promise<void>;
}

/**
 * Thin wrapper around a Kuzu {@link Database} + {@link Connection} pair.
 *
 * Owns the lifecycle of both handles and exposes a small `query` helper that
 * always resolves to plain rows (`Record<string, unknown>[]`), so callers never
 * touch the raw QueryResult cursor API.
 *
 * Verified against ryugraph@25.9.1 (kuzu fork).
 */
export class GraphConnection {
  private db!: Database;
  private conn!: Connection;
  private readonly dbFilePath: string;
  private closed = false;
  private opened = false;
  private readonly platform: string;
  private readonly openDatabase: (db: Database) => Promise<void>;
  private readonly readOnlyMode: boolean;
  /** The statement most recently queued; the next one starts when it settles. See {@link query}. */
  private tail: Promise<unknown> = Promise.resolve();

  private constructor(dbPath: string, opts: OpenConnectionOptions) {
    const readOnly = opts.readOnly === true;
    this.dbFilePath = dbPath;
    this.readOnlyMode = readOnly;
    this.platform = opts.platform ?? process.platform;
    this.newHandles(dbPath, readOnly);
    this.openDatabase = opts.openDatabase ?? ((db) => db.init());
  }

  /** The engine handles for this file. The file itself is opened by the first statement (see {@link openFile}). */
  private newHandles(dbPath: string, readOnly: boolean): void {
    // 4th positional arg is ryugraph's readOnly flag.
    // Loaded here, not at import: a system the engine cannot load on still runs `egr --help` (see native.ts).
    const ryu = loadRyugraph();
    this.db = new ryu.Database(enginePath(dbPath, this.platform), undefined, undefined, readOnly);
    this.conn = new ryu.Connection(this.db);
  }

  /**
   * Open (or create) a graph database at `dbPath`.
   *
   * ## Read-only is not an optimisation, it is what makes concurrency safe
   *
   * The engine is single-writer, and every `egr` invocation used to open for
   * writing — even a pure query, because opening runs `initSchema`. Measured
   * on a real graph:
   *
   *   writer + writer   → one wins, the rest are refused, AND THE GRAPH IS
   *                       CORRUPTED (every later query fails with an
   *                       unintelligible binder error)
   *   reader + reader   → all succeed, graph intact
   *   writer + reader   → the reader is refused with "Could not set lock on
   *                       file", graph intact
   *   reader + writer   → the writer is refused the same way, graph intact
   *
   * So the damage is specific to writer-vs-writer. A query opened read-only
   * can be refused, but it cannot destroy anything — which is why every
   * read-only command now says so, rather than taking a write lock it never
   * needed (XSPEC-374).
   */
  static open(dbPath: string, opts: OpenConnectionOptions = {}): GraphConnection {
    return new GraphConnection(dbPath, opts);
  }

  /** Whether this connection was opened read-only. */
  get readOnly(): boolean {
    return this.readOnlyMode;
  }

  /**
   * Run a Cypher statement and return all rows.
   *
   * ## One statement in flight per connection (XSPEC-476)
   *
   * Statements that overlap on one connection are queued and run in the order
   * they were issued. The engine does not survive two statements in flight on a
   * single connection: `Promise.all([q1, q2])` — which `egr refs check` did to
   * look a symbol up as both a Function and a Class — killed about one process
   * in twenty with SIGSEGV or left it waiting forever (measured on Linux: 21 of
   * 480 runs of that pair, 0 of 960 when the same two queries ran one after the
   * other). CI saw it as a CLI child that never answered, twice. The guard
   * lives here, not at the one call site that was found, so that no caller can
   * reintroduce it.
   *
   * @param cypher A Cypher query or DDL statement.
   * @param params Optional parameters for a prepared/parameterised statement.
   */
  query(
    cypher: string,
    params?: Record<string, EngineValue>,
  ): Promise<GraphRow[]> {
    const run = this.tail.then(() => this.runStatement(cypher, params));
    // A failure belongs to its own caller; it must not stop the statements queued behind it.
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async runStatement(
    cypher: string,
    params?: Record<string, EngineValue>,
  ): Promise<GraphRow[]> {
    if (this.closed) {
      throw new Error("GraphConnection is closed");
    }
    if (!this.opened) await this.openFile();

    const result =
      params && Object.keys(params).length > 0
        ? await this.conn.execute(await this.conn.prepare(cypher), params)
        : await this.conn.query(cypher);

    // Every `QueryResult` (there can be more than one for a multi-statement
    // call) holds native-side cursor resources that are NOT freed by GC in
    // any bounded way — `ryugraph`'s own `QueryResult.close()` exists
    // specifically to release them promptly. Leaving this uncalled (as an
    // earlier version of this method did) leaks a native handle on every
    // single query; harmless in small numbers, but this project's native
    // binding has an empirically-observed finite budget of such
    // handles/cycles per process before an unrelated crash at worker
    // teardown (see `test/structural-memory.test.ts`'s and
    // `test/schema-migration.test.ts`'s module docs) — calling `close()`
    // here, unconditionally and for every result (not just the one whose
    // rows we return), is real, verified insurance against exhausting that
    // budget faster than necessary in any code path that issues many
    // queries against one long-lived connection.
    const results = asResultArray(result);
    try {
      return await results[results.length - 1]!.getAll();
    } finally {
      for (const r of results) {
        r.close();
      }
    }
  }

  /**
   * The engine does not open the file in `new Database`: it does when first asked to. That step is taken here, on its
   * own, so that a failure to open is told apart from a failure of the statement that follows and can be described
   * (see `open-error.ts`). Every user of a graph comes through this, whether it writes or only reads.
   */
  private async openFile(): Promise<void> {
    try {
      await this.openDatabase(this.db);
    } catch (err) {
      throw describeOpenError(err, this.dbFilePath, this.platform);
    }
    this.opened = true;
  }

  /** Run a statement when the result set is irrelevant (DDL, writes). */
  async execute(
    cypher: string,
    params?: Record<string, EngineValue>,
  ): Promise<void> {
    await this.query(cypher, params);
  }

  /** Expose the raw Connection for advanced callers (prepare/execute). */
  get raw(): Connection {
    return this.conn;
  }

  /**
   * The on-disk path this connection was opened against (as passed to
   * {@link GraphConnection.open}). Used by tooling that needs filesystem
   * access alongside the connection, e.g. `schema-migration.ts`'s
   * pre-migration backup, which copies this file before altering table
   * schema.
   */
  get path(): string {
    return this.dbFilePath;
  }

  /**
   * Run `fn` while the engine does not hold the database file, then open it again; this object stays usable and
   * statements issued meanwhile wait. For copying the file: on Windows the engine locks a byte range of it, so no
   * other handle, not even one of this process, can read it while it is open. A {@link raw} connection taken before
   * the call is closed by it.
   */
  withFileReleased<T>(fn: () => T): Promise<T> {
    const run = this.tail.then(async () => {
      if (this.closed) {
        throw new Error("GraphConnection is closed");
      }
      await this.conn.close();
      await this.db.close();
      this.opened = false;
      try {
        return fn();
      } finally {
        this.newHandles(this.dbFilePath, this.readOnlyMode);
      }
    });
    this.tail = run.catch(() => undefined);
    return run;
  }

  /** Close the connection and database. Idempotent. */
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    // Let the statement already running finish (the ones queued behind it now fail as "closed").
    await this.tail;
    await this.conn.close();
    await this.db.close();
  }
}
