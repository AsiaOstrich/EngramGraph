// SPDX-License-Identifier: MIT
// implements XSPEC-547
/**
 * Test-only preload (`node --import`) that makes the engine refuse ONE write statement of a child process, to see
 * what the writer leaves behind when a batch fails half way (XSPEC-547 R3).
 *
 * It patches the native driver, not the product: the CLI that runs under it is the shipped bundle. Statements are
 * counted by shape — a batched write is `UNWIND $rows AS r MERGE ...` (the reads are `UNWIND $ids ...` /
 * `... MATCH ... RETURN`) — and the Nth one (EGR_FAIL_WRITE_BATCH, 1-based) is sent to a table that does not
 * exist, which the engine refuses with a binder error, the way it refuses a real bad batch.
 *
 *   EGR_FAIL_WRITE_BATCH   which write statement fails (unset = none fails: the control run)
 *   EGR_FAIL_BEGIN         "1": the engine refuses `BEGIN TRANSACTION` (the first statement of every fragment)
 *   EGR_RYUGRAPH_PATH      absolute path of the ryugraph the CLI loads
 */
import { createRequire } from "node:module";

const target = Number(process.env.EGR_FAIL_WRITE_BATCH ?? "0");
const ryu = createRequire(import.meta.url)(process.env.EGR_RYUGRAPH_PATH);
const prepare = ryu.Connection.prototype.prepare;
const query = ryu.Connection.prototype.query;
if (process.env.EGR_FAIL_BEGIN === "1") {
  ryu.Connection.prototype.query = function (cypher, ...rest) {
    if (/^\s*BEGIN TRANSACTION/i.test(cypher)) return Promise.reject(new Error("Runtime exception: injected refusal of BEGIN TRANSACTION"));
    return query.call(this, cypher, ...rest);
  };
}
let writes = 0;

ryu.Connection.prototype.prepare = function (cypher, ...rest) {
  let text = cypher;
  if (target > 0 && /^UNWIND \$rows AS r\b.*\bMERGE\b/s.test(cypher)) {
    writes += 1;
    if (writes === target) text = "UNWIND $rows AS r MERGE (n:NoSuchTableForXspec547 {id: r.id})";
  }
  return prepare.call(this, text, ...rest);
};
