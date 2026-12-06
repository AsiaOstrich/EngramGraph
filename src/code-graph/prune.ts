/**
 * Files an index root held at its last index and no longer holds (dev-platform #507).
 *
 * `egr index <dir>` writes the files it walks and, being an upsert, never looked at the files it did NOT walk.
 * A file deleted (or renamed, or newly `--exclude`d) since the last index therefore stayed in the graph with its
 * functions and call edges, and `egr callers` kept answering for code that was gone. `--incremental` removed such
 * a file only while the state it keeps still remembered it; a full index after the deletion wrote a state without
 * the file, so no later run ever did (dev-platform #503 made that visible: before it, the missing state forced a
 * rebuild that hid the leak by accident).
 *
 * ## Where the list of "files this root held" comes from
 *
 * From the parse-health manifest's section of this root (`FileParseHealth.path` / `.id`), which every index run
 * writes and which is read BEFORE this run rewrites it. Not from the incremental state: that is dropped before the
 * graph is touched, and a `--scip` run, a lost state file or an older egr leaves none. Not from the graph: a Module
 * has no root, so "a Module nobody walked" could be another root's file.
 *
 * ## What is removed, and what is not
 *
 * Per gone file: its Module, every Function and Class whose `file` is that id, all their edges, and a `// implements`
 * Spec stub nobody implements any more (the same rule `--incremental` applies, `deleteOrphanSpecStub`). An id that
 * ANOTHER root's section also lists is left alone: an egr from before root-qualified ids wrote one node for the same
 * relative path of two roots, and deleting it would take the other root's file with it (`root-ids.ts`).
 *
 * ## Inside a file that stays (dev-platform #509)
 *
 * {@link pruneStaleInFiles}. #507 removed only whole files and said so: a function deleted from a file that still
 * exists, and a call, an import or an `// implements` it no longer makes, stayed (a full index only ever added and
 * updated what it parsed) until `--clean`. A full index parses EVERY file of the root, so the fragment it just wrote
 * is the whole truth about what tree-sitter finds there; whatever tree-sitter wrote for those files earlier and the
 * fragment does not hold is stale. Removing it leaves the graph a `--clean` rebuild would give, and the incremental
 * state written from the same facts is exact again.
 *
 * ### Whose nodes and edges those are
 *
 * Only tree-sitter's. A `--scip` overlay writes Function and Class nodes (`provider: "scip"`) tree-sitter never had,
 * and CALLS edges (`provider: "scip"`) it resolved or upgraded; none of those are in tree-sitter's fragment, so
 * "not in the fragment" says nothing about them, and they are left alone (they go with `--clean`). A row whose
 * `provider` is NULL is an older egr's, from before the column was stamped, and SCIP never writes NULL: it counts as
 * tree-sitter's. IMPORTS and IMPLEMENTS have no provider column and only tree-sitter writes them.
 */

import type { GraphConnection } from "../graph-db/connection.js";
import type { GraphFragment } from "../graph-db/types.js";
import { deleteOrphanSpecStub } from "./incremental.js";
import { MCP_INDEX_ROOT, type ParseManifest } from "./parse-manifest.js";
import { canonicalFilePath } from "./path-utils.js";

const CHUNK = 200;

/**
 * The Module ids `root` held at its last index that it does not hold now.
 *
 * `held` is every id of this run (`assignIds`' ids). A directory spelled two ways (through a symlink, and by its
 * real path) is one root: both spellings' sections count as "this root's".
 */
export function goneModuleIds(args: { root: string; manifest: ParseManifest | null; held: ReadonlySet<string> }): string[] {
  const { root, manifest, held } = args;
  if (!manifest) return [];
  const here = canonicalFilePath(root);
  const sameDirectory = (other: string): boolean => other === root || canonicalFilePath(other) === here;
  const own = new Set<string>();
  const others = new Set<string>();
  for (const [key, section] of Object.entries(manifest.runs)) {
    if (key === MCP_INDEX_ROOT) continue; // a record of what `index_code` was handed, not a root of the graph
    const into = sameDirectory(key) ? own : others;
    for (const f of section.files ?? []) into.add(f.id ?? f.path);
  }
  return [...own].filter((id) => !held.has(id) && !others.has(id));
}

/** What {@link pruneModules} removed. */
export interface PruneStats {
  /** Modules (files) that were in the graph and are gone from it. */
  files: number;
  /** Function, Class and Module nodes removed, and the Spec stubs nobody implements any more. */
  nodes: number;
}

/** Remove the files `ids` name from the graph. Ids the graph does not hold (any more) cost a query and count for nothing. */
export async function pruneModules(conn: GraphConnection, ids: readonly string[]): Promise<PruneStats> {
  const stats: PruneStats = { files: 0, nodes: 0 };
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const count = async (q: string): Promise<number> => Number((await conn.query(q, { ids: chunk }))[0]?.c ?? 0);
    const modules = await count(`MATCH (m:Module) WHERE m.id IN $ids RETURN count(m) AS c`);
    const functions = await count(`MATCH (n:Function) WHERE n.file IN $ids RETURN count(n) AS c`);
    const classes = await count(`MATCH (n:Class) WHERE n.file IN $ids RETURN count(n) AS c`);
    if (modules + functions + classes === 0) continue;
    // The specs these files declared they implement, read before the edges go.
    const specs = (await conn.query(`MATCH (m:Module)-[:IMPLEMENTS]->(s:Spec) WHERE m.id IN $ids RETURN DISTINCT s.id AS id`, { ids: chunk })).map((r) => String(r.id));
    await conn.execute(`MATCH (n:Function) WHERE n.file IN $ids DETACH DELETE n`, { ids: chunk });
    await conn.execute(`MATCH (n:Class) WHERE n.file IN $ids DETACH DELETE n`, { ids: chunk });
    await conn.execute(`MATCH (m:Module) WHERE m.id IN $ids DETACH DELETE m`, { ids: chunk });
    stats.files += modules;
    stats.nodes += modules + functions + classes;
    for (const id of specs) if (await deleteOrphanSpecStub(conn, id)) stats.nodes += 1;
  }
  return stats;
}

/** What {@link pruneStaleInFiles} removed. */
export interface StaleStats {
  /** Function and Class nodes of a file that stays, removed because the file no longer defines them (and Spec stubs nobody implements any more). */
  nodes: number;
  /** CALLS, IMPORTS and IMPLEMENTS edges tree-sitter wrote and the file no longer makes, including those that went with a removed node. */
  edges: number;
}

/** A node or edge tree-sitter wrote: its provider, or none at all (an older egr's — SCIP always stamps its own). */
const TREE_SITTER_OWNED = (alias: string): string => `(${alias}.provider IS NULL OR ${alias}.provider = 'tree-sitter')`;

const pairKey = (from: string, to: string): string => `${from}\u0000${to}`;

/**
 * Remove, from the files a full index has just written in full, what tree-sitter wrote for them earlier and the
 * fragment no longer holds: a Function or Class the file stopped defining, a CALLS, IMPORTS or IMPLEMENTS edge it
 * stopped making. See "Inside a file that stays" above.
 *
 * The files judged are the ones the fragment has a Module node for, i.e. the files this run really parsed. A file the
 * run could not read as code (a language whose grammar is not installed here, a parse that threw) has no node in the
 * fragment at all, and "the fragment does not hold its functions" would then mean "this machine cannot see them", so
 * whatever the graph holds for such a file stays. `skip` are Module ids that must not be judged either: a node two
 * roots of an older egr's graph share, which neither root can tell its own. `fragment` is what `extractProjectDetailed`
 * returned and `writeFragment` has written. Call it after the write; it never removes anything the fragment holds.
 *
 * An edge whose end is removed with its node is counted but not deleted on its own: the node's DETACH DELETE takes it.
 */
export async function pruneStaleInFiles(conn: GraphConnection, args: { fragment: GraphFragment; skip?: ReadonlySet<string> }): Promise<StaleStats> {
  const { fragment, skip } = args;
  const stats: StaleStats = { nodes: 0, edges: 0 };
  const files = fragment.nodes.filter((n) => n.label === "Module" && !skip?.has(n.id)).map((n) => n.id);
  if (files.length === 0) return stats;

  const inFragment = {
    Function: new Set<string>(),
    Class: new Set<string>(),
    CALLS: new Set<string>(),
    IMPORTS: new Set<string>(),
    IMPLEMENTS: new Set<string>(),
  };
  for (const n of fragment.nodes) if (n.label === "Function" || n.label === "Class") inFragment[n.label].add(n.id);
  for (const e of fragment.edges) if (e.label === "CALLS" || e.label === "IMPORTS" || e.label === "IMPLEMENTS") inFragment[e.label].add(pairKey(e.from, e.to));

  const chunks: string[][] = [];
  for (let i = 0; i < files.length; i += CHUNK) chunks.push(files.slice(i, i + CHUNK));
  const idsOf = async (q: string, ids: string[]): Promise<Array<Record<string, unknown>>> => conn.query(q, { ids });

  // 1. The nodes: tree-sitter's Functions and Classes of these files that the fragment does not hold.
  const staleNodes = { Function: new Set<string>(), Class: new Set<string>() };
  for (const ids of chunks) {
    for (const label of ["Function", "Class"] as const) {
      for (const r of await idsOf(`MATCH (r:${label}) WHERE r.file IN $ids AND ${TREE_SITTER_OWNED("r")} RETURN r.id AS id`, ids)) {
        if (!inFragment[label].has(String(r.id))) staleNodes[label].add(String(r.id));
      }
    }
  }

  // 2. The edges: tree-sitter's, out of these files, that the fragment does not hold.
  const staleEdges: Array<{ label: "CALLS" | "IMPORTS" | "IMPLEMENTS"; from: string; fromLabel: string; to: string; toLabel: string }> = [];
  const edgeQueries = [
    { label: "CALLS", fromLabel: "Function", toLabel: "Function", q: `MATCH (a:Function)-[r:CALLS]->(b:Function) WHERE a.file IN $ids AND ${TREE_SITTER_OWNED("r")} RETURN a.id AS a, b.id AS b` },
    { label: "IMPORTS", fromLabel: "Module", toLabel: "Module", q: `MATCH (a:Module)-[r:IMPORTS]->(b:Module) WHERE a.id IN $ids RETURN a.id AS a, b.id AS b` },
    { label: "IMPLEMENTS", fromLabel: "Module", toLabel: "Spec", q: `MATCH (a:Module)-[r:IMPLEMENTS]->(b:Spec) WHERE a.id IN $ids RETURN a.id AS a, b.id AS b` },
  ] as const;
  for (const ids of chunks) {
    for (const { label, fromLabel, toLabel, q } of edgeQueries) {
      for (const r of await idsOf(q, ids)) {
        const from = String(r.a);
        const to = String(r.b);
        if (!inFragment[label].has(pairKey(from, to))) staleEdges.push({ label, from, fromLabel, to, toLabel });
      }
    }
  }

  // 3. Edges first (those whose end is about to be deleted are left to DETACH DELETE), then the nodes.
  const dying = (label: string, id: string): boolean => (label === "Function" ? staleNodes.Function.has(id) : false);
  const specs = new Set<string>();
  for (const e of staleEdges) {
    stats.edges += 1;
    if (e.label === "IMPLEMENTS") specs.add(e.to);
    if (dying(e.fromLabel, e.from) || dying(e.toLabel, e.to)) continue;
    const guard = e.label === "CALLS" ? ` WHERE ${TREE_SITTER_OWNED("r")}` : "";
    await conn.execute(`MATCH (a:${e.fromLabel} {id: $from})-[r:${e.label}]->(b:${e.toLabel} {id: $to})${guard} DELETE r`, { from: e.from, to: e.to });
  }
  for (const label of ["Function", "Class"] as const) {
    const ids = [...staleNodes[label]];
    for (let i = 0; i < ids.length; i += CHUNK) {
      await conn.execute(`MATCH (n:${label}) WHERE n.id IN $ids AND ${TREE_SITTER_OWNED("n")} DETACH DELETE n`, { ids: ids.slice(i, i + CHUNK) });
    }
    stats.nodes += ids.length;
  }
  for (const id of specs) if (await deleteOrphanSpecStub(conn, id)) stats.nodes += 1;
  return stats;
}
