// SPDX-License-Identifier: MIT
// implements EGR-SPEC-001
/**
 * Which calls between files have an import behind them (EGR-SPEC-001 R2), recorded by `egr index` in the parse manifest
 * for `egr diagram`.
 *
 * Kept per pair of files, not on the CALLS edge:
 *
 *  - an edge of an unchanged file is not written again by `--incremental`, so a new column would stay empty on it until
 *    a rebuild, while this record is made again from the facts of every file on every run;
 *  - the read-only commands do not upgrade an old graph, so a query naming a new column would fail on it;
 *  - `--scip` writes over edges, and its edges get their evidence here all the same.
 */

import type { GraphConnection } from "../graph-db/connection.js";
import { moduleIdOf, type FileFacts } from "./extractor.js";
import { buildImportIndex, importEvidenceOf, type ImportEvidence } from "./import-resolve.js";

export type { ImportEvidence };

/** evidence -> calling file (module id) -> called files. Grouped so that a path is written once per group. */
export type ImportEvidenceRecord = Partial<Record<ImportEvidence, Record<string, string[]>>>;

/**
 * The record for the files of one index run: every pair of them the graph holds a CALLS edge between.
 *
 * @param facts the facts of every file of the root, the reused ones of an incremental run included
 */
export async function recordImportEvidence(conn: GraphConnection, facts: readonly FileFacts[], root: string): Promise<ImportEvidenceRecord> {
  const byId = new Map(facts.map((f) => [moduleIdOf(f), f] as const));
  const calls = await conn.query("MATCH (a:Function)-[:CALLS]->(b:Function) WHERE a.file <> b.file RETURN DISTINCT a.file AS src, b.file AS dst");
  // `#include` / `source`, which the resolution already turned into edges between files
  const included = new Set((await conn.query("MATCH (a:Module)-[:IMPORTS]->(b:Module) RETURN a.id AS src, b.id AS dst")).map((r) => `${String(r.src)}\u0000${String(r.dst)}`));
  const pairs = calls.map((r) => [String(r.src), String(r.dst)] as const).sort((a, b) => compare(a[0], b[0]) || compare(a[1], b[1]));
  const ix = buildImportIndex(facts, root);
  const record: ImportEvidenceRecord = {};
  for (const [src, dst] of pairs) {
    const from = byId.get(src);
    const target = byId.get(dst);
    if (!from || !target) continue;
    const evidence: ImportEvidence = included.has(`${src}\u0000${dst}`) ? "yes" : importEvidenceOf(ix, from, target);
    ((record[evidence] ??= {})[src] ??= []).push(dst);
  }
  return record;
}

/** Code-unit order: the same on every machine, unlike `localeCompare`. */
export function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
