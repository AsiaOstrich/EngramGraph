import { Hono } from "hono";

import type { GraphConnection } from "../../graph-db/connection.js";
import { applyFeedback, sourceName, type ConfidenceLabel } from "../../sage/writer.js";
import type { FeedbackEvent } from "../../adapters/signal-source.js";
import { feedbackForEventType } from "../../sage/evolution-loop.js";

const CONFIDENCE_LABELS: ReadonlySet<string> = new Set(["Function", "Spec", "Decision", "Doc"]);

/**
 * SAGE ingest route.
 *
 * `POST /graph/ingest { type, functionId | nodeId, nodeLabel?, weight?, source? }`
 * applies a feedback event to a node's confidence and returns before/after, and
 * `blocked` / `blockedReason` when the source's limit held back part of a rise.
 */
export function ingestRoute(conn: GraphConnection): Hono {
  const app = new Hono();

  app.post("/graph/ingest", async (c) => {
    let body: {
      type?: unknown;
      nodeId?: unknown;
      functionId?: unknown;
      nodeLabel?: unknown;
      weight?: unknown;
      source?: unknown;
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }

    const type = typeof body.type === "string" ? body.type : "";
    const nodeId =
      typeof body.functionId === "string"
        ? body.functionId
        : typeof body.nodeId === "string"
          ? body.nodeId
          : "";
    if (!type || !nodeId) {
      return c.json({ error: "type and functionId/nodeId are required" }, 400);
    }
    // Refused rather than counted as unnamed: the caller did mean to name one.
    const source = body.source ?? undefined; // null is how some clients leave a field out
    if (source !== undefined && typeof source !== "string") {
      return c.json({ error: "source must be a string" }, 400);
    }

    // functionId is shorthand for a Function-labelled node.
    const label: ConfidenceLabel =
      typeof body.functionId === "string"
        ? "Function"
        : typeof body.nodeLabel === "string" && CONFIDENCE_LABELS.has(body.nodeLabel)
          ? (body.nodeLabel as ConfidenceLabel)
          : "Function";

    const mapped = feedbackForEventType(type);
    const weight = typeof body.weight === "number" ? body.weight : mapped.weight;

    try {
      const event: FeedbackEvent = { nodeId, signal: mapped.signal, weight };
      event.source = sourceName(source); // reporter: REST
      const update = await applyFeedback(conn, event, label);
      if (!update) {
        return c.json({ error: `node not found: ${label} ${nodeId}` }, 404);
      }
      return c.json(update, 200);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, 500);
    }
  });

  return app;
}
