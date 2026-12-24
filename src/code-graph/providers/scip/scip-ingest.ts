/**
 * SCIP → {@link GraphFragment} ingest converter (XSPEC-333 R3 PoC; R3 Java
 * PoC extension proved this converter's design — not just its C# instance
 * — generalizes to a second SCIP-backed language).
 *
 * Turns a parsed SCIP `Index` (see `scip-reader.ts`) plus the same source
 * files tree-sitter already indexes (any {@link SupportedLanguage} both
 * tree-sitter and a SCIP indexer cover — originally only C#/`scip-dotnet`,
 * now also Java/`scip-java`) into a `provider: "scip"` fragment, written
 * through the existing, unmodified `writeFragment` (`graph-db/writer.ts`) so
 * R1's provenance-aware merge policy decides what actually lands in Kuzu.
 * See `test/scip-java-ingest.test.ts`'s module doc for what the Java
 * extension did and did not have to change here to make that generalization
 * claim true (short version: only the language-detection/parser-cache glue
 * this file used to hardcode to C# — see `buildFileScope` — nothing in the
 * row-containment/merge logic itself is C#-specific).
 *
 * ## Why this reads tree-sitter's own AST instead of trusting SCIP ranges alone
 *
 * The original plan for this PoC was to resolve a call's *enclosing
 * function* purely from SCIP data, via `Occurrence.enclosing_range` (a field
 * the SCIP protobuf schema defines for exactly this purpose). **Verified
 * empirically against this PoC's own fixture `.scip` file: `scip-dotnet`
 * (v0.2.14) does not populate `enclosing_range` — every occurrence, definition
 * or reference, comes back with an empty array.** Its `range` field is a
 * single-line, name-token-level span (e.g. `[20, 23, 27]` for the 4 characters
 * `Main` in `static void Main(...)`), never the enclosing method body. Range
 * *containment* — the technique tree-sitter's own `findEnclosingFunction`
 * uses — is therefore unusable against SCIP data alone: a call's token-level
 * range is never "inside" a definition's token-level range (they don't
 * nest), so a naive containment check would silently resolve zero calls.
 *
 * The fix: since this PoC's ingest always has the *same source file* tree-sitter
 * already parses, `resolveEnclosingFunction`/`resolveDefinitionTarget` below
 * reuse tree-sitter's real parse (`runTagQuery` + `qualifyFunctions`, the same
 * functions `extractor.ts` itself calls) to get full-body node spans, and do
 * row-containment against *those*. This means:
 *
 *   - the CALLER side of every CALLS edge (which function is this reference
 *     occurrence physically inside?) is resolved via tree-sitter's own AST,
 *     not SCIP, for every call — SCIP contributes nothing here, because it
 *     structurally can't (this indexer never emits the range that would let
 *     it);
 *   - the CALLEE side (what does this bare name *really* resolve to?) is
 *     SCIP's actual contribution: a reference occurrence's `symbol` string is
 *     an opaque, guaranteed-correct join key back to that symbol's
 *     `Definition`-role occurrence (found anywhere in the index, in any
 *     file), which is then *itself* resolved to a tree-sitter Function/Class
 *     id via the same row-containment trick, this time in the *defining*
 *     file.
 *
 * A consequence worth being explicit about: **this ingest module cannot
 * function without a parallel tree-sitter parse of the same source** — it is
 * not a standalone SCIP-only pipeline. `scip-symbol.ts`'s pure string-based
 * `canonicalIdForSymbol` is the standalone alternative (see that file's
 * module doc for why it is not what this file actually uses for the merge):
 * it was deliberately kept as an independent, separately-tested code path
 * specifically so `test/scip-symbol.test.ts` could cross-check that its
 * output agrees with the ids this file derives via row-containment, on this
 * PoC's fixture project. They agree there; a real production adoption
 * spanning many files/languages would need far more of that cross-checking
 * before trusting either mechanism alone (see Open Questions in the R3 PoC
 * report for what this PoC did NOT verify: nested classes, partial classes,
 * local functions, constructors).
 *
 * ## Confidence / provider stamping
 *
 * Every `Function`/`Class` node and `CALLS` edge this module emits carries
 * `provider: "scip"`. `Function`/`CALLS` additionally carry
 * `confidence: SCIP_CONFIDENCE` (0.9, `Class` has no `confidence` column at
 * all — see `schema.ts`) — chosen to be *lower* than 1.0 to stay inside the
 * `Function.confidence`'s documented `[0, 1]` range (see `graph-db/types.ts`),
 * even though this means it can in practice never strictly exceed
 * tree-sitter's own hardcoded `confidence: 1` on a `Function` node it already
 * created (`extractor.ts` stamps `confidence: 1` unconditionally on every
 * node it writes). This is a real, empirically-confirmed consequence of R1's
 * policy as written (see `test/scip-merge.test.ts`'s "confidence ceiling"
 * test), left deliberately unaddressed here: `Function.confidence` is a SAGE
 * confidence score with its own independent mutation path
 * (`sage/writer.ts`'s `applyFeedback`), not solely an extraction-quality
 * signal, so recalibrating tree-sitter's initial `1` is a SAGE-calibration
 * decision out of scope for this module. This ceiling is Function-node-
 * specific (`Class` has no confidence column to have a ceiling on): the
 * *CALLS-edge* case is different and, as of XSPEC-333 R3 OQ-4, no longer
 * ceiling-limited — tree-sitter's own CALLS edges now carry an honest,
 * non-null, per-resolution-tier `confidence` (`extractor.ts`'s
 * `CALLS_CONFIDENCE`: 0.8 same-file / 0.5 cross-file-unique, both well below
 * this module's 0.9), so `ingestScipIndex`'s CALLS writes DO upgrade a CALLS
 * edge tree-sitter already resolved, not only fill gaps it left empty — see
 * `test/scip-merge.test.ts`'s updated "cross-provider upgrade" test.
 */

import type Parser from "tree-sitter";

import type { GraphEdge, GraphFragment, GraphNode } from "../../../graph-db/types.js";
import type { SupportedLanguage } from "../../types.js";
import { detectLanguage, isLanguageAvailable, languageFor, OWN_RECEIVERS } from "../../extractor.js";
import { parseSource } from "../../parse-source.js";
import { tagsQuerySourceFor } from "../../queries/index.js";
import {
  findEnclosingFunction,
  qualifyFunctions,
  runTagQuery,
  type CallSiteCapture,
  type QualifiedClass,
  type QualifiedFunction,
} from "../../tag-query-engine.js";
import { classifySymbol, parseDescriptors, parseSymbol } from "./scip-symbol.js";
import { isDefinitionOccurrence, isLocalSymbol, occurrenceRange, type ScipIndex } from "./scip-reader.js";

export const SCIP_PROVIDER = "scip";
export const SCIP_CONFIDENCE = 0.9;

/**
 * One source file this ingest run has access to, keyed the same way SCIP's
 * `Document.relativePath` is.
 *
 * `language` is optional, falling back to {@link detectLanguage}'s
 * extension-based inference — the same convention `ProjectFile.language`
 * (`extractor.ts`) already uses — rather than a second, SCIP-only inference
 * rule (XSPEC-333 R3 Java PoC: this field, and the `parserFor`/`languageFor`
 * reuse below, replace this module's original C#-only hardcoded parser
 * cache, which had no way to ingest a second language at all).
 */
export interface ScipSourceFile {
  /** Must equal the corresponding `Document.relativePath` in the SCIP index. */
  relativePath: string;
  source: string;
  language?: SupportedLanguage;
}

interface FileScope {
  functions: QualifiedFunction[];
  classes: QualifiedClass[];
  /** tree-sitter's call sites of the file, the same ones `extractor.ts` resolves by name. */
  callSites: CallSiteCapture[];
}

function buildFileScope(file: ScipSourceFile): FileScope {
  const language = file.language ?? detectLanguage(file.relativePath);
  // XSPEC-414 R1: `detectLanguage` no longer defaults an unrecognized
  // extension to javascript. In practice every `ScipSourceFile` reaching this
  // function came from `cli/run.ts`'s `ingestScipOverlay`, whose file list is
  // itself filtered through `walkFiles(dir, CODE_EXTS)` — so this branch is
  // not expected to be hit — but failing loudly here is still strictly better
  // than `parserFor(undefined)` throwing an unrelated-looking error.
  if (!language) {
    throw new Error(
      `buildFileScope: cannot detect a supported language for "${file.relativePath}" — unrecognized ` +
        `file extension. Pass file.language explicitly to force one.`,
    );
  }
  const tree = parseSource(language, file.source);
  const { definitions, callSites } = runTagQuery(languageFor(language), language, tagsQuerySourceFor(language), tree.rootNode);
  return { ...qualifyFunctions(file.relativePath, definitions), callSites };
}

/** Smallest tree-sitter definition whose full node span contains 0-indexed `row`, or `null`. */
function smallestContaining<T extends { node: Parser.SyntaxNode }>(defs: T[], row: number): T | null {
  let best: T | null = null;
  let bestSize = Infinity;
  for (const def of defs) {
    const startRow = def.node.startPosition.row;
    const endRow = def.node.endPosition.row;
    if (startRow <= row && row <= endRow) {
      const size = endRow - startRow;
      if (size < bestSize) {
        best = def;
        bestSize = size;
      }
    }
  }
  return best;
}

export interface ScipIngestStats {
  filesParsed: number;
  /** Definition-role occurrences classified as function/class AND resolved to a tree-sitter node. */
  definitionsResolved: number;
  /** Same, but classified function/class with NO containing tree-sitter node found (unexpected; see Open Questions). */
  definitionsUnresolved: number;
  /** CALLS edges written (post call_count aggregation). */
  callsEmitted: number;
  /** Reference occurrences to a resolved function symbol, but no enclosing tree-sitter function found for the call site itself (e.g. a field initializer). */
  callsSkippedNoEnclosingCaller: number;
  /** Reference occurrences whose target symbol's own definition was never resolved (typically: external/library methods, out of this project's source set). */
  callsSkippedUnresolvedTarget: number;
}

/**
 * A caller and a callee name whose every tree-sitter call site the SCIP index resolved itself: tree-sitter's
 * name-matched CALLS edges from `from` to functions named `name` are to be replaced by what SCIP says (the SCIP edges
 * in the same fragment, or none when SCIP resolved the sites outside the project). See {@link decidedCallSites}.
 */
export interface ScipDecidedCall {
  from: string;
  name: string;
}

export interface ScipIngestResult {
  fragment: GraphFragment;
  stats: ScipIngestStats;
  /** Callers whose calls to a name SCIP resolved at every call site; the overlay drops tree-sitter's guesses for them. */
  decided: ScipDecidedCall[];
}

/** Resolved identity of a SCIP symbol whose OWN definition maps onto a tree-sitter node. */
interface ResolvedDefinition {
  graphKind: "function" | "class";
  id: string;
  name: string;
  file: string;
  startLine?: number;
}

/**
 * Convert a parsed SCIP {@link ScipIndex} + the C# source files it was built
 * from into a `provider: "scip"` {@link GraphFragment}, ready for
 * `writeFragment`. See module doc for the row-containment design.
 */
export function ingestScipIndex(index: ScipIndex, files: ScipSourceFile[]): ScipIngestResult {
  const fileByPath = new Map(files.map((f) => [f.relativePath, f]));
  const scopeByPath = new Map<string, FileScope>();
  for (const f of files) {
    // A file whose grammar is not installed here has no tree-sitter scope (and no nodes in the graph for the overlay
    // to attach to): its definitions count as unresolved below. Parsing it would throw and fail the whole overlay.
    const language = f.language ?? detectLanguage(f.relativePath);
    if (language && !isLanguageAvailable(language)) continue;
    scopeByPath.set(f.relativePath, buildFileScope(f));
  }

  // Pass 1: first Definition-role occurrence per symbol, restricted to
  // symbols whose descriptor classifies as function/class (skips locals,
  // parameters, fields/properties, namespaces — see scip-symbol.ts).
  const definitionSite = new Map<string, { file: string; row: number; graphKind: "function" | "class" }>();
  for (const doc of index.documents) {
    if (!fileByPath.has(doc.relativePath)) continue;
    for (const occ of doc.occurrences) {
      if (!isDefinitionOccurrence(occ) || isLocalSymbol(occ.symbol)) continue;
      if (definitionSite.has(occ.symbol)) continue;
      const parsed = parseSymbol(occ.symbol);
      if (!parsed) continue;
      const graphKind = classifySymbol(parsed);
      if (graphKind === "other") continue;
      definitionSite.set(occ.symbol, { file: doc.relativePath, row: occurrenceRange(occ)[0]!, graphKind });
    }
  }

  // Pass 2: resolve each definition site to a real tree-sitter node via
  // row-containment in its own file.
  const resolved = new Map<string, ResolvedDefinition>();
  let definitionsResolved = 0;
  let definitionsUnresolved = 0;
  for (const [symbol, site] of definitionSite) {
    const scope = scopeByPath.get(site.file);
    if (!scope) {
      definitionsUnresolved++;
      continue;
    }
    if (site.graphKind === "function") {
      const fn = smallestContaining(scope.functions, site.row);
      if (!fn) {
        definitionsUnresolved++;
        continue;
      }
      resolved.set(symbol, { graphKind: "function", id: fn.id, name: fn.name, file: site.file, startLine: fn.startLine });
      definitionsResolved++;
    } else {
      const cls = smallestContaining(scope.classes, site.row);
      if (!cls) {
        definitionsUnresolved++;
        continue;
      }
      resolved.set(symbol, { graphKind: "class", id: `${site.file}#class:${cls.name}`, name: cls.name, file: site.file });
      definitionsResolved++;
    }
  }

  // Pass 3: nodes (dedup by id — overloads of one method share one
  // tree-sitter id, exactly mirroring tree-sitter's own collapse).
  const nodesById = new Map<string, GraphNode>();
  const filesWithNodes = new Set<string>();
  for (const def of resolved.values()) {
    filesWithNodes.add(def.file);
    if (def.graphKind === "function") {
      nodesById.set(def.id, {
        label: "Function",
        id: def.id,
        properties: {
          name: def.name,
          file: def.file,
          start_line: def.startLine ?? 0,
          confidence: SCIP_CONFIDENCE,
          provider: SCIP_PROVIDER,
        },
      });
    } else {
      nodesById.set(def.id, {
        label: "Class",
        id: def.id,
        properties: { name: def.name, file: def.file, provider: SCIP_PROVIDER },
      });
    }
  }

  const moduleNodes: GraphNode[] = [...filesWithNodes].map((path) => ({
    label: "Module",
    id: path,
    properties: { path },
  }));
  const definesEdges: GraphEdge[] = [...nodesById.values()]
    .filter((n) => n.label === "Function")
    .map((n) => ({ label: "DEFINES", fromLabel: "Module", from: n.properties.file as string, toLabel: "Function", to: n.id }));

  // Pass 4: CALLS — reference occurrences to a resolved function symbol,
  // caller resolved via row-containment in the REFERENCING file.
  const callCounts = new Map<string, { from: string; to: string; count: number }>();
  let callsSkippedNoEnclosingCaller = 0;
  let callsSkippedUnresolvedTarget = 0;
  for (const doc of index.documents) {
    if (!fileByPath.has(doc.relativePath)) continue;
    const callerScope = scopeByPath.get(doc.relativePath);
    if (!callerScope) continue;
    for (const occ of doc.occurrences) {
      if (isDefinitionOccurrence(occ) || isLocalSymbol(occ.symbol)) continue;
      const target = resolved.get(occ.symbol);
      if (!target || target.graphKind !== "function") {
        // Either not a function-kind symbol (e.g. a `new Foo()` reference to
        // a Type, or a field/property access) or its own definition was
        // never resolved (typically: a library method outside this
        // project's source set, e.g. `Console.WriteLine`/`string.Trim`).
        if (target === undefined) {
          const parsed = parseSymbol(occ.symbol);
          if (parsed && classifySymbol(parsed) === "function") callsSkippedUnresolvedTarget++;
        }
        continue;
      }
      const caller = smallestContaining(callerScope.functions, occurrenceRange(occ)[0]!);
      if (!caller) {
        callsSkippedNoEnclosingCaller++;
        continue;
      }
      if (caller.id === target.id) continue; // self-recursion, mirrors buildCallEdges
      const key = `${caller.id} ${target.id}`;
      const existing = callCounts.get(key);
      if (existing) existing.count += 1;
      else callCounts.set(key, { from: caller.id, to: target.id, count: 1 });
    }
  }

  const callsEdges: GraphEdge[] = [...callCounts.values()].map(({ from, to, count }) => ({
    label: "CALLS",
    fromLabel: "Function",
    from,
    toLabel: "Function",
    to,
    properties: { call_count: count, confidence: SCIP_CONFIDENCE, provider: SCIP_PROVIDER },
  }));

  return {
    fragment: {
      nodes: [...moduleNodes, ...nodesById.values()],
      edges: [...definesEdges, ...callsEdges],
    },
    decided: decidedCallSites(index, fileByPath, scopeByPath, resolved),
    stats: {
      filesParsed: files.length,
      definitionsResolved,
      definitionsUnresolved,
      callsEmitted: callsEdges.length,
      callsSkippedNoEnclosingCaller,
      callsSkippedUnresolvedTarget,
    },
  };
}

/** The name a function-kind SCIP symbol carries (its last descriptor), or `null` for any other symbol. */
function functionNameOf(symbol: string): string | null {
  const parsed = parseSymbol(symbol);
  if (!parsed || classifySymbol(parsed) !== "function") return null;
  return parsed.descriptors.at(-1)?.name ?? null;
}

/** True for a parameter symbol (`pkg/mod/f().(name)`): its last descriptor is a parameter. */
function isParameterSymbol(symbol: string): boolean {
  return parseSymbol(symbol)?.descriptors.at(-1)?.kind === "parameter";
}

/**
 * Which of tree-sitter's call sites the SCIP index resolved itself, per (caller, callee name).
 *
 * tree-sitter links a call by its bare name: `b64encode(s).decode()` and `value.decode()` reach the project's only
 * `decode` because nothing else is called that. A SCIP indexer knows the receiver's type, so for such a call site
 * it emits a reference to `bytes#decode()` — a symbol defined nowhere in the project — and Pass 4 writes no edge.
 * Writing only what SCIP found left tree-sitter's guess in place beside it. This says, for each caller and callee
 * name, whether SCIP resolved EVERY tree-sitter call site of that name in that caller; when it did, the overlay
 * removes tree-sitter's name-matched edges for them and SCIP's own edges (or their absence) stand.
 *
 * A call site counts as resolved by SCIP only when a non-local, function-kind reference occurrence sits on the
 * callee's name token: matched by exact position, else — when the column units differ on a non-ASCII line (tree-sitter's
 * Node binding counts UTF-16 code units, an indexer may declare UTF-8 bytes) — by line and name when exactly one site
 * and one reference of that name share the line. Anything else leaves the site to tree-sitter: no occurrence there (an untyped receiver the
 * indexer could not resolve), a `local N` symbol (a parameter or local holding a function), a class or attribute
 * symbol. One unresolved site keeps tree-sitter's edges for the whole (caller, name) pair: an edge is not
 * per call site, and removing it would lose that site's caller.
 *
 * A function passed by reference (`register(handler)`, a bare identifier as a direct argument) is the exception to
 * the `local N` rule: when the index puts a `local N` or a parameter symbol (`f().(name)`) on that identifier, the
 * argument is a variable of the caller — click's `buffer = get_buffer(..)` then `ReadConsoleW(.., buffer, ..)`, or
 * `getattr(self._f, name)` with the parameter `name` — and not a reference to the project function that happens to
 * share its name, so the site is decided and no edge is written for it. Matched by exact position only: these
 * symbols carry no name to match by line. A call `f()` on such a variable still leaves the site to tree-sitter (the
 * variable may hold that function).
 *
 * One resolved site still does not decide: `self.m()` / `cls.m()` / `this.m()` that the index resolved to a method
 * outside the project, in a caller whose class has a project subclass (per the index's `is_implementation`
 * relationships, at any depth) defining `m`. The indexer names the method of the static type — flask's
 * `SessionMixin(MutableMapping).permanent` calling `self.get()` is `Mapping.get` to it — but at run time `self` can be
 * that subclass (`SecureCookieSession`, which overrides `get`), so the call can reach a project function the index
 * cannot name. tree-sitter's edges stay for that pair.
 */
export function decidedCallSites(
  index: ScipIndex,
  fileByPath: ReadonlyMap<string, ScipSourceFile>,
  scopeByPath: ReadonlyMap<string, FileScope>,
  resolved: ReadonlyMap<string, ResolvedDefinition>,
): ScipDecidedCall[] {
  // A reference decides its call site when its target is known: a project function this ingest mapped to a graph
  // node, or a symbol no document of the index defines (a library's, the standard library's). A symbol the index
  // defines in the project but that did not map to a node (an overload stub, a definition this parse placed
  // differently) says nothing usable, and tree-sitter's edge stays.
  const definedInIndex = new Set<string>();
  for (const doc of index.documents) for (const occ of doc.occurrences) if (isDefinitionOccurrence(occ)) definedInIndex.add(occ.symbol);
  const knownTarget = (symbol: string): boolean => {
    const target = resolved.get(symbol);
    return target !== undefined ? target.graphKind === "function" : !definedInIndex.has(symbol);
  };
  const overriddenBelow = projectOverrides(index, definedInIndex, resolved);
  const totals = new Map<string, { from: string; name: string; sites: number; decided: number }>();
  for (const doc of index.documents) {
    if (!fileByPath.has(doc.relativePath)) continue;
    const scope = scopeByPath.get(doc.relativePath);
    if (!scope) continue;
    // Function-kind references of this document, by exact position and by line.
    const byPosition = new Map<string, { name: string; symbol: string }>();
    const byLine = new Map<number, Array<{ name: string; symbol: string }>>();
    // Positions where the index says the identifier is a variable of the caller (a `local N` or a parameter).
    const variableAt = new Set<string>();
    for (const occ of doc.occurrences) {
      if (isDefinitionOccurrence(occ)) continue;
      if (isLocalSymbol(occ.symbol) || isParameterSymbol(occ.symbol)) {
        const [line, col] = occurrenceRange(occ);
        if (line !== undefined && col !== undefined) variableAt.add(`${line}:${col}`);
        continue;
      }
      const name = functionNameOf(occ.symbol);
      if (name === null || !knownTarget(occ.symbol)) continue;
      const range = occurrenceRange(occ);
      const line = range[0];
      const col = range[1];
      if (line === undefined || col === undefined) continue;
      byPosition.set(`${line}:${col}`, { name, symbol: occ.symbol });
      const list = byLine.get(line) ?? [];
      list.push({ name, symbol: occ.symbol });
      byLine.set(line, list);
    }
    const sitesByLineName = new Map<string, number>();
    for (const site of scope.callSites) {
      if (!site.nameNode) continue;
      const key = `${site.nameNode.startPosition.row}\u0000${site.name}`;
      sitesByLineName.set(key, (sitesByLineName.get(key) ?? 0) + 1);
    }
    for (const site of scope.callSites) {
      const caller = findEnclosingFunction(scope.functions, site.node);
      if (!caller) continue;
      const key = `${caller.id}\u0000${site.name}`;
      const entry = totals.get(key) ?? { from: caller.id, name: site.name, sites: 0, decided: 0 };
      totals.set(key, entry);
      entry.sites += 1;
      if (!site.nameNode) continue;
      const { row, column } = site.nameNode.startPosition;
      const exact = byPosition.get(`${row}:${column}`);
      let reference = exact?.name === site.name ? exact : undefined;
      if (!reference && sitesByLineName.get(`${row}\u0000${site.name}`) === 1) {
        const onLine = (byLine.get(row) ?? []).filter((o) => o.name === site.name);
        if (onLine.length === 1) reference = onLine[0];
      }
      if (!reference) {
        // A bare identifier passed as an argument that the index says is a variable: not a reference to `name`.
        const byReference = site.node === site.nameNode && site.receiver === undefined;
        if (byReference && variableAt.has(`${row}:${column}`)) entry.decided += 1;
        continue;
      }
      // `self.m()` the index resolved outside the project, while a project subclass of the caller's class defines `m`.
      const outside = !definedInIndex.has(reference.symbol);
      if (outside && site.receiver !== undefined && OWN_RECEIVERS.has(site.receiver) && overriddenBelow(caller.id, site.name)) continue;
      entry.decided += 1;
    }
  }
  return [...totals.values()].filter((t) => t.sites > 0 && t.decided === t.sites).map(({ from, name }) => ({ from, name }));
}

/** `pkg/mod/Cls#` for a method symbol `pkg/mod/Cls#m().` (a method directly on a class), else `null`. */
function ownerClassOf(symbol: string): string | null {
  const hash = symbol.lastIndexOf("#");
  if (hash < 0) return null;
  const rest = parseDescriptors(symbol.slice(hash + 1));
  return rest.length === 1 && rest[0]!.kind === "method" ? symbol.slice(0, hash + 1) : null;
}

/**
 * `(callerId, name) => boolean`: whether some project subclass of the caller's class — at any depth, per the index's
 * `is_implementation` relationships between class symbols — defines a method `name`. `false` when the caller is not a
 * method the index defined directly on a class. See {@link decidedCallSites}.
 */
function projectOverrides(
  index: ScipIndex,
  definedInIndex: ReadonlySet<string>,
  resolved: ReadonlyMap<string, ResolvedDefinition>,
): (callerId: string, name: string) => boolean {
  const subclasses = new Map<string, string[]>();
  for (const doc of index.documents) {
    for (const info of doc.symbols) {
      for (const rel of info.relationships) {
        if (!rel.isImplementation || ownerClassOf(info.symbol) !== null || !info.symbol.endsWith("#")) continue;
        const list = subclasses.get(rel.symbol) ?? [];
        list.push(info.symbol);
        subclasses.set(rel.symbol, list);
      }
    }
  }
  const methodsOf = new Map<string, Set<string>>();
  for (const symbol of definedInIndex) {
    const owner = ownerClassOf(symbol);
    const name = owner === null ? null : functionNameOf(symbol);
    if (owner === null || name === null) continue;
    const names = methodsOf.get(owner) ?? new Set<string>();
    names.add(name);
    methodsOf.set(owner, names);
  }
  const symbolOfId = new Map<string, string>();
  for (const [symbol, def] of resolved) if (def.graphKind === "function" && !symbolOfId.has(def.id)) symbolOfId.set(def.id, symbol);
  return (callerId, name) => {
    const symbol = symbolOfId.get(callerId);
    const cls = symbol === undefined ? null : ownerClassOf(symbol);
    if (cls === null) return false;
    const seen = new Set<string>([cls]);
    const queue = [...(subclasses.get(cls) ?? [])];
    while (queue.length > 0) {
      const sub = queue.pop()!;
      if (seen.has(sub)) continue;
      seen.add(sub);
      if (methodsOf.get(sub)?.has(name)) return true;
      queue.push(...(subclasses.get(sub) ?? []));
    }
    return false;
  };
}
