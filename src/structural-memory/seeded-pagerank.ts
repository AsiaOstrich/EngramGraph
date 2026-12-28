// SPDX-License-Identifier: MIT
/** The ranking `explore` and `related` share. Pure: no graph access, no imports. */

/**
 * Random walk with restart on an undirected weighted graph: the share of time a walker that jumps back to the seeds
 * with probability 1-d spends at each node. Mass sitting on a node with no edges goes back to the seeds, so the
 * result sums to 1.
 */
export function seededPageRank(nodes: readonly string[], edges: ReadonlyArray<[string, string, number]>, restart: ReadonlyMap<string, number>, d = 0.85, iterations = 50): Map<string, number> {
  const adj = new Map<string, Array<[string, number]>>(nodes.map((n) => [n, []]));
  for (const [a, b, w] of edges) {
    if (a === b || !adj.has(a) || !adj.has(b)) continue;
    adj.get(a)!.push([b, w]);
    adj.get(b)!.push([a, w]);
  }
  const weight = new Map<string, number>();
  for (const [n, list] of adj) weight.set(n, list.reduce((s, [, w]) => s + w, 0));
  const total = [...restart.values()].reduce((s, v) => s + v, 0) || 1;
  const r = new Map<string, number>(nodes.map((n) => [n, (restart.get(n) ?? 0) / total]));
  let p = new Map(r);
  for (let i = 0; i < iterations; i += 1) {
    const q = new Map<string, number>(nodes.map((n) => [n, (1 - d) * (r.get(n) ?? 0)]));
    let dangling = 0;
    for (const n of nodes) {
      const pn = p.get(n) ?? 0;
      const w = weight.get(n) ?? 0;
      if (w === 0) {
        dangling += pn;
        continue;
      }
      for (const [m, wm] of adj.get(n)!) q.set(m, (q.get(m) ?? 0) + (d * pn * wm) / w);
    }
    if (dangling > 0) for (const n of nodes) q.set(n, (q.get(n) ?? 0) + d * dangling * (r.get(n) ?? 0));
    p = q;
  }
  return p;
}
