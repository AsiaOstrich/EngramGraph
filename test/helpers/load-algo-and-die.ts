// SPDX-License-Identifier: MIT
/**
 * Run as its own process by test/algo-extension-bundled.test.ts:
 *   node <built> <graph.db> <extension file>
 * Writes a small graph, ranks it (which loads the ALGO extension from the given file) and dies without closing the
 * graph: the files left behind are the ones egr leaves when it is stopped, and no process holds them or the library,
 * which on Windows could otherwise be neither copied nor deleted.
 */
import { GraphConnection } from "../../src/graph-db/connection.js";
import { initSchema } from "../../src/graph-db/schema.js";
import { setBundledAlgoResolver } from "../../src/structural-memory/algo-extension.js";
import { godNodes } from "../../src/structural-memory/query.js";

const [dbPath, extension] = process.argv.slice(2) as [string, string];
setBundledAlgoResolver(() => ({ pkg: "ryugraph", path: extension }));
const conn = GraphConnection.open(dbPath);
await initSchema(conn);
await conn.execute(`CREATE (:Function {id: 'f.core', name: 'core', file: 'a.ts', start_line: 1, confidence: 1.0})`);
await conn.execute(`CREATE (:Function {id: 'f.a', name: 'a', file: 'a.ts', start_line: 1, confidence: 1.0})`);
await conn.execute(`MATCH (a:Function {id: 'f.a'}), (b:Function {id: 'f.core'}) CREATE (a)-[:CALLS {call_count: 1}]->(b)`);
const statements: string[] = [];
const execute = conn.execute.bind(conn);
conn.execute = async (cypher, params) => {
  statements.push(cypher);
  return execute(cypher, params);
};
const ranked = await godNodes(conn, 5);
process.stdout.write(`${JSON.stringify({ top: ranked[0]?.id, statements })}\n`, () => process.kill(process.pid, "SIGKILL"));
