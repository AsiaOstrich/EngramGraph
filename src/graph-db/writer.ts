/**
 * Generic graph writer — idempotently MERGE a {@link GraphFragment} into Kuzu.
 *
 * Handles every NODE / REL label in the schema, so CodeGraph (Function/Class/
 * Module), KnowledgeGraph (Spec/Decision/Doc) and any future fragment producer
 * share one writer. Node/edge labels come from the controlled
 * {@link NodeLabel}/{@link RelLabel} unions and are safe to interpolate;
 * property keys are validated as plain identifiers and all values are bound as
 * parameters.
 *
 * ## Overwrite policy (XSPEC-333 R1)
 *
 * Today there is exactly one extraction provider (tree-sitter), so a plain
 * unconditional `MERGE ... SET` was harmless: every re-write came from the
 * same source. Once a second provider exists (e.g. SCIP) that is not true
 * any more — a coarser/older pass must not blindly clobber a more precise
 * one just because it happened to run more recently. So for any node/edge
 * whose properties carry a `provider` (and optionally `confidence`) field,
 * `mergeNode`/`mergeEdge` only let a write update existing data when either:
 *   - it comes from the **same provider** as what's already stored (a normal
 *     re-index of the same pipeline must still update in place), or
 *   - it comes from a **different provider with strictly higher confidence**
 *     (a better source is allowed to supersede a worse one).
 * Equal-or-lower confidence from a different provider is a no-op. If only
 * `provider` is present (no `confidence` to compare — see Class, which has
 * no confidence column), only same-provider re-writes are allowed. If
 * neither is present (Module/Spec/Decision/Doc, or edges with no provenance
 * properties at all), the legacy unconditional overwrite is preserved —
 * there is no source-quality signal to gate on.
 *
 * **Known consequence, accepted rather than fixed (XSPEC-333 R3 OQ-4):**
 * the decision is all-or-nothing per node/edge, not per property. Once a
 * higher-confidence provider wins (e.g. SCIP upgrades a CALLS edge
 * tree-sitter resolved), every property on that row — including
 * freshness-sensitive ones like `call_count`, which has nothing to do with
 * *which provider is more precise* — is now frozen against the losing
 * provider too, even if that provider keeps re-indexing daily while the
 * winner never runs again. This was already true for Function nodes since
 * R1 (a losing provider can't refresh `name`/`start_line` either); CALLS
 * edges inherit the same tradeoff now that they carry provenance. Splitting
 * "source-quality" properties from "freshness" properties would need a
 * per-property overwrite decision instead of one decision for the whole
 * SET clause — out of scope here; flagged so a future reader doesn't
 * mistake a stale `call_count` on an upgraded edge for a bug.
 *
 * ### Why this is a read-then-decide, not a single conditional query
 *
 * Kuzu's Cypher does support `MERGE ... ON CREATE SET ... ON MATCH SET ...`
 * and `CASE WHEN ... THEN ... ELSE ... END` inside a `SET` assignment, so a
 * first version of this policy tried to express the whole decision in one
 * `ON MATCH SET prop1 = CASE WHEN cond THEN ... END, prop2 = CASE WHEN cond
 * THEN ... END, ...` query (one CASE per changed property, all sharing the
 * same `cond`). That version was **empirically wrong**: Kuzu evaluates the
 * assignments in a `SET` clause sequentially, left to right, and later
 * assignments in the same clause see the *already-updated* values of
 * properties an earlier assignment in that same clause just wrote — not the
 * pre-write snapshot. Concretely, with `confidence` ahead of `provider` in
 * the assignment list (matching this fragment's own property order),
 * writing `{confidence: 0.9, provider: "scip"}` over `{confidence: 0.5,
 * provider: "tree-sitter"}` correctly updated `confidence` (0.9 > 0.5 →
 * true) but then silently *failed* to update `provider`, because by the
 * time that assignment's `CASE WHEN` re-evaluated `n.confidence`, it now
 * read the just-written 0.9 — so `$confidence(0.9) > n.confidence(0.9)` was
 * false and the shared condition flipped to false for that one assignment
 * only. Reordering the SET list does not fix this in general (it just moves
 * the inconsistency to a different property), so the design here instead
 * reads the existing `provider`/`confidence` first, decides in JS, and then
 * issues one **unconditional** `MERGE ... SET` (or, if the decision is "do
 * not overwrite", a bare `MERGE` with no SET at all so the node/edge still
 * exists for edges that reference it). Every assignment is computed off one
 * consistent snapshot. Since XSPEC-547 the reads and the writes are batched
 * (one `UNWIND` statement per chunk of rows, not one query per node/edge) and
 * the whole fragment is one transaction — see "Batched write" below.
 */

import type { GraphConnection } from "./connection.js";
import { exclusively } from "./exclusive.js";
import type { EngineValue, GraphEdge, GraphFragment, GraphNode, KnowledgeOrigin } from "./types.js";
import { KNOWLEDGE_ORIGIN_RANK } from "./types.js";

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

// --- Batched write (XSPEC-547) ---------------------------------------------------------------------------------
//
// The overwrite policy above is unchanged. What changed is how many times the engine is asked. The first version
// of `writeFragment` awaited one read and one MERGE per node and per edge: tens of thousands of round trips for a
// real repository, which is where the time of `egr index` went (gin, 99 indexed files: median of 3 runs 50.9 s on a loaded machine; XSPEC-547's CPU profile put parsing and extraction under 1 s of it).
//
// Now a fragment is written as a few statements per label:
//   1. read the provenance of the nodes (edges) about to be written, one `UNWIND` query per chunk;
//   2. decide in JS, with the same functions as before, which rows may overwrite;
//   3. write every row that may with one `UNWIND $rows AS r MERGE ... SET ...` per chunk.
// The whole fragment runs inside one transaction, so a failure part-way leaves the graph as it was.
//
// ### Why the decision is simulated row by row, not just made once per id
//
// The row-by-row writer saw its own earlier writes: a second row for the same id was judged against what the
// first row had just stored. A batch cannot see that (nothing is written until the chunk runs), so the decision
// loop keeps a shadow copy of the provenance it would have read back and updates it after every row it lets
// through. The rows that survive are then folded into one per id — property by property, later row wins, which is
// exactly what running their SETs in order produces — so no statement ever carries the same id twice.
//
// ### Why rows are grouped by the *types* of their values
//
// `UNWIND $rows` takes its element type from the first row. Measured on ryugraph 25.9.1: a list whose first
// confidence is the integer `1` and whose second is `0.5` stores `0.5` as an INT64 and reads back garbage
// (4602678819172647000, the bit pattern of 0.5) — silently, with no error. So rows only share a statement when
// every property has the same JS type in all of them (integer, fraction, string, null are four different types).

/**
 * How many rows go into one `UNWIND` statement. The cost that mattered was round trips, not row size: 500 rows
 * keep a 1,000-node fragment at a handful of statements while a single statement stays small enough to fail on
 * one clear batch ("batch 2 of 7") instead of on a whole repository.
 */
export const WRITE_BATCH_SIZE = 500;

type PropValue = string | number | null;
type Props = Record<string, PropValue>;

/** What the decision loop remembers about a node/edge it has already (virtually) written. */
interface Shadow {
  provider: unknown;
  confidence: unknown;
  origin: unknown;
}

/**
 * One statement to run, with a label for the error message when it fails. The label names tables and a row count,
 * never an id or a path: `cli/run.ts` classifies a failure by looking for the words "provider" / "confidence" in the
 * message, and `src/code-graph/providers/...` in an id would make any binder error look like a missing column.
 */
interface Step {
  what: string;
  cypher: string;
  params: Record<string, EngineValue>;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * The type a value will have once the driver has bound it. Rows share a statement only when this matches for every
 * key (see the section comment above for what happens when it does not).
 */
function typeTag(v: unknown): string {
  if (v === null || v === undefined) return "z";
  if (typeof v === "number") return Number.isInteger(v) ? "i" : "d";
  return typeof v === "string" ? "s" : typeof v;
}

/** A group key for rows: the property names and the type of each value. */
function signatureOf(props: Props): string {
  return Object.keys(props)
    .sort()
    .map((k) => `${k}:${typeTag(props[k])}`)
    .join(",");
}

/**
 * Bind the properties of one row under a `p_` prefix so they can never collide with the id / endpoint fields,
 * **in the order of `keys`** — the order of the group, not the order this row happened to list them in. The driver
 * reads the fields of the structs in an `UNWIND` list by position, not by name: measured on ryugraph 25.9.1,
 * `[{id, p_name: "A", p_dl: "x"}, {id, p_dl: "y", p_name: "B"}]` stores `y` in `name` and `B` in `dl`, silently.
 */
function boundProps(props: Props, keys: readonly string[]): Record<string, EngineValue> {
  const out: Record<string, EngineValue> = {};
  for (const k of keys) out[`p_${k}`] = props[k] as EngineValue;
  return out;
}

function setClauseFor(var_: string, keys: string[]): string {
  return keys.length > 0 ? ` SET ${keys.map((k) => `${var_}.${k} = r.p_${k}`).join(", ")}` : "";
}

/** Group folded rows by value types, then cut each group into chunks of {@link WRITE_BATCH_SIZE}. */
function groupAndChunk<T extends { props: Props }>(rows: readonly T[]): Array<{ keys: string[]; rows: T[] }> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const sig = signatureOf(row.props);
    const list = groups.get(sig);
    if (list) list.push(row);
    else groups.set(sig, [row]);
  }
  const out: Array<{ keys: string[]; rows: T[] }> = [];
  for (const list of groups.values()) {
    const keys = Object.keys(list[0]!.props);
    for (const part of chunk(list, WRITE_BATCH_SIZE)) out.push({ keys, rows: part });
  }
  return out;
}

/** Plan the statements that write every node of one label. Reads provenance first (that is the only query here). */
async function planNodes(conn: GraphConnection, label: string, nodes: readonly GraphNode[]): Promise<Step[]> {
  const wantsProvider = nodes.some((n) => "provider" in n.properties);
  const wantsConfidence = nodes.some((n) => ("provider" in n.properties || "origin" in n.properties) && "confidence" in n.properties);
  const wantsOrigin = nodes.some((n) => "origin" in n.properties);

  // 1. Read what is stored now — only for ids whose write depends on it.
  const shadow = new Map<string, Shadow>();
  if (wantsProvider || wantsOrigin) {
    const cols = [
      "n.id AS id",
      ...(wantsProvider ? ["n.provider AS provider"] : []),
      ...(wantsConfidence ? ["n.confidence AS confidence"] : []),
      ...(wantsOrigin ? ["n.origin AS origin"] : []),
    ].join(", ");
    const ids = [...new Set(nodes.filter((n) => "provider" in n.properties || "origin" in n.properties).map((n) => n.id))];
    for (const part of chunk(ids, WRITE_BATCH_SIZE)) {
      const rows = await conn.query(`UNWIND $ids AS i MATCH (n:${label} {id: i}) RETURN ${cols}`, { ids: part });
      for (const r of rows) {
        if (!shadow.has(r.id as string)) {
          shadow.set(r.id as string, { provider: r.provider, confidence: r.confidence, origin: r.origin });
        }
      }
    }
  }

  // 2. Decide row by row, against the shadow, exactly as the row-by-row writer decided against the database.
  const folded = new Map<string, Props>();
  for (const node of nodes) {
    const hasProvenance = "provider" in node.properties;
    const existing = shadow.get(node.id) ?? null;

    let write = true;
    // SAGE owns `confidence` on an existing node; an extractor's constant is a starting value, not an update
    // (XSPEC-373 B1 — see the long comment this replaced in the row-by-row version, kept in git history).
    let preserveConfidence = false;
    if ("origin" in node.properties && existing) {
      write = originAllowsOverwrite(existing.origin, node.properties.origin);
      // The same for a document that was indexed before; one that was only referred to gets its starting value here.
      preserveConfidence = existing.origin === node.properties.origin && existing.confidence != null;
    }
    if (hasProvenance) {
      write = shouldOverwrite(
        existing,
        node.properties.provider,
        node.properties.confidence,
      );
      preserveConfidence =
        existing !== null &&
        existing.provider === node.properties.provider &&
        existing.confidence !== undefined &&
        existing.confidence !== null;
    }

    const into = folded.get(node.id) ?? {};
    folded.set(node.id, into);
    const next: Shadow = existing ? { ...existing } : { provider: null, confidence: null, origin: null };
    if (write) {
      for (const key of Object.keys(node.properties)) {
        // `confidence` on an ALREADY-EXISTING node written by the SAME provider is not this write's to set
        // (XSPEC-373 B1): each ordinary `egr index` used to reset the evolution loop's accumulated signal to 1.0.
        // Scoped to the same-provider case: a DIFFERENT provider that cleared `shouldOverwrite` did so by having
        // strictly higher confidence (XSPEC-333 R1), a precision upgrade that must still land.
        if (key === "confidence" && preserveConfidence) continue;
        assertSafeKey(key);
        into[key] = node.properties[key] as PropValue;
        if (key === "provider" || key === "confidence" || key === "origin") next[key] = node.properties[key];
      }
    }
    shadow.set(node.id, next);
  }

  // 3. One statement per (value types, chunk). A row with nothing to set is a bare MERGE: the node must still exist
  //    (an edge may reference it) but an existing one is left alone.
  const rows = [...folded].map(([id, props]) => ({ id, props }));
  const steps: Step[] = [];
  for (const group of groupAndChunk(rows)) {
    steps.push({
      what: `${label} nodes (${group.rows.length} rows)`,
      cypher: `UNWIND $rows AS r MERGE (n:${label} {id: r.id})${setClauseFor("n", group.keys)}`,
      params: { rows: group.rows.map((row) => ({ id: row.id, ...boundProps(row.props, group.keys) })) },
    });
  }
  return steps;
}

/** The same for the edges of one (label, fromLabel, toLabel). */
async function planEdges(conn: GraphConnection, edges: readonly GraphEdge[]): Promise<Step[]> {
  const first = edges[0]!;
  const { label, fromLabel, toLabel } = first;
  const wantsProvider = edges.some((e) => e.properties !== undefined && "provider" in e.properties);
  const wantsConfidence = edges.some(
    (e) => e.properties !== undefined && "provider" in e.properties && "confidence" in e.properties,
  );
  const keyOf = (e: GraphEdge): string => `${e.from}\u0000${e.to}`;

  const shadow = new Map<string, Shadow>();
  if (wantsProvider) {
    const cols = ["r.f AS f", "r.t AS t", "e.provider AS provider", ...(wantsConfidence ? ["e.confidence AS confidence"] : [])].join(", ");
    const pairs = new Map<string, { f: string; t: string }>();
    for (const e of edges) if (e.properties && "provider" in e.properties) pairs.set(keyOf(e), { f: e.from, t: e.to });
    for (const part of chunk([...pairs.values()], WRITE_BATCH_SIZE)) {
      const rows = await conn.query(
        `UNWIND $rows AS r MATCH (a:${fromLabel} {id: r.f})-[e:${label}]->(b:${toLabel} {id: r.t}) RETURN ${cols}`,
        { rows: part },
      );
      for (const r of rows) {
        const k = `${r.f}\u0000${r.t}`;
        if (!shadow.has(k)) shadow.set(k, { provider: r.provider, confidence: r.confidence, origin: undefined });
      }
    }
  }

  const folded = new Map<string, { from: string; to: string; props: Props }>();
  for (const edge of edges) {
    const props = (edge.properties ?? {}) as Props;
    const k = keyOf(edge);
    const existing = shadow.get(k) ?? null;
    let write = true;
    if ("provider" in props) write = shouldOverwrite(existing, props.provider, props.confidence);

    const into = folded.get(k) ?? { from: edge.from, to: edge.to, props: {} };
    folded.set(k, into);
    const next: Shadow = existing ? { ...existing } : { provider: null, confidence: null, origin: undefined };
    if (write) {
      for (const key of Object.keys(props)) {
        assertSafeKey(key);
        into.props[key] = props[key] as PropValue;
        if (key === "provider" || key === "confidence") next[key] = props[key];
      }
    }
    shadow.set(k, next);
  }

  const steps: Step[] = [];
  for (const group of groupAndChunk([...folded.values()])) {
    steps.push({
      what: `${label} edges ${fromLabel}->${toLabel} (${group.rows.length} rows)`,
      cypher:
        mergeEdgesHead(fromLabel, toLabel) + ` MERGE (a)-[e:${label}]->(b)${setClauseFor("e", group.keys)}`,
      params: { rows: group.rows.map((row) => ({ f: row.from, t: row.to, ...boundProps(row.props, group.keys) })) },
    });
  }
  return steps;
}

/**
 * Find both ends of the edges in `$rows`. The shape matters, not only the meaning: with the key in a plain variable (`f`,
 * not `r.f`) and one node matched at a time the engine joins the rows with the node table by hash, one scan a statement.
 * Written as `MATCH (a {id: r.f}), (b {id: r.t})` it pairs every row with every node (a cross product) and filters after:
 * 500 edges took 2.1 s in a table of 50,000 nodes, and 14 ms this way (ryugraph 25.9.1). An edge whose end is not in the
 * graph is skipped either way.
 */
export function mergeEdgesHead(fromLabel: string, toLabel: string): string {
  return `UNWIND $rows AS r WITH r, r.f AS f, r.t AS t MATCH (a:${fromLabel} {id: f}) WITH r, a, t MATCH (b:${toLabel} {id: t})`;
}

/**
 * Write a fragment to the graph. Nodes are written before edges so that edge
 * endpoints always exist. Idempotent: re-writing updates properties in place
 * (subject to the overwrite policy above for provenance-bearing labels).
 *
 * The fragment is one transaction (XSPEC-547 R3): if any statement fails, nothing of it stays in the graph and the
 * error says which batch it was. The transaction ends at the fragment: one `egr index` writes several (code, documents,
 * a SCIP overlay) and the ones already committed stay if a later one fails. Calls on one connection are run one after the other, so a second fragment can
 * never end up inside the first one's transaction.
 */
export async function writeFragment(conn: GraphConnection, fragment: GraphFragment): Promise<void> {
  return exclusively(conn, () => writeInTransaction(conn, fragment));
}

async function writeInTransaction(conn: GraphConnection, fragment: GraphFragment): Promise<void> {
  // Nothing to write is not worth a transaction (and `UNWIND` over an empty list is an engine error).
  if (fragment.nodes.length === 0 && fragment.edges.length === 0) return;

  // Unsafe property names are a caller bug: refuse before the transaction opens.
  for (const n of fragment.nodes) for (const k of Object.keys(n.properties)) assertSafeKey(k);
  for (const e of fragment.edges) for (const k of Object.keys(e.properties ?? {})) assertSafeKey(k);

  const nodesByLabel = new Map<string, GraphNode[]>();
  for (const n of fragment.nodes) {
    const list = nodesByLabel.get(n.label);
    if (list) list.push(n);
    else nodesByLabel.set(n.label, [n]);
  }
  const edgesByKind = new Map<string, GraphEdge[]>();
  for (const e of fragment.edges) {
    const key = `${e.label}|${e.fromLabel}|${e.toLabel}`;
    const list = edgesByKind.get(key);
    if (list) list.push(e);
    else edgesByKind.set(key, [e]);
  }

  let current = "opening the transaction";
  try {
    await conn.execute("BEGIN TRANSACTION");
    current = "planning the batches";
    const steps: Step[] = [];
    for (const [label, nodes] of nodesByLabel) steps.push(...(await planNodes(conn, label, nodes)));
    for (const edges of edgesByKind.values()) steps.push(...(await planEdges(conn, edges)));
    for (const [i, step] of steps.entries()) {
      current = `batch ${i + 1} of ${steps.length}: ${step.what}`;
      await conn.execute(step.cypher, step.params);
    }
    current = "committing";
    await conn.execute("COMMIT");
  } catch (err) {
    // The engine has usually rolled the transaction back itself by now ("No active transaction" below); this is for
    // the failures it did not (an error thrown by our own planning between two statements).
    await conn.execute("ROLLBACK").catch(() => undefined);
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `writeFragment: ${current} failed, nothing of this fragment was written ` +
        `(earlier fragments of the same run may already be committed): ${msg}`,
      { cause: err },
    );
  }
}
