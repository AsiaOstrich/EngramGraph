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
 * ## Known limit
 *
 * Only whole files. A function deleted from a file that still exists, and an edge that no longer holds, stay until
 * `--incremental` (which diffs them) or `--clean`; a full index only ever adds and updates what it parses.
 */

import type { GraphConnection } from "../graph-db/connection.js";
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
