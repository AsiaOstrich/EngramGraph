// SPDX-License-Identifier: MIT
// implements EGR-SPEC-001
/**
 * `egr diagram`: the calls between the directories of an indexed project, as Mermaid text or JSON.
 *
 * A picture is believed more readily than a list, and an arrow does not show what it was made from. So each arrow says
 * whether an import backs it (`code-graph/import-evidence.ts`), what is not drawn is counted under the picture, and
 * nothing that is not known is drawn as known. It reads the graph and the parse manifest; it writes nothing.
 */

import type { GraphConnection } from "../graph-db/connection.js";
import { compare, type ImportEvidence } from "../code-graph/import-evidence.js";
import { allSkippedLanguages, MCP_INDEX_ROOT, readManifest, type ManifestRun, type ParseManifest } from "../code-graph/parse-manifest.js";
import { canonicalFilePath, toPosixPath } from "../code-graph/path-utils.js";
import { defaultRootLabel } from "../code-graph/root-ids.js";
import { isTestPath } from "../code-graph/test-path.js";
import { shellQuote } from "./call-rules.js";

export const DEFAULT_DIAGRAM_DEPTH = 2;
/** More directories than this and nobody reads the picture: the ones with the most calls are drawn. */
export const MAX_DIAGRAM_NODES = 40;
/** Mermaid's own default limit (`maxEdges`). */
const MERMAID_MAX_EDGES = 500;
const BASIS_CAP = 3;

/** {@link ImportEvidence}, and `unknown` where the graph has no record of it. */
export type ArrowEvidence = ImportEvidence | "unknown";

/**
 * What an arrow is said to be when its calls differ: one import is enough for `yes`; `no` is said only when nothing
 * might be an import and nothing is unknown.
 */
const STRENGTH: readonly ArrowEvidence[] = ["yes", "possible", "unknown", "no", "not-applicable"];

/** One caller and callee behind an arrow. The lines are where the two functions are DEFINED: the graph has no call lines. */
export interface Basis {
  callerFunction: string;
  callerFile: string;
  callerDefinitionLine: number | null;
  calleeFunction: string;
  calleeFile: string;
  calleeDefinitionLine: number | null;
  importEvidence: ArrowEvidence;
}

export interface DiagramEdge {
  from: string;
  to: string;
  /** How many pairs of (calling function, called function) the arrow stands for. */
  functionPairs: number;
  importEvidence: ArrowEvidence;
  evidenceCounts: Partial<Record<ArrowEvidence, number>>;
  basisTotal: number;
  basis: Basis[];
}

export interface DiagramResult {
  depth: number;
  path: string | null;
  includeTests: boolean;
  nodes: Array<{ directory: string; functionPairs: number }>;
  edges: DiagramEdge[];
  omitted: {
    testFiles: number;
    testCalls: number;
    callsOutsidePath: number;
    isolatedDirectories: number;
    nodesOverLimit: string[];
    arrowsOverLimit: number;
  };
  /** Of the whole graph, not only of what `--path` shows. */
  incomplete: {
    unlinkedCallSites: { ambiguous: number; outsideFunctions: number; recorded: boolean };
    filesFailed: number;
    filesPartial: number;
    filesSkippedNoGrammar: number;
    recorded: boolean;
  };
  /** Indexed directories with no record of imports, and the command that writes it. */
  needsReindex: Array<{ root: string; command: string }>;
  /** What a reader has to be told besides the picture; printed on stderr. */
  warnings: string[];
}

interface FileInfo {
  /** The path below its index root: what `--path`, the directory and the test-code rule look at. */
  rel: string;
  root?: string;
}

interface Manifested {
  info: Map<string, FileInfo>;
  labels: Map<string, string>;
  evidenceOf(caller: string, callee: string): ArrowEvidence;
}

/** What the manifest says about each file of the graph. */
function fromManifest(manifest: ParseManifest | null): Manifested {
  // one directory spelled two ways is one root; the section written last speaks for it
  const roots = new Map<string, [string, ManifestRun]>();
  for (const [root, run] of Object.entries(manifest?.runs ?? {})) {
    if (root === MCP_INDEX_ROOT) continue;
    const key = canonicalFilePath(root);
    const have = roots.get(key);
    if (!have || have[1].indexedAt < run.indexedAt) roots.set(key, [root, run]);
  }
  const info = new Map<string, FileInfo>();
  const labels = new Map<string, string>();
  const records = new Map<string, Map<string, ImportEvidence>>();
  const used = new Set<string>();
  for (const [root, run] of [...roots.values()].sort((a, b) => compare(a[0], b[0]))) {
    const base = run.rootLabel ?? defaultRootLabel(root);
    let label = base;
    for (let n = 2; used.has(label); n += 1) label = `${base}~${n}`;
    used.add(label);
    labels.set(root, label);
    for (const f of run.files ?? []) info.set(f.id ?? f.path, { rel: toPosixPath(f.path), root });
    if (!run.importEvidence) continue;
    const pairs = new Map<string, ImportEvidence>();
    for (const [evidence, callers] of Object.entries(run.importEvidence)) {
      for (const [caller, callees] of Object.entries(callers)) for (const callee of callees) pairs.set(`${caller}\u0000${callee}`, evidence as ImportEvidence);
    }
    records.set(root, pairs);
  }
  // a file written through MCP `index_code` after its root was indexed has other imports than the record was made from
  const mcp = manifest?.runs[MCP_INDEX_ROOT];
  const rewritten = new Map((mcp?.files ?? []).map((f) => [f.id ?? f.path, mcp!.indexedAt] as const));
  return {
    info,
    labels,
    evidenceOf(caller, callee) {
      const root = info.get(caller)?.root;
      if (root === undefined) return "unknown";
      const later = rewritten.get(caller);
      if (later !== undefined && later > manifest!.runs[root]!.indexedAt) return "unknown";
      return records.get(root)?.get(`${caller}\u0000${callee}`) ?? "unknown";
    },
  };
}

/** `--path` as directory names: `.\src\` and `src` name the same. */
function pathParts(path: string | undefined): string[] {
  return toPosixPath(path ?? "").split("/").filter((p) => p !== "" && p !== ".");
}

interface CallRow {
  fromId: string;
  fromName: string;
  fromFile: string;
  fromLine: number | null;
  toId: string;
  toName: string;
  toFile: string;
  toLine: number | null;
}

const line = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

export async function cmdDiagram(
  conn: GraphConnection,
  opts: { manifestPath: string; depth?: number; path?: string; includeTests?: boolean },
): Promise<DiagramResult> {
  const depth = opts.depth ?? DEFAULT_DIAGRAM_DEPTH;
  const includeTests = opts.includeTests === true;
  const manifest = readManifest(opts.manifestPath);
  const { info, labels, evidenceOf } = fromManifest(manifest);
  const under = pathParts(opts.path);

  const fileOf = (id: string): FileInfo => info.get(id) ?? { rel: toPosixPath(id) };
  const inScope = (rel: string): boolean => under.every((part, i) => rel.split("/")[i] === part) && rel.split("/").length > under.length;
  const directoryOf = (file: FileInfo): string => {
    const parts = file.rel.split("/").slice(0, -1).slice(0, under.length + depth);
    const dir = parts.length > 0 ? parts.join("/") : ".";
    const label = labels.size > 1 && file.root !== undefined ? labels.get(file.root) : undefined;
    return label === undefined ? dir : dir === "." ? label : `${label}/${dir}`;
  };

  const modules = (await conn.query("MATCH (m:Module) RETURN m.id AS id")).map((r) => fileOf(String(r.id)));
  const scoped = modules.filter((f) => inScope(f.rel));
  if (under.length > 0 && scoped.length === 0) {
    throw new Error(`--path: no indexed file is under "${opts.path}" (give a directory relative to the one "egr index" was run on)`);
  }

  const calls: CallRow[] = (
    await conn.query(
      `MATCH (a:Function)-[:CALLS]->(b:Function)
       RETURN a.id AS fromId, a.name AS fromName, a.file AS fromFile, a.start_line AS fromLine,
              b.id AS toId, b.name AS toName, b.file AS toFile, b.start_line AS toLine`,
    )
  )
    .map((r) => ({
      fromId: String(r.fromId),
      fromName: String(r.fromName),
      fromFile: String(r.fromFile),
      fromLine: line(r.fromLine),
      toId: String(r.toId),
      toName: String(r.toName),
      toFile: String(r.toFile),
      toLine: line(r.toLine),
    }))
    .sort((a, b) => compare(a.fromId, b.fromId) || compare(a.toId, b.toId));

  let testCalls = 0;
  let callsOutsidePath = 0;
  const arrows = new Map<string, { from: string; to: string; basis: Basis[] }>();
  const needs = new Set<string>();
  for (const c of calls) {
    const caller = fileOf(c.fromFile);
    const callee = fileOf(c.toFile);
    const ends = Number(inScope(caller.rel)) + Number(inScope(callee.rel));
    if (ends === 0) continue;
    const from = directoryOf(caller);
    const to = directoryOf(callee);
    // a call that stays in its directory is no arrow, so nothing is left out with it
    if (from === to) continue;
    let testCall = false;
    if (!includeTests) testCall = isTestPath(caller.rel) || isTestPath(callee.rel);
    if (testCall) {
      testCalls += 1;
      continue;
    }
    if (ends === 1) {
      callsOutsidePath += 1;
      continue;
    }
    if (caller.root !== undefined && !manifest!.runs[caller.root]!.importEvidence) needs.add(caller.root);
    const key = `${from}\u0000${to}`;
    let arrow = arrows.get(key);
    if (!arrow) arrows.set(key, (arrow = { from, to, basis: [] }));
    arrow.basis.push({
      callerFunction: c.fromName,
      callerFile: caller.rel,
      callerDefinitionLine: c.fromLine,
      calleeFunction: c.toName,
      calleeFile: callee.rel,
      calleeDefinitionLine: c.toLine,
      importEvidence: evidenceOf(c.fromFile, c.toFile),
    });
  }

  const all: DiagramEdge[] = [...arrows.values()]
    .sort((a, b) => compare(a.from, b.from) || compare(a.to, b.to))
    .map(({ from, to, basis }) => {
      const counts: DiagramEdge["evidenceCounts"] = {};
      for (const evidence of STRENGTH) {
        const n = basis.filter((b) => b.importEvidence === evidence).length;
        if (n > 0) counts[evidence] = n;
      }
      // what is shown of an arrow starts with what carries it
      const shown = [...basis].sort((a, b) => STRENGTH.indexOf(a.importEvidence) - STRENGTH.indexOf(b.importEvidence)).slice(0, BASIS_CAP);
      return { from, to, functionPairs: basis.length, importEvidence: STRENGTH.find((e) => counts[e] !== undefined)!, evidenceCounts: counts, basisTotal: basis.length, basis: shown };
    });

  const weight = new Map<string, number>();
  for (const e of all) for (const dir of [e.from, e.to]) weight.set(dir, (weight.get(dir) ?? 0) + e.functionPairs);
  const ranked = [...weight].sort((a, b) => b[1] - a[1] || compare(a[0], b[0]));
  const drawn = new Set(ranked.slice(0, MAX_DIAGRAM_NODES).map(([dir]) => dir));
  const edges = all.filter((e) => drawn.has(e.from) && drawn.has(e.to));
  const nodes = [...drawn].sort(compare).map((directory) => ({ directory, functionPairs: weight.get(directory)! }));
  const directories = new Set(scoped.filter((f) => includeTests || !isTestPath(f.rel)).map(directoryOf));

  const runs = Object.entries(manifest?.runs ?? {}).filter(([root]) => root !== MCP_INDEX_ROOT).map(([, run]) => run);
  let ambiguous = 0;
  let outsideFunctions = 0;
  for (const run of runs) {
    for (const dropped of Object.values(run.droppedCalls ?? {})) {
      // the ones with an edge to their own file's function are drawn
      ambiguous += (dropped.ambiguous ?? 0) - (dropped.linked ?? 0);
      outsideFunctions += dropped.topLevel ?? 0;
    }
  }
  const files = runs.flatMap((run) => run.files ?? []);

  const result: DiagramResult = {
    depth,
    path: under.length > 0 ? under.join("/") : null,
    includeTests,
    nodes,
    edges,
    omitted: {
      testFiles: includeTests ? 0 : scoped.filter((f) => isTestPath(f.rel)).length,
      testCalls,
      callsOutsidePath,
      isolatedDirectories: [...directories].filter((d) => !weight.has(d)).length,
      nodesOverLimit: ranked.slice(MAX_DIAGRAM_NODES).map(([dir]) => dir).sort(compare),
      arrowsOverLimit: all.length - edges.length,
    },
    incomplete: {
      unlinkedCallSites: { ambiguous, outsideFunctions, recorded: runs.length > 0 && runs.every((r) => r.droppedCalls !== undefined) },
      filesFailed: files.filter((f) => f.failed !== undefined).length,
      filesPartial: files.filter((f) => f.failed === undefined && f.errorNodes > 0).length,
      filesSkippedNoGrammar: manifest ? allSkippedLanguages(manifest).reduce((n, l) => n + l.files, 0) : 0,
      recorded: manifest !== null,
    },
    needsReindex: [...needs].sort(compare).map((root) => ({
      root,
      command: ["egr index", shellQuote(root), ...(manifest!.runs[root]!.exclude ?? []).map((g) => `--exclude ${shellQuote(g)}`)].join(" "),
    })),
    warnings: [],
  };

  const unknown = edges.filter((e) => e.importEvidence === "unknown").length;
  for (const n of result.needsReindex) {
    result.warnings.push(`this graph has no record of imports for ${n.root}, so its arrows cannot be told apart (import unknown, not "no import"); index it again, run: ${n.command}`);
  }
  if (unknown > 0 && result.needsReindex.length === 0) {
    result.warnings.push(`${unknown} arrow(s) have no record of imports (import unknown, not "no import"); run "egr index <dir>" again for the directories of this graph`);
  }
  if (modules.length === 0) result.warnings.push('the graph holds no indexed files; run "egr index <dir>" first');
  else if (edges.length === 0) result.warnings.push(noArrows(result));
  if (edges.length > MERMAID_MAX_EDGES) {
    result.warnings.push(`${edges.length} arrows: Mermaid draws at most ${MERMAID_MAX_EDGES} unless "maxEdges" is raised; lower --depth or narrow with --path`);
  }
  return result;
}

const noArrows = (r: DiagramResult): string => `no arrows: no call crosses a directory at depth ${r.depth}${r.omitted.testCalls > 0 ? " outside test code" : ""}`;

/**
 * Text from the indexed project, as it may stand inside a quoted Mermaid label or a comment: what Mermaid would read
 * (quotes, `#` of its entities, markup, `%%{` directives, backtick strings, `$$` math) is written as an entity, and a
 * control character or line break as `\xNN`, so that a name stays on its line.
 */
export function mermaidText(text: string): string {
  const entity: Record<string, string> = { '"': "#quot;", "#": "#35;", "<": "#lt;", ">": "#gt;", "&": "#amp;", "%": "#37;", "`": "#96;", $: "#36;" };
  return text.replace(/["#<>&%`$]|[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => entity[c] ?? `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

const LABEL: Record<Exclude<ArrowEvidence, "yes">, string> = {
  possible: "import possible",
  unknown: "import unknown",
  no: "no import",
  "not-applicable": "import n/a",
};

function arrowLabel(e: DiagramEdge): string {
  if (e.importEvidence !== "yes") return `${e.functionPairs}, ${LABEL[e.importEvidence]}`;
  const imported = e.evidenceCounts.yes!;
  // a solid line must not be read as "every one of these calls is backed"
  return imported === e.functionPairs ? `${e.functionPairs}` : `${e.functionPairs}, ${imported} with import`;
}

export function formatDiagram(r: DiagramResult): string {
  const id = new Map(r.nodes.map((n, i) => [n.directory, `n${i}`] as const));
  const out = [
    `%% egr diagram: calls between directories (depth ${r.depth}${r.path === null ? "" : ` below ${mermaidText(r.path)}`}); a number counts pairs of calling and called function`,
    "%% solid: a calling file imports the called file. dotted: no import is confirmed, the label says why",
    "flowchart LR",
    ...r.nodes.map((n) => `  ${id.get(n.directory)}["${mermaidText(n.directory)}"]`),
    ...r.edges.map((e) => `  ${id.get(e.from)} ${e.importEvidence === "yes" ? "-->" : "-.->"}|"${arrowLabel(e)}"| ${id.get(e.to)}`),
  ];
  if (r.edges.length === 0) out.push(`  empty["${noArrows(r)}"]`);

  const count = (evidence: ArrowEvidence): number => r.edges.filter((e) => e.importEvidence === evidence).length;
  const dotted = (Object.keys(LABEL) as Array<keyof typeof LABEL>).map((k) => `${LABEL[k]} ${count(k)}`).join(", ");
  out.push(`%% nodes: ${r.nodes.length}`, `%% arrows: ${r.edges.length} (solid ${count("yes")}; dotted: ${dotted})`);
  const { unlinkedCallSites: unlinked, filesFailed, filesPartial, filesSkippedNoGrammar, recorded } = r.incomplete;
  out.push(
    unlinked.recorded
      ? `%% call sites of a project function with no arrow, in the whole graph: ${unlinked.ambiguous + unlinked.outsideFunctions} (${unlinked.ambiguous} name shared by several functions, ${unlinked.outsideFunctions} outside any function)`
      : "%% call sites with no arrow: not recorded",
    recorded ? `%% files that did not parse, in the whole graph: ${filesFailed} failed, ${filesPartial} partly` : "%% files that did not parse: not recorded",
  );
  const o = r.omitted;
  if (filesSkippedNoGrammar > 0) out.push(`%% files not read because their grammar is not installed: ${filesSkippedNoGrammar}`);
  if (o.testFiles > 0 || o.testCalls > 0) out.push(`%% test code left out: ${o.testFiles} file(s), ${o.testCalls} call(s) (--include-tests draws them)`);
  if (o.callsOutsidePath > 0) out.push(`%% calls with one end outside --path, not drawn: ${o.callsOutsidePath}`);
  if (o.isolatedDirectories > 0) out.push(`%% directories with no arrow, not drawn: ${o.isolatedDirectories}`);
  if (o.nodesOverLimit.length > 0) {
    out.push(
      `%% ${o.nodesOverLimit.length} directories left out (${MAX_DIAGRAM_NODES} are drawn, those with the most calls); lower --depth or narrow with --path`,
      `%% left out: ${o.nodesOverLimit.map(mermaidText).join(", ")}`,
      `%% arrows left out with them: ${o.arrowsOverLimit}`,
    );
  }
  out.push("%% only calls are drawn: a dependency that is imported and never called is not shown");
  return out.join("\n");
}
