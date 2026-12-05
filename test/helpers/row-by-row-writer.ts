// SPDX-License-Identifier: MIT
// implements XSPEC-547
/**
 * The row-by-row writer `src/graph-db/writer.ts` had before XSPEC-547, kept verbatim as the reference the batched
 * writer is compared against (AC-1). One read and one MERGE per node/edge, no transaction.
 *
 * It exists only so a test can ask "does the batched writer leave the graph exactly as the old one did?". Do not
 * import it from `src/`, and do not "improve" it: its value is that it is the old behaviour.
 */

import type { GraphConnection } from "../../src/graph-db/connection.js";
import type { GraphEdge, GraphFragment, GraphNode, KnowledgeOrigin } from "../../src/graph-db/types.js";
import { KNOWLEDGE_ORIGIN_RANK } from "../../src/graph-db/types.js";
import type { RyuValue } from "ryugraph";

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function assertSafeKey(key: string): void {
  if (!IDENTIFIER.test(key)) {
    throw new Error(`writeFragment: unsafe property key "${key}"`);
  }
}

/** Existing provenance read back for the overwrite decision. */
interface ExistingProvenance {
  provider: unknown;
  confidence: unknown;
  origin?: unknown;
}

/**
 * Whether a write carrying `origin` may overwrite what is already there
 * (XSPEC-373 R5).
 *
 * Knowledge nodes have no `provider`, so they bypass `shouldOverwrite`
 * entirely and last-write-wins — which let a `[[ref]]` stub overwrite a real
 * document's title depending on index order. Origin gives them their own
 * precedence: a declared document outranks a code annotation, which outranks
 * a bare link. Equal rank still writes (a re-index of the same document must
 * update it).
 *
 * A row with no recorded origin (pre-migration data) is treated as the weakest
 * thing there is, so the first write that knows its own provenance wins and
 * heals the row. Ambiguity resolves toward being corrected, not toward being
 * frozen.
 */
function originAllowsOverwrite(existingOrigin: unknown, newOrigin: unknown): boolean {
  const rank = (o: unknown): number =>
    typeof o === "string" && o in KNOWLEDGE_ORIGIN_RANK
      ? KNOWLEDGE_ORIGIN_RANK[o as KnowledgeOrigin]
      : 0;
  return rank(newOrigin) >= rank(existingOrigin);
}

/**
 * Decide whether a new write may overwrite existing provenance-bearing data.
 *
 * @param existing `null` when no prior node/edge exists (always writes —
 *   there's nothing to protect yet).
 * @param newProvider / newConfidence the incoming write's values (`confidence`
 *   is `undefined` when the label has no confidence column, e.g. Class).
 */
function shouldOverwrite(
  existing: ExistingProvenance | null,
  newProvider: unknown,
  newConfidence: unknown,
): boolean {
  if (!existing) return true;
  if (newProvider === existing.provider) return true;
  if (newConfidence === undefined || existing.confidence === undefined || existing.confidence === null) {
    // No confidence to compare on either side — only a same-provider
    // re-write is allowed to overwrite (see Class, which has no confidence
    // column, and freshly-migrated rows with a null confidence).
    return false;
  }
  return Number(newConfidence) > Number(existing.confidence);
}

/**
 * Read back the existing `provider` (+ `confidence`, if the table has that
 * column) of a node, or `null` if it doesn't exist yet. Only called when the
 * incoming write's properties actually carry a `provider` (see callers) —
 * no point reading otherwise.
 *
 * `confidence` is only added to the RETURN clause when the caller says the
 * label has that column (Kuzu is strict — unlike a schemaless property
 * graph, `RETURN n.confidence` throws a binder error on a table that never
 * declared that column, e.g. Class).
 */
async function readExistingNodeProvenance(
  conn: GraphConnection,
  label: string,
  id: string,
  hasConfidence: boolean,
): Promise<ExistingProvenance | null> {
  const cols = hasConfidence ? `n.provider AS provider, n.confidence AS confidence` : `n.provider AS provider`;
  const rows = await conn.query(`MATCH (n:${label} {id: $id}) RETURN ${cols}`, { id });
  return rows.length > 0 ? { provider: rows[0]?.provider, confidence: rows[0]?.confidence } : null;
}

async function readExistingEdgeProvenance(
  conn: GraphConnection,
  edge: GraphEdge,
  hasConfidence: boolean,
): Promise<ExistingProvenance | null> {
  const cols = hasConfidence ? `r.provider AS provider, r.confidence AS confidence` : `r.provider AS provider`;
  const rows = await conn.query(
    `MATCH (a:${edge.fromLabel} {id: $from})-[r:${edge.label}]->(b:${edge.toLabel} {id: $to}) RETURN ${cols}`,
    { from: edge.from, to: edge.to },
  );
  return rows.length > 0 ? { provider: rows[0]?.provider, confidence: rows[0]?.confidence } : null;
}

async function mergeNode(conn: GraphConnection, node: GraphNode): Promise<void> {
  const keys = Object.keys(node.properties);
  const hasProvenance = "provider" in node.properties;

  let write = true;
  // See `preserveConfidence` below — SAGE owns `confidence` on an existing
  // node; an extractor's constant is a starting value, not an update.
  let preserveConfidence = false;
  // Knowledge nodes carry `origin` instead of `provider` and get their own
  // precedence (XSPEC-373 R5) — without it, last-write-wins let a `[[ref]]`
  // stub overwrite a real document's title depending on index order.
  if ("origin" in node.properties) {
    const rows = await conn.query(`MATCH (n:${node.label} {id: $id}) RETURN n.origin AS origin`, {
      id: node.id,
    });
    if (rows.length > 0) write = originAllowsOverwrite(rows[0]?.origin, node.properties.origin);
  }
  if (hasProvenance) {
    const hasConfidence = "confidence" in node.properties;
    const existing = await readExistingNodeProvenance(conn, node.label, node.id, hasConfidence);
    write = shouldOverwrite(existing, node.properties.provider, node.properties.confidence);
    preserveConfidence =
      existing !== null &&
      existing.provider === node.properties.provider &&
      existing.confidence !== undefined &&
      existing.confidence !== null;
  }

  if (!write) {
    // Still ensure the node exists (a bare MERGE with no SET never touches
    // properties on an existing match, and creates an empty-ish node — with
    // no properties set beyond `id` — the rare first time a losing write
    // races a concurrent first-write; in practice mergeNode/mergeEdge run
    // strictly sequentially within one writeFragment call).
    await conn.execute(`MERGE (n:${node.label} {id: $id})`, { id: node.id });
    return;
  }

  const params: Record<string, RyuValue> = { id: node.id };
  const assignments: string[] = [];
  for (const key of keys) {
    // `confidence` on an ALREADY-EXISTING node written by the SAME provider is
    // not this write's to set (XSPEC-373 B1). `extractor.ts` stamps a constant
    // `confidence: 1` on every parsed function, and its own comment calls that
    // "only SAGE's *starting* value" — but a same-provider re-index is exactly
    // the case `shouldOverwrite` waves through, so each ordinary `egr index`
    // reset the evolution loop's accumulated signal to 1.0. Intent said
    // starting value; the code wrote it every time.
    //
    // Scoped deliberately to the same-provider case. A DIFFERENT provider that
    // cleared `shouldOverwrite` did so *by having strictly higher confidence*
    // (XSPEC-333 R1) — that is a precision upgrade and must still land, so it
    // is not preserved here. Every other property (name/file/start_line) is
    // overwritten as before; only confidence changes owner.
    if (key === "confidence" && preserveConfidence) continue;
    assertSafeKey(key);
    params[key] = node.properties[key] as RyuValue;
    assignments.push(`n.${key} = $${key}`);
  }
  const setClause = assignments.length > 0 ? ` SET ${assignments.join(", ")}` : "";
  await conn.query(`MERGE (n:${node.label} {id: $id})${setClause}`, params);
}

async function mergeEdge(conn: GraphConnection, edge: GraphEdge): Promise<void> {
  const props = edge.properties ?? {};
  const keys = Object.keys(props);
  const hasProvenance = "provider" in props;

  let write = true;
  if (hasProvenance) {
    const hasConfidence = "confidence" in props;
    const existing = await readExistingEdgeProvenance(conn, edge, hasConfidence);
    write = shouldOverwrite(existing, props.provider, props.confidence);
  }

  const match = `MATCH (a:${edge.fromLabel} {id: $from}), (b:${edge.toLabel} {id: $to})`;

  if (!write) {
    await conn.execute(`${match} MERGE (a)-[r:${edge.label}]->(b)`, { from: edge.from, to: edge.to });
    return;
  }

  const params: Record<string, RyuValue> = { from: edge.from, to: edge.to };
  const assignments: string[] = [];
  for (const key of keys) {
    assertSafeKey(key);
    // prefix to avoid colliding with $from / $to
    params[`p_${key}`] = props[key] as RyuValue;
    assignments.push(`r.${key} = $p_${key}`);
  }
  const setClause = assignments.length > 0 ? ` SET ${assignments.join(", ")}` : "";
  await conn.query(`${match} MERGE (a)-[r:${edge.label}]->(b)${setClause}`, params);
}

/**
 * Write a fragment to the graph. Nodes are written before edges so that edge
 * endpoints always exist. Idempotent: re-writing updates properties in place
 * (subject to the overwrite policy above for provenance-bearing labels).
 */
export async function writeFragmentRowByRow(
  conn: GraphConnection,
  fragment: GraphFragment,
): Promise<void> {
  for (const node of fragment.nodes) {
    await mergeNode(conn, node);
  }
  for (const edge of fragment.edges) {
    await mergeEdge(conn, edge);
  }
}
