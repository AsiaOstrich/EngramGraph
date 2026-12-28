/**
 * One multi-statement writer at a time on a connection.
 *
 * `GraphConnection.query` queues single statements. A writer that reads, decides and then writes needs more than that:
 * another writer must not run in between, or both decide from the same old values — and a fragment write holds a
 * transaction open across several statements, which anything issued meanwhile on the same connection would join.
 */

import type { GraphConnection } from "./connection.js";

const inFlight = new WeakMap<GraphConnection, Promise<unknown>>();

/** Run `work` after whatever was queued on `conn` before it has settled. */
export function exclusively<T>(conn: GraphConnection, work: () => Promise<T>): Promise<T> {
  const before = inFlight.get(conn) ?? Promise.resolve();
  const run = before.then(work);
  // A failure belongs to its own caller; it must not stop the writers queued behind it.
  inFlight.set(conn, run.catch(() => undefined));
  return run;
}
