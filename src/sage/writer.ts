/**
 * SAGE writer — apply feedback events to node confidence.
 *
 * Confidence lives in [MIN_CONFIDENCE, 1.0]. A negative signal lowers it, a
 * positive signal raises it, scaled by the event `weight` and a fixed STEP.
 * The lower bound (R4) keeps an important node from being driven to zero by a
 * run of failures.
 *
 * One reporter cannot raise a node without end (EGR-SPEC-004): what each source
 * added minus what it took away, on one node, is at most SOURCE_LIMIT. Lowering
 * is not limited. Every event without a source name is the same source. The name
 * is not verified, so this stops repetition, not impersonation.
 */

import type { FeedbackEvent } from "../adapters/signal-source.js";
import type { GraphConnection } from "../graph-db/connection.js";
import { exclusively } from "../graph-db/exclusive.js";
import { FEEDBACK_LEDGER_DDL } from "../graph-db/schema.js";

/**
 * Node tables that carry a `confidence` property.
 *
 * A runtime array with the type derived from it, not the other way round
 * (XSPEC-373 B10). The label list previously existed as a bare type plus four
 * hand-written copies — two `as ConfidenceLabel` casts in the CLI, one in the
 * HTTP route, and a `z.enum` in the MCP server — so nothing connected them and
 * a fifth label would have to be added in five places. Worse, a cast is
 * compile-time only: `egr top Module` type-checked, reached Cypher, and
 * surfaced `Binder exception: Cannot find property confidence for n` to the
 * user, while the correct message was already written three lines away.
 */
export const CONFIDENCE_LABELS = ["Function", "Spec", "Decision", "Doc"] as const;

export type ConfidenceLabel = (typeof CONFIDENCE_LABELS)[number];

/**
 * Narrow a user-supplied string to a `ConfidenceLabel`, or throw with the
 * valid set. Case-insensitive: `egr top spec` is unambiguous, and rejecting it
 * on capitalisation alone would be pedantry.
 */
export function asConfidenceLabel(value: string, context: string): ConfidenceLabel {
  const match = CONFIDENCE_LABELS.find((l) => l.toLowerCase() === value.toLowerCase());
  if (!match) {
    throw new Error(
      `${context}: "${value}" is not a node label with confidence. Valid: ${CONFIDENCE_LABELS.join(" | ")}.`,
    );
  }
  return match;
}

/** Per-event confidence step (a unit-weight signal moves confidence by this). */
export const STEP = 0.25;
/** Confidence floor (R4): never drive a node below this. */
export const MIN_CONFIDENCE = 0.1;
export const MAX_CONFIDENCE = 1.0;
/** The most one source can add, net, to one node. */
export const SOURCE_LIMIT = 0.25;
/** The key of the source that gave no name. */
const UNNAMED = "";
/** Sums of 0.1 and 0.15 are not exact; less than this is rounding, not an amount. */
const EPSILON = 1e-9;

/**
 * Starting point for a node that has never carried a confidence at all
 * (XSPEC-373 B2).
 *
 * `applyFeedback` used to fall back to MAX_CONFIDENCE, which reads "nothing
 * has ever been judged" as "verified, top marks". That was mostly theoretical
 * while every knowledge node was stamped 1.0 on creation — and then R5 stopped
 * doing that for stub nodes, precisely because a spec asserted only by a
 * `[[ref]]` has nothing behind it. Feeding one such node a single positive
 * signal would have jumped it from unjudged to 1.0, i.e. a phantom outranking
 * documents with real feedback history.
 *
 * Neutral, not zero: an unjudged node is not evidence of being wrong either,
 * and MIN is reserved for something feedback has actively pushed down.
 */
export const NEUTRAL_CONFIDENCE = 0.5;

export interface ConfidenceUpdate {
  nodeId: string;
  label: ConfidenceLabel;
  before: number;
  after: number;
  /** How much of a rise was not applied. Present only when something was held back. */
  blocked?: number;
  /** Why: this source has already added SOURCE_LIMIT to this node. */
  blockedReason?: "source-limit";
}

function clamp(value: number): number {
  return Math.min(MAX_CONFIDENCE, Math.max(MIN_CONFIDENCE, value));
}

function delta(event: FeedbackEvent): number {
  const magnitude = Math.max(0, Math.min(1, event.weight)) * STEP;
  if (event.signal === "negative") return -magnitude;
  if (event.signal === "positive") return magnitude;
  return 0;
}

/** A source that is absent, empty or only spaces is the one unnamed source. */
export function sourceName(source: string | undefined): string {
  return source?.trim() || UNNAMED;
}

/** Connections already known to have the ledger table. */
const haveLedger = new WeakSet<GraphConnection>();

/** For a caller that opened the graph itself and did not run `initSchema` since the ledger was added. */
async function ensureLedger(conn: GraphConnection): Promise<void> {
  if (haveLedger.has(conn)) return;
  try {
    await conn.execute(FEEDBACK_LEDGER_DDL);
  } catch (err) {
    if (!/already exists/i.test(err instanceof Error ? err.message : String(err))) throw err;
  }
  haveLedger.add(conn);
}

/**
 * What each source has added, net, to a node whose confidence is `stored` and whose row is `nodeRef`.
 *
 * The record counts only if it was written for this very state: the same score on the same row. Otherwise the node was
 * created again, or something that keeps no record (an earlier egr) moved the score, and there is no record. What such a
 * node is missing from the top is then charged to the unnamed source, so that a user who never names one can still
 * bring back everything that was taken off.
 *
 * A Map, not an object: a source may be called `__proto__`.
 */
async function sourceTotals(
  conn: GraphConnection,
  key: string,
  stored: number | null,
  nodeRef: number,
): Promise<Map<string, number>> {
  const [record] = await conn.query(
    "MATCH (l:FeedbackLedger {key: $key}) RETURN l.sources AS sources, l.score AS score, l.node_ref AS nodeRef",
    { key },
  );
  const current =
    record !== undefined &&
    Number(record.nodeRef) === nodeRef && // the row it was written for
    Number(record.score) === stored && // the score it wrote
    stored !== null;
  if (current) return new Map(Object.entries(JSON.parse(String(record.sources)) as Record<string, number>));
  const totals = new Map<string, number>();
  if (stored !== null && stored < MAX_CONFIDENCE) totals.set(UNNAMED, stored - MAX_CONFIDENCE); // taken off before there were records
  return totals;
}

/**
 * Apply one feedback event to a node's confidence.
 *
 * The score and the record of who moved it are written by ONE statement, which the engine applies whole or not at all:
 * an interrupted call leaves neither a score without its record nor a record without its score.
 *
 * @returns the before/after confidence, or null if the node does not exist.
 */
export async function applyFeedback(
  conn: GraphConnection,
  event: FeedbackEvent,
  label: ConfidenceLabel = "Function",
): Promise<ConfidenceUpdate | null> {
  // One at a time: two events read side by side would both see the same total and both pass the limit.
  return exclusively(conn, async () => {
    await ensureLedger(conn);
    const rows = await conn.query(
      `MATCH (n:${label} {id: $id}) RETURN n.confidence AS confidence, offset(id(n)) AS nodeRef`,
      { id: event.nodeId },
    );
    if (rows.length === 0) return null;

    const stored = rows[0]?.confidence == null ? null : Number(rows[0].confidence);
    // NEUTRAL, not MAX — see NEUTRAL_CONFIDENCE. A node with no confidence has
    // not been judged well; it has not been judged at all.
    const before = stored ?? NEUTRAL_CONFIDENCE;
    const key = `${label}:${event.nodeId}`;
    const totals = await sourceTotals(conn, key, stored, Number(rows[0]?.nodeRef));
    const source = sourceName(event.source);
    const total = totals.get(source) ?? 0;

    const step = delta(event);
    const unlimited = clamp(before + step);
    let after = unlimited;
    let blocked = 0;
    if (step > 0) {
      const room = SOURCE_LIMIT - total;
      if (unlimited - before > room + EPSILON) {
        after = room > EPSILON ? before + room : before;
        blocked = unlimited - after;
      }
    }
    totals.set(source, total + (after - before));

    await conn.query(
      `MATCH (n:${label} {id: $id}) SET n.confidence = $c
       WITH n MERGE (l:FeedbackLedger {key: $key}) SET l.sources = $sources, l.score = $c, l.node_ref = offset(id(n))`,
      { id: event.nodeId, c: after, key, sources: JSON.stringify(Object.fromEntries(totals)) },
    );

    return {
      nodeId: event.nodeId,
      label,
      before,
      after,
      ...(blocked > EPSILON ? { blocked, blockedReason: "source-limit" as const } : {}),
    };
  });
}
