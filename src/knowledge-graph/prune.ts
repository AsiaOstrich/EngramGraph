/**
 * Spec and Decision nodes whose document is gone (dev-platform #507, the documents' half).
 *
 * `egr index <dir> --docs` wrote the documents it read and never looked at the ones it did not: a spec or decision
 * document deleted, renamed to another id or newly `--exclude`d since the last index stayed in the graph as a
 * `declared` node with its title, so `egr implementers`, `impact` and `top` kept answering for a document that no
 * longer exists. The code half of the same defect is `code-graph/prune.ts`.
 *
 * ## Which nodes are this root's
 *
 * A node written from a document carries `origin: "declared"` and `path`, the canonical absolute path of the file
 * it was read from (XSPEC-481 R4). A declared node whose `path` is under the indexed directory and that no
 * document of THIS run owns is one whose document is gone. Nodes with no `path` (written by an egr from before the
 * column existed), stubs (`referenced`) and code annotations (`annotated`) are nobody's document and are never
 * touched; a node declared under another directory is another root's.
 *
 * ## What happens to such a node
 *
 * What `--clean` would leave: the declared title, status, date, confidence and path are gone, and so is every edge
 * a document declared. Then, if something still points at the node it stays as the stub a reference makes:
 *
 *  - a code file's `// implements` (an `IMPLEMENTS` edge, which no document declared) is never removed, and makes it
 *    an `annotated` stub;
 *  - an edge to or from a node declared in another directory is kept (that directory's documents may have declared
 *    it; its next `--docs` index decides), and makes it a `referenced` stub;
 *  - an edge to or from a node of this root is removed here and written again by the documents that remain, if
 *    they still declare it; a node such a document links to is therefore a stub too (`stillReferenced`: the write that
 *    follows brings it back, so it is kept here and counted as kept).
 *
 * A node nothing points at is deleted.
 *
 * ## Only with `--docs`
 *
 * It runs inside the documents pass. An index without `--docs` read no documents and does not judge the nodes
 * they made.
 */

import { isAbsolute } from "node:path";

import type { GraphConnection } from "../graph-db/connection.js";
import { canonicalFilePath, canonicalPathOfGone } from "../code-graph/path-utils.js";
import type { ParsedKnowledgeDoc } from "./parser.js";
import type { KnowledgeNodeKind } from "./types.js";

/** What {@link pruneRemovedDocs} did. */
export interface DocPruneStats {
  /** Spec nodes whose document is gone (deleted or demoted). */
  specs: number;
  /** Decision nodes whose document is gone (deleted or demoted). */
  decisions: number;
  /** Of those, the ones kept as a stub because something outside the removed documents still points at them. */
  demoted: number;
}

/** The relationship tables between the two kinds of node, and the ends they join. */
const DOC_RELS: ReadonlyArray<{ rel: string; from: KnowledgeNodeKind; to: KnowledgeNodeKind }> = [
  { rel: "IMPACTS", from: "Decision", to: "Spec" },
  { rel: "SUPERSEDES", from: "Decision", to: "Decision" },
  { rel: "DECISION_RELATES", from: "Decision", to: "Decision" },
  { rel: "RELATES", from: "Spec", to: "Spec" },
];

/** The columns a document fills in on a node, which a stub does not have. */
const DECLARED_COLUMNS: Record<KnowledgeNodeKind, string[]> = {
  Spec: ["title", "status", "confidence", "path"],
  Decision: ["title", "date", "confidence", "path"],
};

/**
 * `stillReferenced`: the nodes this run's documents link to without declaring them (`kind` and `id`; the stubs of the
 * fragment about to be written). A removed document's node that one of them names is written back as a stub by that
 * write, so it counts as kept (demoted), not as deleted: the count has to say what the graph holds afterwards.
 */
export async function pruneRemovedDocs(
  conn: GraphConnection,
  owners: readonly ParsedKnowledgeDoc[],
  under: string,
  stillReferenced: ReadonlySet<string> = new Set(),
): Promise<DocPruneStats> {
  const stats: DocPruneStats = { specs: 0, decisions: 0, demoted: 0 };
  const root = canonicalFilePath(under);
  const prefix = root.endsWith("/") ? root : `${root}/`;
  // A path as it was recorded, or, where that does not match, its real one: an older egr could record another spelling
  // of the same directory. A path of another system is not absolute here and is left alone.
  const inside = (p: unknown): boolean => typeof p === "string" && (p.startsWith(prefix) || (isAbsolute(p) && canonicalPathOfGone(p).startsWith(prefix)));
  const owned = new Set(owners.map((o) => `${o.kind}\u0000${o.id}`));

  for (const kind of ["Spec", "Decision"] as const) {
    const rows = await conn.query(`MATCH (n:${kind}) WHERE n.origin = 'declared' AND n.path IS NOT NULL RETURN n.id AS id, n.path AS path`);
    const orphans = rows.filter((r) => inside(r.path) && !owned.has(`${kind}\u0000${String(r.id)}`)).map((r) => String(r.id));
    for (const id of orphans) {
      // 1. The edges a document declared. A counterpart declared under ANOTHER directory keeps its edge.
      for (const { rel, from, to } of DOC_RELS) {
        for (const [mine, theirs, outgoing] of [[from, to, true], [to, from, false]] as const) {
          if (mine !== kind) continue;
          const pattern = outgoing ? `(n:${kind} {id: $id})-[r:${rel}]->(o:${theirs})` : `(o:${theirs})-[r:${rel}]->(n:${kind} {id: $id})`;
          const others = await conn.query(`MATCH ${pattern} RETURN o.id AS id, o.origin AS origin, o.path AS path`, { id });
          for (const o of others) {
            const declaredElsewhere = o.origin === "declared" && typeof o.path === "string" && o.path !== "" && !inside(o.path);
            if (declaredElsewhere) continue;
            const del = outgoing ? `(n:${kind} {id: $id})-[r:${rel}]->(o:${theirs} {id: $oid})` : `(o:${theirs} {id: $oid})-[r:${rel}]->(n:${kind} {id: $id})`;
            await conn.execute(`MATCH ${del} DELETE r`, { id, oid: String(o.id) });
          }
        }
      }
      // 2. What still points at the node decides between a stub and nothing.
      let implemented = 0;
      let pointed = 0;
      if (kind === "Spec") implemented = Number((await conn.query(`MATCH (:Module)-[r:IMPLEMENTS]->(:Spec {id: $id}) RETURN count(r) AS c`, { id }))[0]?.c ?? 0);
      pointed += implemented;
      for (const { rel, from, to } of DOC_RELS) {
        if (from === kind) pointed += Number((await conn.query(`MATCH (:${kind} {id: $id})-[r:${rel}]->(:${to}) RETURN count(r) AS c`, { id }))[0]?.c ?? 0);
        if (to === kind) pointed += Number((await conn.query(`MATCH (:${from})-[r:${rel}]->(:${kind} {id: $id}) RETURN count(r) AS c`, { id }))[0]?.c ?? 0);
      }
      const linkedByRemainingDocs = stillReferenced.has(`${kind}\u0000${id}`);
      if (pointed > 0 || linkedByRemainingDocs) {
        const cleared = DECLARED_COLUMNS[kind].map((c) => `n.${c} = NULL`).join(", ");
        await conn.execute(`MATCH (n:${kind} {id: $id}) SET ${cleared}, n.origin = $origin`, { id, origin: implemented > 0 ? "annotated" : "referenced" });
        stats.demoted += 1;
      } else {
        await conn.execute(`MATCH (n:${kind} {id: $id}) DETACH DELETE n`, { id });
      }
      if (kind === "Spec") stats.specs += 1;
      else stats.decisions += 1;
    }
  }
  return stats;
}
