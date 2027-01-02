/**
 * Structural memory — god nodes (importance ranking), community detection,
 * and seed-anchored related-node ranking over the whole code + knowledge
 * graph.
 *
 * Borrows the *concept* from safishamsi/graphify (DEC-027): high-connectivity
 * "god nodes" and community clustering surface structure an AI agent would
 * not find by reading files linearly. Unlike graphify (Python networkx /
 * graspologic Leiden, backed by a separate JSONL entity-index), this runs
 * both algorithms natively inside ryugraph's built-in `algo` extension
 * (PageRank, Louvain) directly against the existing graph-db — no ported
 * algorithm code, no parallel data structure to keep in sync.
 *
 * Kuzu/ryugraph node tables are strictly typed (no dynamic properties), so a
 * heterogeneous result (a Function next to a Doc) cannot ask a single Cypher
 * expression for "the name" — each table exposes a different display field
 * (`name` | `path` | `title`). {@link DISPLAY_PROPERTY} resolves that per
 * label with a plain per-table MATCH, the same pattern every other query
 * module in this repo already uses.
 *
 * {@link related} is the exception: it reads with plain `MATCH` queries and ranks in process, so it needs no extension
 * and runs on a read-only connection.
 *
 * PageRank and Louvain do not have the same reach: PageRank traverses the
 * whole heterogeneous projected graph fine, but ryugraph's Louvain rejects
 * multi-label projections at runtime ("Louvain only supports operations on
 * one node table" — not documented, found empirically). {@link communities}
 * therefore projects a second, Function-only graph over `CALLS` edges —
 * which also happens to match graphify's original AST-community use case
 * more closely than a forced cross-domain clustering would.
 */

import type { GraphConnection } from "../graph-db/connection.js";
import {
  ALGO_BACKED_COMMAND_LIST,
  ALGO_EXTENSION_VERSION,
  ALGO_MIN_RYUGRAPH_VERSION,
  algoDownloadBlocker,
  algoLoadStatement,
  currentBundledAlgo,
  missingBundledText,
} from "./algo-extension.js";
import { NODE_TABLES, REL_TABLES, REL_TABLE_DDL } from "../graph-db/schema.js";
import { seededPageRank } from "./seeded-pagerank.js";
import { NOISE_FACTOR, noiseKind, shapeNoiseKind, type NoiseKind } from "../code-graph/noise.js";
import { isTestPath } from "../code-graph/test-path.js";

const PROJECTED_GRAPH = "egr_structural";
const FUNCTION_PROJECTED_GRAPH = "egr_structural_functions";

/** The property each node table exposes as its human-readable label. */
const DISPLAY_PROPERTY: Record<string, string> = {
  Function: "name",
  Class: "name",
  Module: "path",
  Spec: "title",
  Decision: "title",
  Doc: "title",
};

export interface GodNode {
  id: string;
  label: string;
  name: string;
  /** PageRank share, already multiplied by {@link NOISE_FACTOR} when `noise` is set. */
  rank: number;
  /** Set when the node was pushed down, with the reason (the rule `explore` uses). Absent for ordinary nodes. */
  noise?: NoiseKind | "test-code";
}

export interface CommunityMember {
  id: string;
  label: string;
  name: string;
  communityId: number;
}

export interface RelatedNode {
  id: string;
  label: string;
  name: string;
  rank: number;
}

function isAlreadyProjectedError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /already exists/i.test(message);
}

function clampLimit(limit: number): number {
  if (!Number.isFinite(limit)) return 10;
  return Math.min(Math.max(Math.trunc(limit), 1), 1000);
}

function clampDepth(depth: number): number {
  if (!Number.isFinite(depth)) return 2;
  return Math.min(Math.max(Math.trunc(depth), 1), 10);
}

// `INSTALL ALGO` registers the extension at the process/binary level (not
// connection-scoped) — repeating it on every connection is redundant and,
// empirically, repeating it across many short-lived connections in one
// process eventually crashes the native addon (observed in this repo's own
// test suite past ~8 connections). `LOAD EXTENSION` still runs every call:
// it is connection-scoped and cheap.
let algoInstalled = false;

/**
 * The commands that need this extension, named so the error below can
 * tell the reader which part of `egr` just became unavailable rather than
 * leaving them to work it out from a stack trace.
 */
const ALGO_BACKED_COMMANDS = ALGO_BACKED_COMMAND_LIST.join(", ");

const ALGO_OFFLINE_HELP = [
  `This is the only part of egr that reaches the network. INSTALL ALGO downloads`,
  `ryugraph's graph-algorithm extension from extension.ryugraph.io on first use;`,
  `every other command (index, callers, callees, top, impact, implementers,`,
  `implemented-by, related, blindspots, signatures) works fully offline.`,
  ``,
  `If this machine cannot reach that host, build the extension from the source`,
  `that ships inside ryugraph and drop it where ryugraph looks for it:`,
  ``,
  `  cd node_modules/ryugraph/ryu-source`,
  `  make extension-release EXTENSION_LIST=algo`,
  `  mkdir -p ~/.ryu/extension/<ryugraph-version>/<platform>/algo`,
  `  cp extension/algo/build/libalgo.ryu_extension ~/.ryu/extension/<ryugraph-version>/<platform>/algo/`,
  ``,
  `<platform> is e.g. linux_amd64, linux_arm64, win_amd64, osx_arm64 — the error above names`,
  `the exact path this install expected. Building needs cmake and a C++ compiler.`,
  ``,
  `On Windows the directory is under %USERPROFILE%, not ~ — in PowerShell:`,
  ``,
  `  New-Item -ItemType Directory -Force "$env:USERPROFILE\.ryu\extension\<ryugraph-version>\win_amd64\algo"`,
  `  Copy-Item libalgo.ryu_extension "$env:USERPROFILE\.ryu\extension\<ryugraph-version>\win_amd64\algo\"`,
  ``,
  `A libalgo.ryu_extension built for the same <ryugraph-version> and platform on any`,
  `machine can be copied in this way; the build steps above have not been verified on Windows.`,
].join("\n");

/**
 * Load the ryugraph ALGO extension for this connection.
 *
 * First choice (XSPEC-416, dev-platform #501): the prebuilt extension that ships inside the
 * ryugraph package (`extensions/<platform>-<arch>/libalgo.ryu_extension`), loaded by path.
 * No INSTALL, no network — the case a corporate intranet needs. If that file is present
 * but will not load, the error says so: falling back to a download
 * would hide a broken file behind the very failure it exists to prevent.
 *
 * Otherwise `INSTALL ALGO` (once per process) + `LOAD EXTENSION ALGO` (every
 * call), which downloads on first use. When that fails, the message says first that the
 * installed ryugraph lacks the file — an npm mirror serving an older ryugraph looks
 * exactly like "no network" otherwise.
 */
async function ensureAlgoExtension(conn: GraphConnection): Promise<void> {
  const bundled = currentBundledAlgo();
  if (bundled.path) {
    try {
      await conn.execute(algoLoadStatement(bundled.path));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(
        `${ALGO_BACKED_COMMANDS} need ryugraph's ALGO extension. ryugraph carries one for this platform but it did not load:\n` +
          `  ${message}\n  file: ${bundled.path}\n\n` +
          `Reinstall engramgraph so npm refetches ryugraph; the extension must match ryugraph extension version ${ALGO_EXTENSION_VERSION}.`,
        { cause: err },
      );
    }
    await forgetLoadedExtensionPath(conn);
    return;
  }

  if (!algoInstalled) {
    try {
      // Before the download, not instead of it: a host that does not answer is told
      // in seconds, not after INSTALL's own 75 s connection timeout.
      const blocked = await algoDownloadBlocker();
      if (blocked) throw new Error(blocked);
      await conn.execute(`INSTALL ALGO;`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const missing = bundled.pkg
        ? `${ALGO_BACKED_COMMANDS} need ryugraph's ALGO extension, and ${missingBundledText(bundled, process.platform, process.arch)}, so they fell back to downloading it, and that failed.\n` +
          `  ${message}\n\n` +
          `Reinstall engramgraph so npm installs ryugraph ${ALGO_MIN_RYUGRAPH_VERSION} or newer; an npm mirror or proxy that does not serve that version is the usual cause.\n\n`
        : `No prebuilt ALGO extension exists for ${process.platform}-${process.arch}, so ${ALGO_BACKED_COMMANDS} need to download it, and that failed:\n` +
          `  ${message}\n\n`;
      throw new Error(`${missing}${ALGO_OFFLINE_HELP}`, { cause: err });
    }
    algoInstalled = true;
  }
  await conn.execute(`LOAD EXTENSION ALGO;`);
  await forgetLoadedExtensionPath(conn);
}

/**
 * Checkpoint right after a LOAD EXTENSION, so the graph does not remember where
 * the extension file was.
 *
 * ryugraph writes the load — with the file's absolute path, even for a load by
 * name from `~/.ryu` — into the WAL, and replays it every time the database
 * opens. egr exits without checkpointing, so that record stays. Once the file
 * moves (a Node version switch, a reinstall, a new global prefix, a cleared
 * `~/.ryu`), every command on that graph fails with "Failed to load library",
 * including ones that never use ALGO. Measured 2026-09-17: reproduced with a
 * bare ryugraph script; a CHECKPOINT after the load removed the record and the
 * graph reopened with the file gone. Closing the connection hides the defect,
 * because close checkpoints too.
 *
 * A read-only connection writes no such record (measured the same day: the file
 * removed, the graph reopened) and cannot checkpoint — trying would replace the
 * read-only refusal a caller should see with an IO error.
 */
async function forgetLoadedExtensionPath(conn: GraphConnection): Promise<void> {
  if (conn.readOnly) return;
  await conn.execute(`CHECKPOINT;`);
}

/** Test hook: forget that INSTALL ALGO ran in this process. */
export function resetAlgoStateForTests(): void {
  algoInstalled = false;
}

/**
 * Project the whole schema (every NODE/REL table) as `egr_structural` so
 * `page_rank`/`louvain` can traverse across code and knowledge nodes in one
 * call. Projected graphs are connection-scoped (dropped when the connection
 * closes), so this is idempotent per-connection, mirroring the
 * already-exists tolerance in {@link initSchema}.
 */
async function ensureProjectedGraph(conn: GraphConnection): Promise<void> {
  await ensureAlgoExtension(conn);

  const nodeList = NODE_TABLES.map((t) => `'${t}'`).join(", ");
  const relList = REL_TABLES.map((t) => `'${t}'`).join(", ");
  try {
    await conn.execute(`CALL PROJECT_GRAPH('${PROJECTED_GRAPH}', [${nodeList}], [${relList}])`);
  } catch (err) {
    if (!isAlreadyProjectedError(err)) throw err;
  }
}

/** Function-only projection (`CALLS` edges) — the graph {@link communities} runs Louvain against. */
async function ensureFunctionProjectedGraph(conn: GraphConnection): Promise<void> {
  await ensureAlgoExtension(conn);
  try {
    await conn.execute(`CALL PROJECT_GRAPH('${FUNCTION_PROJECTED_GRAPH}', ['Function'], ['CALLS'])`);
  } catch (err) {
    if (!isAlreadyProjectedError(err)) throw err;
  }
}

/** Resolve display names for a batch of (id, label) refs, one MATCH per label group. */
async function resolveNames(
  conn: GraphConnection,
  refs: ReadonlyArray<{ id: string; label: string }>,
): Promise<Map<string, string>> {
  const byLabel = new Map<string, string[]>();
  for (const ref of refs) {
    const ids = byLabel.get(ref.label) ?? [];
    ids.push(ref.id);
    byLabel.set(ref.label, ids);
  }

  const names = new Map<string, string>();
  for (const [label, ids] of byLabel) {
    const prop = DISPLAY_PROPERTY[label];
    if (!prop) continue; // unknown label (schema drift) — leave unresolved, caller falls back to id
    const rows = await conn.query(
      `MATCH (n:${label}) WHERE n.id IN $ids RETURN n.id AS id, n.${prop} AS name`,
      { ids },
    );
    for (const row of rows) {
      names.set(String(row.id), String(row.name));
    }
  }
  return names;
}

/**
 * The classes the two rules about shape push down (a minified file, a one-character name), by id, with the reason. The
 * other rules are about functions only.
 */
async function noisyClasses(conn: GraphConnection): Promise<Map<string, NoiseKind>> {
  const rows = await conn.query(`MATCH (c:Class) RETURN c.id AS id, c.name AS name, c.file AS file`);
  const noisy = new Map<string, NoiseKind>();
  for (const r of rows) {
    const kind = shapeNoiseKind(String(r.name), typeof r.file === "string" ? r.file : null);
    if (kind) noisy.set(String(r.id), kind);
  }
  return noisy;
}

/**
 * The functions the shared noise rule pushes down, by id, with the reason. Test code is added here: `explore` leaves it
 * out of its answer, this list keeps it and says so.
 */
async function noisyFunctions(conn: GraphConnection): Promise<Map<string, NoiseKind | "test-code">> {
  // Every function is read and judged here: a list of ids in the query is slow in this engine (see linksAround).
  const rows = await conn.query(`MATCH (f:Function) RETURN f.id AS id, f.name AS name, f.file AS file`);
  const noisy = new Map<string, NoiseKind | "test-code">();
  for (const r of rows) {
    const file = typeof r.file === "string" ? r.file : null;
    const kind = file !== null && isTestPath(file) ? "test-code" : noiseKind(String(r.name), file);
    if (kind) noisy.set(String(r.id), kind);
  }
  return noisy;
}

/**
 * Highest-importance nodes across the whole graph (code + knowledge), ranked
 * by PageRank. This is graphify's "god_nodes" concept, but weighted by
 * importance (PageRank) rather than raw degree.
 *
 * A function with a generic name, in a build/tool file or in test code has its rank cut as in `explore` (`noise.ts`), and so
 * does a function or class of a minified file or with a one-character name. That happens
 * to the whole ranking, before the list is cut to `limit`: cut first and those names would only swap places among
 * themselves.
 */
export async function godNodes(
  conn: GraphConnection,
  limit = 10,
  dampingFactor = 0.85,
): Promise<GodNode[]> {
  await ensureProjectedGraph(conn);
  const lim = clampLimit(limit);

  const rows = await conn.query(
    `CALL page_rank('${PROJECTED_GRAPH}', dampingFactor := $dampingFactor)
     RETURN node.id AS id, label(node) AS label, rank
     ORDER BY rank DESC`,
    { dampingFactor },
  );
  const noisy = await noisyFunctions(conn);
  const noisyClass = await noisyClasses(conn);

  const top = rows
    .map((r) => {
      const id = String(r.id);
      const label = String(r.label);
      const noise = label === "Function" ? noisy.get(id) : label === "Class" ? noisyClass.get(id) : undefined;
      return { id, label, rank: Number(r.rank) * (noise ? NOISE_FACTOR : 1), noise };
    })
    .sort((a, b) => b.rank - a.rank) // stable: equal ranks keep the engine's order
    .slice(0, lim);
  const names = await resolveNames(conn, top);

  return top.map(({ id, label, rank, noise }) => ({ id, label, name: names.get(id) ?? id, rank, ...(noise ? { noise } : {}) }));
}

/**
 * Function-call communities (Louvain modularity optimisation over `CALLS`
 * edges). Functions that cluster tightly together — regardless of file —
 * surface structure graphify calls "communities".
 *
 * Scoped to `Function` only: ryugraph's Louvain rejects heterogeneous
 * projected graphs at runtime (see module docstring), so a single unified
 * code+knowledge clustering is not currently possible.
 */
export async function communities(
  conn: GraphConnection,
  maxPhases = 20,
  maxIterations = 20,
): Promise<CommunityMember[]> {
  await ensureFunctionProjectedGraph(conn);

  const rows = await conn.query(
    `CALL louvain('${FUNCTION_PROJECTED_GRAPH}', maxPhases := $maxPhases, maxIterations := $maxIterations)
     RETURN node.id AS id, label(node) AS label, louvain_id AS communityId
     ORDER BY communityId, id`,
    { maxPhases, maxIterations },
  );

  const refs = rows.map((r) => ({ id: String(r.id), label: String(r.label) }));
  const names = await resolveNames(conn, refs);

  return rows.map((r) => {
    const id = String(r.id);
    const label = String(r.label);
    return { id, label, name: names.get(id) ?? id, communityId: Number(r.communityId) };
  });
}

/**
 * How likely the walk in {@link related} is to follow a link rather than jump back to the seed. The same value `explore`
 * uses.
 */
const RELATED_DAMPING = 0.85;

/** What each relationship table joins, read from the schema's own DDL so the two cannot drift. */
const REL_ENDS = REL_TABLE_DDL.map((ddl) => {
  const [, rel, from, to] = /CREATE REL TABLE (\w+)\(FROM (\w+) TO (\w+)/.exec(ddl)!;
  return { rel: rel!, from: from!, to: to! };
});

/** The longest id list {@link linksAround} hands the engine. */
const MAX_IDS_IN_QUERY = 500;

const neighbourKey = (id: string, label: string): string => `${label}\u0000${id}`;
const idOfKey = (key: string): string => key.slice(key.indexOf("\u0000") + 1);
const labelOfKey = (key: string): string => key.slice(0, key.indexOf("\u0000"));

/**
 * The nodes within `depth` links of the seed (any relationship type, either direction) and, for each of them, every
 * distinct node of the WHOLE graph it is linked to. Keys are label plus id: two tables may hold the same id.
 *
 * One query per relationship table, end and step, with the node table of both ends named. A list of more than
 * {@link MAX_IDS_IN_QUERY} ids is not sent: the engine's `IN` is slow on a long list (measured: 68 s for 100,000 ids on
 * 200,000 links), so the table is read whole, once, and picked from here.
 *
 * Keep the node table names: the engine
 * answered a query that starts from a list of ids without naming the node table
 * (`MATCH (a)-[...]-(b) WHERE a.id IN $ids`) with rows of other nodes, not the same rows each time (measured on
 * ryugraph 25.9.1; `MATCH (n) WHERE n.id IN $ids` over several node tables did the same). {@link related} opens the
 * graph read-only, so a graph made by an earlier egr is not brought up to date first and may lack a table; naming a
 * table that is not there is an error.
 */
async function linksAround(
  conn: GraphConnection,
  seedId: string,
  depth: number,
): Promise<{ seeds: string[]; nodes: Set<string>; linked: Map<string, Set<string>> }> {
  const tables = await conn.query(`CALL show_tables() RETURN name, type`);
  const present = new Set(tables.filter((r) => String(r.type) === "REL").map((r) => String(r.name)));
  const linked = new Map<string, Set<string>>();
  const add = (a: string, b: string): void => {
    let of = linked.get(a);
    if (!of) linked.set(a, (of = new Set()));
    of.add(b); // two nodes joined several ways are one link
  };
  const wholeTables = new Map<string, Array<Record<string, unknown>>>();
  // Which table holds the seed is not asked: a link query for a table that does not hold it returns nothing.
  let frontier = NODE_TABLES.map((label) => neighbourKey(seedId, label));
  const nodes = new Set(frontier);
  let seeds: string[] = [];
  // The last round (level === depth) adds no node: it completes the links of the outer ones.
  for (let level = 0; level <= depth && frontier.length > 0; level += 1) {
    const idsOf = new Map<string, string[]>();
    for (const key of frontier) {
      const ids = idsOf.get(labelOfKey(key));
      if (ids) ids.push(idOfKey(key));
      else idsOf.set(labelOfKey(key), [idOfKey(key)]);
    }
    for (const { rel, from, to } of REL_ENDS) {
      if (!present.has(rel)) continue;
      for (const [end, label] of [["a", from], ["b", to]] as const) {
        const ids = idsOf.get(label);
        if (!ids) continue;
        const links = `MATCH (a:${from})-[:${rel}]->(b:${to})`;
        let rows: Array<Record<string, unknown>>;
        if (ids.length <= MAX_IDS_IN_QUERY) {
          rows = await conn.query(`${links} WHERE ${end}.id IN $ids RETURN a.id AS a, b.id AS b`, { ids });
        } else {
          let whole = wholeTables.get(rel);
          if (!whole) wholeTables.set(rel, (whole = await conn.query(`${links} RETURN a.id AS a, b.id AS b`)));
          const wanted = new Set(ids);
          rows = whole.filter((r) => wanted.has(String(r[end])));
        }
        for (const r of rows) {
          const a = neighbourKey(String(r.a), from);
          const b = neighbourKey(String(r.b), to);
          if (a === b) continue; // a function that calls itself
          add(a, b);
          add(b, a);
        }
      }
    }
    if (level === 0) seeds = frontier.filter((key) => linked.has(key));
    if (level === depth) break;
    const next: string[] = [];
    for (const key of frontier) {
      for (const other of linked.get(key) ?? []) {
        if (nodes.has(other)) continue;
        nodes.add(other);
        next.push(other);
      }
    }
    frontier = next;
  }
  for (const key of nodes) if (!linked.has(key)) nodes.delete(key); // the seed keys of the tables that do not hold it
  return { seeds, nodes, linked };
}

/**
 * Nodes that matter *to a specific seed*, across every relationship type:
 *
 *   1. take the nodes within `depth` links of the seed;
 *   2. walk them at random, jumping back to the seed with probability 1-d (personalised PageRank, the same
 *      {@link seededPageRank} `explore` uses), so what is close to the seed gets more of the walk;
 *   3. divide each node's share by the number of nodes it is linked to in the whole graph.
 *
 * Step 3 is there because a walk's share grows with the number of links a node has, so a helper called from everywhere
 * would beat what the seed is actually connected to. Divided by the links, the share says how strongly the node is tied
 * to the seed for each link it has: a node that one of its own neighbours stands between and the seed always ranks below
 * that neighbour.
 *
 * `rank` compares the nodes of one answer only; it is not a share that sums to 1.
 *
 * It needs a concrete seed id — turning a free-text question into seed ids is what `explore` does, not this.
 */
export async function related(
  conn: GraphConnection,
  seedId: string,
  depth = 2,
  limit = 10,
): Promise<RelatedNode[]> {
  const d = clampDepth(depth);
  const lim = clampLimit(limit);

  const { seeds, nodes, linked } = await linksAround(conn, seedId, d);
  if (seeds.length === 0) return []; // not in the graph, or nothing around it

  // Sorted before ranking: the engine's row order is not fixed, and floating-point sums depend on the order.
  const keys = [...nodes].sort();
  const edges: Array<[string, string, number]> = [];
  for (const a of keys) {
    for (const b of [...linked.get(a)!].sort()) if (a < b && nodes.has(b)) edges.push([a, b, 1]);
  }
  const share = seededPageRank(keys, edges, new Map(seeds.map((s) => [s, 1])), RELATED_DAMPING);

  const ranked = keys
    .filter((key) => idOfKey(key) !== seedId) // the seed itself is not a "related" result
    // Rounded so that nodes that are equal by the shape of the graph compare equal and fall through to the id.
    .map((key) => ({
      id: idOfKey(key),
      label: labelOfKey(key),
      rank: Number(((share.get(key) ?? 0) / linked.get(key)!.size).toPrecision(12)),
    }))
    // "The first N" is the same N every time, which the MCP size limit relies on when it keeps the top of this list
    // whole and shows the next ones as locators.
    .sort((a, b) => b.rank - a.rank || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, lim);

  const names = await resolveNames(conn, ranked);
  return ranked.map((n) => ({ id: n.id, label: n.label, name: names.get(n.id) ?? n.id, rank: n.rank }));
}
