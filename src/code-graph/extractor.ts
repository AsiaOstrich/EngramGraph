/**
 * CodeGraph extractor — tree-sitter source → {@link GraphFragment}.
 *
 * Produces, per file:
 *  - one `Module` node (the file),
 *  - `Function` nodes for function declarations, class methods and arrow /
 *    function expressions bound to a variable,
 *  - `Class` nodes for class declarations,
 *  - `DEFINES` edges (Module → Function),
 *  - `CALLS` edges (Function → Function).
 *
 * {@link extractCodeGraph} resolves CALLS within a single file. For a whole
 * repository, {@link extractProject} resolves CALLS *across* files using a
 * global name index with the policy: same-file match wins (lexical shadowing),
 * else a unique global match, else — when the name matches several definitions —
 * the one the caller's own imports name (`import-resolve.ts`, Python and
 * TypeScript / JavaScript; decision 736A), else the call is left unresolved
 * (precision over recall: an import that does not pick exactly one is not guessed).
 *
 * CALLS also fires when a known function is passed **by reference** as a
 * direct argument to some other call (e.g. Fastify's
 * `app.register(pluginFn, opts)`) — not just when it is invoked with `fn()`.
 * This is deliberately narrow: only a bare `identifier` that is a direct
 * (non-nested) argument counts, matching a real gap found comparing egr
 * against an external tool (`alertRulesRoutes` passed to `app.register` was
 * invisible to `callers()` before this; DEC-081/DEC-095 in dev-platform have
 * the comparison). An identifier buried inside an object/array literal
 * argument (e.g. `foo({ handler: bar })`) is intentionally *not* captured —
 * that is a materially weaker signal (the callee decides whether/when `bar`
 * ever runs) and widening scope there raises false-positive risk without a
 * concrete case to justify it.
 */

// Grammars are no longer imported here (// implements XSPEC-365 R2). Thirteen
// static imports meant one missing native binary broke module initialization,
// so "Dart's grammar isn't built for this platform" surfaced as "`egr` cannot
// index anything". `grammar-registry.ts` loads each grammar on first use and
// records the failure instead of propagating it; see its header.
import { createHash } from "node:crypto";
import { extname, posix } from "node:path";

import type Parser from "tree-sitter";

import { extractImplementsSpecs } from "../knowledge-graph/linker.js";
import type { GraphEdge, GraphFragment, GraphNode } from "../graph-db/types.js";
import type {
  ExtractOptions,
  ProjectFile,
  SkippedLanguage,
  SkippedUnrecognizedExtension,
  SupportedLanguage,
} from "./types.js";
import { tagsQuerySourceFor } from "./queries/index.js";
import { toPosixPath } from "./path-utils.js";
import { isTestPath } from "./test-path.js";
import { collectTestBlocks, hasTestBlocks } from "./test-blocks.js";
import {
  collectComments,
  findEnclosingFunction,
  LITERAL_RECEIVER,
  qualifyFunctions,
  runTagQuery,
  OWN_RECEIVERS,
  SUPER_RECEIVER,
  extentOf,
} from "./tag-query-engine.js";
import { ClassIndex, type NoLinkReason } from "./class-resolve.js";
import { isBareCall, sameNamed, type SameNamedGroup } from "./same-named.js";
import { cannotBeMeant, isLoadedLibrary, LOADABLE, loadedModules, METHODS_NEED_RECEIVER, privateFunctions, takenNames, type PrivateFunction } from "./reach.js";
import { DECLARED_UNKNOWN, defaultExportName, readClasses, type ClassFact } from "./receiver-type.js";
export { OWN_RECEIVERS };
import { dottedImportsOf, extractImportBindings, importFamilyOf, type ImportBinding } from "./import-bindings.js";
import { buildImportIndex, isImportedFromOutside, resolveByImport } from "./import-resolve.js";
import { measureErrorSpan, type FileParseHealth } from "./parse-health.js";
import { errorSignatures } from "./error-signature.js";
import {
  GrammarUnavailableError,
  isLanguageAvailable,
  labelFor,
  languageFor,
  parserFor,
} from "./grammar-registry.js";
import { parseSource } from "./parse-source.js";

/**
 * Re-exported from `grammar-registry.ts`, where they now live (XSPEC-365 R2).
 * Kept exported from this module because `scip-ingest.ts` and several tests
 * import them from here, and because the reason they were exported in the
 * first place (XSPEC-333 R3: SCIP ingest needs the same grammar lookup and
 * parser cache rather than a second copy) is unchanged.
 *
 * Behaviour change worth knowing at the call site: both now throw
 * {@link GrammarUnavailableError} for a language whose grammar could not be
 * loaded, where previously an unloadable grammar made this whole module fail
 * to import. Callers that process many files should treat that error as "skip
 * this file's language", not as a parse failure — `extractProject` below does.
 */
export { languageFor, parserFor, isLanguageAvailable, GrammarUnavailableError };

/**
 * Provenance stamp for every node this extractor produces (XSPEC-333 R1).
 * Lets the writer's merge policy tell a re-index of this same pipeline
 * (always allowed to overwrite) apart from a future different-provider write
 * (only allowed to overwrite when its confidence is strictly higher).
 */
const PROVIDER = "tree-sitter";

/**
 * Honest, per-resolution-tier confidence for a CALLS edge this extractor
 * writes (XSPEC-333 R3 OQ-4). `buildCallEdges` used to leave
 * `confidence`/`provider` unset on every CALLS edge it wrote (the REL
 * table's two columns stayed NULL — see `schema.ts`'s prior module doc).
 * That was not "no opinion", it was a real bug in the *merge* policy's
 * effect: `writer.ts`'s `shouldOverwrite` treats an existing NULL confidence
 * as "no signal to compare against" and refuses ANY cross-provider
 * overwrite in that case — so a second, more precise provider (e.g. SCIP)
 * could only ever fill a gap tree-sitter left empty, never upgrade an edge
 * tree-sitter already resolved, no matter how much higher its confidence
 * was. Confirmed end-to-end against a real SCIP index in
 * `test/scip-merge.test.ts` before this constant existed (that test used to
 * assert the block; it now asserts the upgrade — see that file's updated
 * module doc for why the old assertion was validating a limitation, not a
 * still-correct behaviour).
 *
 * The fix here is at the source, not the merge policy: `shouldOverwrite`
 * itself is untouched (still: same-provider always wins; different-provider
 * wins only with strictly higher confidence; NULL still means "no signal" —
 * see `test/writer-merge-policy.test.ts`'s dedicated regression test for
 * that exact NULL-still-blocks case, covering a legacy/pre-migration CALLS
 * row that predates this fix). Instead, this extractor now tells the truth
 * about its own resolution step's real reliability instead of leaving it
 * unscored.
 *
 * ## Why two tiers, not one flat number
 *
 * `collectExtraction`/`extractProject` resolve a call's callee by **bare
 * name only**, with NO type-awareness, overload disambiguation, or
 * import-graph following — but they do NOT throw away all distinctions:
 * they already tell apart, and already refuse to guess past, two
 * meaningfully different levels of evidence (see `extractProject`'s own
 * resolution-policy comment below):
 *
 *   - **same-file** (lexical shadowing: the callee's definition is a name in
 *     THIS file's own map) — the call site and its resolved target are
 *     textually in the same file, the strongest evidence this heuristic
 *     ever has for an actual calling relationship (comparable to how a real
 *     compiler resolves an unqualified in-scope name). A function declared
 *     inside another function is local to it (see {@link resolveInFile}).
 *     Its remaining known failure mode is two same-named definitions in
 *     the SAME scope colliding onto "last definition wins". A call ON a
 *     receiver does not: methods of different classes of one file are told
 *     apart by the receiver's class, or the call is left unlinked.
 *   - **cross-file-unique** (no same-file match; exactly one function
 *     project-wide has this bare name) — a fundamentally weaker signal:
 *     "there happens to be only one function named this string in the
 *     files we were given" says nothing about whether the call site's
 *     actual import/namespace path resolves there, or whether the real
 *     target lives outside the indexed file set entirely and this is a
 *     same-named coincidence. `docs/CROSS-FILE-COVERAGE.md`'s Open
 *     Questions document the mirror-image failure mode that already proves
 *     this tier is weaker in practice: 5 of 10 measured languages hit heavy
 *     *ambiguity* (>1 candidate, correctly left unresolved) from exactly
 *     the same bare-name blindness that, when it happens to find only one
 *     candidate instead of several, still carries the same underlying risk
 *     of an accidental name coincidence — the resolver just has no way to
 *     tell the difference from inside one project's file set. That doc's
 *     7.0%-74.1% numbers measure a different thing entirely — the
 *     *fraction of candidates the resolver manages to wire up at all*
 *     (recall over its own textual evidence), not the odds any one resolved
 *     edge points at the right target (precision) — so they are not used
 *     here as a literal conversion, only as corroborating evidence that
 *     this whole heuristic is crude enough that collapsing its two
 *     internally-distinguished tiers into one number would silently discard
 *     a real, already-computed signal for no reason.
 *
 * `CALLS_CONFIDENCE.same-file` (0.8) and `.cross-file-unique` (0.5) are both
 * hand-picked, not statistically derived (like SCIP's own `SCIP_CONFIDENCE
 * = 0.9`, also a deliberately-chosen constant, not a measured one) — but
 * both sit comfortably below 0.9 so a real semantic resolver can upgrade
 * either tier, and comfortably above 0/NULL so neither is ever mistaken for
 * "unscored".
 *
 * ## Function/Class node confidence is explicitly NOT touched here
 *
 * `FunctionNode.confidence` (`graph-db/types.ts`) is documented there as a
 * "SAGE confidence score" — `sage/writer.ts`'s `applyFeedback` mutates it
 * directly from real usage-feedback events (`SET n.confidence = ...`,
 * clamped to `[MIN_CONFIDENCE, MAX_CONFIDENCE]`), independently of anything
 * in this file. Tree-sitter's `confidence: 1` on a fresh Function node is
 * only SAGE's *starting* value, not a permanent claim of syntactic
 * certainty — an earlier draft of this comment argued the `1` was correct
 * because "tree-sitter's parser is unconditionally correct that a function
 * with this name exists here," which overstates it: that framing ignores
 * SAGE's independent write path entirely. The real, narrower reason this
 * constant does not touch Function-node confidence: (1) SCIP's inability to
 * exceed a tree-sitter Function node's `1` is a separate, already-documented
 * "confidence ceiling" limitation with its own passing test
 * (`test/scip-merge.test.ts`'s "confidence ceiling" case) and was explicitly
 * called out as out-of-scope for this fix; (2) Function-node confidence has
 * a second, independent consumer (SAGE's evolution loop) this fix has no
 * mandate to recalibrate — changing tree-sitter's initial stamp would be a
 * SAGE-calibration decision, not a CALLS-edge-merge decision, and deserves
 * its own deliberation. Note also `Class` nodes have NO `confidence` column
 * at all (`schema.ts`'s `Class` table, `ClassNode` in `types.ts`) — there is
 * nothing to leave alone or touch there in the first place.
 */

/**
 * How a CALLS edge's callee was resolved (XSPEC-333 R3 OQ-4) — drives which
 * {@link CALLS_CONFIDENCE} tier the edge is stamped with. See
 * `CALLS_CONFIDENCE`'s module doc (above) for what each tier means and why
 * they are scored differently.
 */
export type CallResolutionTier = "same-file" | "import" | "cross-file-unique" | "method-name-only";

/**
 * `import` (decision 736A): the name matched several definitions and the caller's own imports named exactly one.
 * Hand-picked like the other two: below same-file (the call and its target sit in one file), above
 * cross-file-unique (which only knows that nothing else has the name) — an import is stated evidence about this
 * call site, a unique name is only the absence of competitors — and below SCIP's 0.9 so a real semantic resolver
 * can still upgrade it.
 */
const CALLS_CONFIDENCE: Record<CallResolutionTier, number> = {
  "same-file": 0.8,
  import: 0.7,
  "cross-file-unique": 0.5,
  // `x.name()` on a receiver whose type nothing here can tell (a local, a parameter, `f().name()`), linked only because
  // one function of the project carries that method name. A bytes object's `.decode()` and a transport's
  // `.handle_request()` look the same to tree-sitter, and one of them is a true caller, so the edge is kept and
  // listed — but marked the weakest thing this resolver writes. A SCIP overlay replaces it where it knows the type.
  "method-name-only": 0.4,
};

/**
 * `.kt`/`.kts` → kotlin, `.rs` → rust, `.cpp`/`.cc`/`.cxx`/`.hpp`/`.h`/`.hh` →
 * cpp (XSPEC-333 R2c batch 2).
 *
 * C headers (`.h`) are mapped to the **C++** grammar, not a separate "c"
 * language this engine doesn't have — a deliberate, considered default, not
 * an oversight. A `.h` file cannot be reliably told apart from its language
 * by extension alone (plain C, C++, or a C header meant to be `extern "C"`-
 * wrapped from C++ all share it); `tree-sitter-cpp`'s grammar is a superset
 * of C for the overwhelming majority of real-world header syntax (struct/
 * function/typedef declarations, preprocessor directives), so parsing a pure-
 * C header with it typically still produces a usable, mostly-correct parse.
 * The narrow cases where this is NOT a perfect fit — legacy K&R-style
 * function definitions, C11 `_Generic`, or other C-only syntax the C++
 * grammar doesn't recognize — were a documented Open Question (see
 * queries/cpp.ts's module doc comment) at the time this comment was
 * written: this engine had no `tree-sitter-c` grammar installed, and adding
 * a whole separate language purely to special-case `.h` was out of scope
 * for that batch, whose task was Kotlin/Rust/C++. `.hpp`/`.hh`
 * (unambiguously C++-only extensions) share the same mapping for
 * consistency, not because they carry any of `.h`'s ambiguity.
 *
 * **XSPEC-414 R2 (a later batch, once a `tree-sitter-c` grammar existed)
 * partially answers the Open Question above, but NOT by changing this
 * function.** This function's `.h` → C++ default is UNCHANGED — it is what
 * an isolated `.h` file with no project context still resolves to (verified
 * by `test/language-support.test.ts`'s "every listed extension detects as
 * this language" check, which still expects `.h` → `cpp` here). The actual
 * per-project answer lives one layer up, in `extractProject` below: given a
 * whole file BATCH (which this per-path function never sees), it overrides
 * `.h` to `"c"` when that batch has no unambiguous C++ source file
 * alongside it — see that function's own doc comment for the exact rule.
 * This split (a stable single-file default here, a smarter batch-aware
 * override at the one call site that actually has the context to make it)
 * is deliberate: changing THIS function's default would silently change
 * every existing caller of `collectExtraction`/`detectLanguage` in
 * isolation (scip-ingest.ts's per-file fallback included), most of which
 * have no project-wide view to make OQ1's call correctly either.
 *
 * `.rb` -> ruby, `.php` -> php, `.dart` -> dart (XSPEC-333 R2c batch 3, the
 * last mainstream-language batch). No extension-ambiguity questions like the
 * `.h` case above for any of the three: each extension is unambiguous.
 *
 * **Returns `undefined` for an extension this engine has no grammar for**
 * (XSPEC-414 R1), rather than defaulting to JavaScript. Before this, ANY
 * unmatched extension — `.swift`, `.sh`, a typo, a future language nobody
 * added a branch for yet — silently fell through to `javascript` and got
 * parsed with the JS grammar, producing garbage-but-plausible-looking
 * Function/Class nodes instead of no nodes at all. That is wrong data, which
 * is worse than missing data: a caller has no signal to notice. `.js`/`.jsx`/
 * `.mjs`/`.cjs` are therefore checked explicitly below rather than left to
 * fall through to a default — they must keep resolving to `"javascript"`
 * (this is real, existing behaviour that must not change), but a file this
 * function does not recognize now says so instead of guessing. Callers that
 * process one file at a time now surface that as an error
 * ({@link collectExtraction}); callers that process many files (
 * {@link extractProject}) skip the file and report it instead of aborting.
 */
// Exported (XSPEC-333 R3 Java PoC) for the same reason as `parserFor` below:
// `scip-ingest.ts` needs the same file-extension -> language inference
// `ProjectFile.language` already falls back to, so `ScipSourceFile` can offer
// the identical optional-`language`-with-extension-fallback convention
// instead of a second, SCIP-only inference rule.
export function detectLanguage(filePath: string): SupportedLanguage | undefined {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".tsx")) return "tsx";
  if (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts")) {
    return "typescript";
  }
  if (
    lower.endsWith(".js") ||
    lower.endsWith(".jsx") ||
    lower.endsWith(".mjs") ||
    lower.endsWith(".cjs")
  ) {
    return "javascript";
  }
  if (lower.endsWith(".cs")) return "csharp";
  if (lower.endsWith(".py")) return "python";
  if (lower.endsWith(".go")) return "go";
  if (lower.endsWith(".java")) return "java";
  if (lower.endsWith(".kt") || lower.endsWith(".kts")) return "kotlin";
  if (lower.endsWith(".rs")) return "rust";
  if (
    lower.endsWith(".cpp") ||
    lower.endsWith(".cc") ||
    lower.endsWith(".cxx") ||
    lower.endsWith(".hpp") ||
    lower.endsWith(".h") ||
    lower.endsWith(".hh")
  ) {
    return "cpp";
  }
  if (lower.endsWith(".rb")) return "ruby";
  if (lower.endsWith(".php")) return "php";
  if (lower.endsWith(".dart")) return "dart";
  // XSPEC-414 R2: `.c` is unambiguous and always C — unlike `.h` above,
  // which stays mapped to C++ here (this function has no project context to
  // apply OQ1's override with; see `extractProject`'s doc comment for where
  // that override actually lives).
  if (lower.endsWith(".c")) return "c";
  if (lower.endsWith(".swift")) return "swift";
  // XSPEC-414 R4: `.sh`/`.bash` are the two conventional shell-script
  // extensions. A shebang-only script with NO extension at all is a
  // separate, walk-time concern (`src/cli/walk.ts`'s `detectShebangLanguage`)
  // — this function only ever sees a `filePath`, never a file's content, so
  // it cannot itself read a shebang line.
  if (lower.endsWith(".sh") || lower.endsWith(".bash")) return "bash";
  return undefined;
}


/** An unresolved call: `from` (caller id) invoked something named `callee`. */
export interface RawCall {
  from: string;
  callee: string;
  /** File the call appears in (for same-file shadowing during resolution). */
  file: string;
  /**
   * What the callee was called on: absent for a bare call, the dotted receiver text for `a.b.f()`, `"?"` for a
   * receiver that is not a plain name chain. Only Python / TypeScript / JavaScript / Go set it (see `receiverOf`).
   */
  receiver?: string;
  /** What the source says the receiver's class is: a reference (`receiver-type.ts`); only ever beside a `receiver`. */
  receiverType?: string;
  /**
   * Where the caller's file has several methods of the name (`same-named.ts`): the one meant, `null` when the file does
   * not say. Such a call is settled here and never resolved by name.
   */
  meant?: string | null;
  /** Nothing stands before the name (PHP, Ruby): in another file it is a function in no class before it is a method. */
  bare?: true;
}

/**
 * An unresolved module-relationship reference (XSPEC-414 R2/R4) — C's
 * `#include "foo.h"`, Bash's `source lib.sh` / `. lib.sh`. `target` is
 * {@link cleanImportTarget}'s cleaned (punctuation-stripped) text, still
 * relative to `file`'s own directory and unresolved against the actual
 * project file set — {@link extractProject} does that resolution, since it
 * is the only place with the whole batch of files to resolve against.
 */
export interface RawImport {
  /** File the `#include`/`source` statement appears in. */
  file: string;
  /** Cleaned target text, e.g. `"foo.h"` or `"lib.sh"`. */
  target: string;
}

/** Per-file extraction before call resolution. */
export interface Extraction {
  /** Module + Function + Class nodes (+ stub Spec nodes for IMPLEMENTS targets). */
  nodes: GraphNode[];
  /** DEFINES edges (Module → Function). */
  defines: GraphEdge[];
  /** IMPLEMENTS edges (Module → Spec) from `// implements XSPEC-NNN` comments. */
  implementsEdges: GraphEdge[];
  /** Unresolved call records. */
  rawCalls: RawCall[];
  /** Every class of the file, told apart by where it is defined (`receiver-type.ts`; Python, TypeScript, JavaScript). */
  classes: ClassFact[];
  /** What a name of the module means, where that is not simply the class of the name. */
  classNames: Array<[string, string]>;
  /** What the module gives under a name, where not simply its own of that name (`ClassReading.exportRefs`). */
  exportRefs: Array<[string, string]>;
  /** Every name the file exports (`ClassReading.exports`). */
  exports: string[];
  /** A TypeScript / JavaScript file without `import` / `export`: its classes are visible to every other script. */
  script: boolean;
  /** The name the file exports as its default, so that `import C from "./c"` can find the class. */
  defaultExport?: string;
  /**
   * The callee names of call sites that have NO enclosing function — package-level initializers and the func literals in
   * them, module top-level code, a class body outside a method. Such a call has no caller node, so no edge can be
   * written for it ({@link rawCalls} only holds enclosed calls); the names are kept so that `egr affected-tests` can
   * tell that a function is called from somewhere the call graph cannot see.
   */
  orphanCalls: string[];
  /** Unresolved module-relationship references (XSPEC-414 R2/R4). Empty for every language that doesn't capture `@reference.import`. */
  rawImports: RawImport[];
  /** What the file imports, as names (decision 736A); empty except for Python / TypeScript / JavaScript. See `import-bindings.ts`. */
  importBindings: ImportBinding[];
  /** {@link FileFacts.dottedImports}. */
  dottedImports: string[];
  /**
   * This file's bare function name → id, for the functions the rest of the file (and other
   * files) can reach by that name. A function declared INSIDE another function is not in it: it
   * is local, see {@link nested}. Same-name definitions in one scope: the last one wins.
   */
  names: Map<string, string>;
  /**
   * Functions declared inside another function, as `[bare name, id]`. Only a call made from
   * within the enclosing function resolves to one (see {@link resolveInFile}).
   */
  nested: Array<[string, string]>;
  /** The functions another file has no name for (`reach.ts`; TypeScript / JavaScript). */
  privateFunctions: PrivateFunction[];
  /** The modules the source asks for by `require(...)` / `import(...)` (TypeScript / JavaScript). */
  loads: string[];
  /** The names the file calls bare and takes off an object somewhere: `const { join } = paths` ({@link takenNames}). */
  taken: string[];
  /**
   * Parse-health measurement for this file (XSPEC-334 R1b) — top-most
   * `ERROR`/`MISSING` node count, the extent they cover, and the total source
   * extent (all in tree-sitter's UTF-16 code-unit index; see
   * `parse-health.ts`). A clean parse is `{ errorNodes: 0, errorExtent: 0 }`.
   */
  errorNodes: number;
  errorExtent: number;
  sourceExtent: number;
  /** Parse-failure signatures for this file (XSPEC-334 R3a); `[]` when clean. */
  signatures: string[];
  /** Where each function starts and ends in the source, as an index into it: what decides which function a call is in. */
  functionExtents: Array<{ id: string; start: number; end: number }>;
  /** The names several methods of the file have, with their ids (C#, Java, PHP, Ruby; `same-named.ts`). */
  sameNamed: SameNamedGroup[];
}

/**
 * Extract a single file's nodes, DEFINES edges and *unresolved* call records
 * via a language's tag query ({@link runTagQuery}) plus range-containment
 * post-processing ({@link qualifyFunctions}, {@link findEnclosingFunction})
 * instead of a hand-written recursive walk (XSPEC-333 R2a). Call resolution
 * itself is deferred so it can be done intra-file ({@link extractCodeGraph})
 * or cross-file ({@link extractProject}).
 *
 * `opts.filePath` is normalized via {@link toPosixPath} (XSPEC-333 R3
 * follow-up) — this is the actual single choke point every Module/Function/
 * Class id in this codebase is built from, called by BOTH of this codebase's
 * id-generating entry points: `cli/walk.ts`'s `walkFiles` (already
 * normalized at its own source, so this is a harmless no-op re-application
 * for that caller) AND `mcp/server.ts`'s `index_code`/`index_docs` tools,
 * which take a caller-supplied `filePath`/`path` directly with no
 * `walkFiles` involved at all. Without normalizing here too, a Windows MCP
 * client indexing the same project a `walkFiles`-driven `egr index` CLI run
 * already indexed would mint a second, `\`-separated set of ids for the same
 * logical files instead of converging onto the same Module/Function/Class
 * nodes — the same silent-mismatch failure mode this whole fix exists to
 * close, just at a different entry point than the one the original `--scip`
 * bug report surfaced it through.
 *
 * @throws if the source cannot be parsed into a syntax tree.
 */
export function collectExtraction(source: string, opts: ExtractOptions): Extraction {
  const filePath = toPosixPath(opts.filePath);
  // Where the graph ids come from. Equal to `filePath` unless the caller (an index root whose
  // relative path another root already holds) gave a root-qualified one; language detection
  // above and below always reads the real `filePath`.
  const idPath = opts.idPath !== undefined ? toPosixPath(opts.idPath) : filePath;
  const language = opts.language ?? detectLanguage(filePath);
  // XSPEC-414 R1: `detectLanguage` no longer defaults an unrecognized
  // extension to javascript, so this single-file API — which has no batch to
  // skip-and-continue within — must fail loudly instead of silently parsing
  // the file with the wrong grammar. Batch callers (`extractProject`) check
  // `detectLanguage`'s result themselves, BEFORE calling this function, so
  // they skip such files and never reach this throw.
  if (!language) {
    throw new Error(
      `collectExtraction: cannot detect a supported language for "${filePath}" — unrecognized ` +
        `file extension. Pass opts.language explicitly to force one.`,
    );
  }
  const tree = parseSource(language, source);

  // Parse-health (XSPEC-334 R1b): tree-sitter never throws on malformed
  // source — it recovers with ERROR/MISSING nodes and parses the rest — so
  // this is the one place that can see whether the parse was partial. Guarded
  // by `hasError` so a clean tree (the overwhelming majority) pays nothing.
  const hasError = tree.rootNode.hasError;
  const { errorNodes, errorExtent } = hasError
    ? measureErrorSpan(tree.rootNode)
    : { errorNodes: 0, errorExtent: 0 };
  // Parse-failure signatures (R3a) — bucket keys for `egr signatures`.
  const signatures = hasError ? errorSignatures(tree.rootNode, language) : [];

  const moduleId = idPath;

  const nodes: GraphNode[] = [
    { label: "Module", id: moduleId, properties: { path: idPath } },
  ];
  const defines: GraphEdge[] = [];
  const names = new Map<string, string>();
  const nested: Array<[string, string]> = [];
  const rawCalls: RawCall[] = [];
  const orphanCalls: string[] = [];

  const { definitions, callSites, imports } = runTagQuery(
    languageFor(language),
    language,
    tagsQuerySourceFor(language),
    tree.rootNode,
  );
  const rawImports: RawImport[] = imports.map((imp) => ({ file: idPath, target: imp.target }));
  // Scope-qualification (not line numbers) keeps function ids unique — two
  // same-named functions in *different* scopes of one file no longer
  // collide — while staying stable across edits that shift line numbers
  // (incremental re-index updates in place). Two functions with the same
  // name in the *same* scope can't exist in valid JS/TS code — but this is
  // NOT true of every language on this engine: C# (XSPEC-333 R2b) allows
  // method overloading (same name, different parameter lists, same scope),
  // which this id scheme does not disambiguate by signature. Two overloads
  // collapse onto one qualified id (`file#Class.Method` for both), so
  // extractCodeGraph emits duplicate Function nodes sharing that id (and
  // duplicate DEFINES edges to it) rather than one node per overload — a
  // known, documented limitation (see test/csharp.test.ts's overload test),
  // not silently swallowed, and out of scope for R2b to fix (would need a
  // signature-aware id scheme change to this shared, language-agnostic
  // function, affecting every language on the engine, not just C#'s query
  // file).
  //
  // Issue #23 step 1: the ids are still shared, but the row no longer hides it —
  // every same-id definition's start line is written to `definition_lines` (see
  // below), so `callers` / `call_chain` report N definitions instead of 1.
  // Giving each overload its own node stays the open step 2.
  //
  // Go (XSPEC-333 R2c) has a related but *worse* collision: this engine's
  // scope-qualification is built entirely from byte-range containment (a
  // definition D is "inside" class C iff C's range contains D's), but a Go
  // method's receiver type is not lexically nested inside that type's
  // declaration at all — `func (c *Calculator) Compute()` sits as a
  // top-level sibling of `type Calculator struct {...}` elsewhere in the
  // file (verified against a real parse), so there is no containing node to
  // qualify against in the first place. queries/go.ts therefore does not
  // capture Go type/struct declarations as `@definition.class` at all (it
  // would give scope-qualification nothing to work with), and every Go
  // method's id is qualified by method name alone — so two *different*
  // receiver types' methods sharing a name (extremely common in Go: many
  // types each implement their own `String()`/`Close()`/`Error()`) collapse
  // onto the same id, more often in practice than C#'s same-scope overload
  // case. Documented in queries/go.ts's module doc as an Open Question, not
  // fixed here for the same shared-function reason as the C# case above.
  //
  // NOTE (XSPEC-333 R1, future work — not implemented here): this id format
  // (`file#qualified.name`) is a tree-sitter-provider convention. A future
  // non-tree-sitter provider (e.g. SCIP) will have its own native id scheme
  // that won't line up with this one; merging the two into one node per
  // real-world symbol will need an id-normalization layer at that point.
  const { functions, classes, scopePath } = qualifyFunctions(idPath, definitions);

  for (const cls of classes) {
    nodes.push({
      label: "Class",
      id: `${idPath}#class:${cls.name}`,
      properties: { name: cls.name, file: idPath, provider: PROVIDER },
    });
  }

  // Same-id definitions (overloads, redefinitions): the graph keeps ONE row per id, and which line survives
  // is whichever node is written last. Record every line on the row, so a query can say how many definitions
  // the id stands for (issue #23). The node list is unchanged (still one node per definition, same ids); each of
  // them carries the same full list, so the row is right whichever one the writer applies last. A single
  // definition writes NULL, which also clears a list left by an earlier index of the file when an overload is
  // removed.
  const linesById = new Map<string, number[]>();
  // The last line of each of those definitions, in the same order (DEC-152 L1: `end_line`, `definition_end_lines`).
  const endLinesById = new Map<string, number[]>();
  for (const fn of functions) {
    const lines = linesById.get(fn.id) ?? [];
    lines.push(fn.startLine);
    linesById.set(fn.id, lines);
    const ends = endLinesById.get(fn.id) ?? [];
    ends.push(fn.endLine);
    endLinesById.set(fn.id, ends);
  }

  for (const fn of functions) {
    const lines = linesById.get(fn.id) ?? [];
    const endLines = endLinesById.get(fn.id) ?? [];
    nodes.push({
      label: "Function",
      id: fn.id,
      properties: {
        name: fn.name,
        file: idPath,
        start_line: fn.startLine,
        confidence: 1,
        provider: PROVIDER,
        definition_lines: lines.length > 1 ? JSON.stringify(lines) : null,
        end_line: fn.endLine,
        definition_end_lines: endLines.length > 1 ? JSON.stringify(endLines) : null,
      },
    });
    defines.push({
      label: "DEFINES",
      fromLabel: "Module",
      from: moduleId,
      toLabel: "Function",
      to: fn.id,
    });
    // bare-name map for CALLS resolution. A function declared inside another function is local
    // to it: it goes to `nested` and never into `names`, so it cannot take over the name of a
    // top-level function of the file (declared before or after it) or answer other files' calls.
    // Same-name definitions in the SAME scope: last definition wins (documented limitation);
    // `functions` is document-ordered (see runTagQuery), so this reproduces the old walker's
    // pre-order-DFS "last write wins".
    if (fn.nested) nested.push([fn.name, fn.id]);
    else names.set(fn.name, fn.id);
  }

  // XSPEC-544 R1/R2: in a TEST file of the JavaScript family, the anonymous callbacks of `it` / `test` / `describe` and
  // their hooks are functions too (`test-blocks.ts`): without them a call inside `it("x", () => { f() })` has no
  // enclosing function and is dropped, so no test of that style is ever found. Only test files (R3: every other file
  // reads exactly as before), and only as CALLERS: a block is never put in `names`, so no call resolves to one.
  const testBlocks = hasTestBlocks(language) && isTestPath(idPath) ? collectTestBlocks(tree.rootNode, idPath) : [];
  for (const block of testBlocks) {
    nodes.push({
      label: "Function",
      id: block.id,
      properties: {
        name: block.name,
        file: idPath,
        start_line: block.startLine,
        confidence: 1,
        provider: PROVIDER,
        definition_lines: null,
        end_line: block.endLine,
        definition_end_lines: null,
      },
    });
    defines.push({ label: "DEFINES", fromLabel: "Module", from: moduleId, toLabel: "Function", to: block.id });
  }
  const enclosers = testBlocks.length > 0 ? [...functions, ...testBlocks] : functions;

  const functionExtents = enclosers.map((fn) => ({ id: fn.id, ...extentOf(fn.node) }));
  const hidden = importFamilyOf(language) === "ecmascript" ? privateFunctions(tree.rootNode, functions) : [];
  const reading = readClasses({ language, root: tree.rootNode, source, module: idPath, functions, classes, scopePath });
  const defaultExport = defaultExportName(language, tree.rootNode, source);

  const several = sameNamed(language, functions, classes);
  const noNames = new Map<string, string>();

  for (const call of callSites) {
    // The old walker only recorded a call when it had a `currentFn` (i.e.
    // was already inside some function) — a call at module top level, or
    // inside a class body but outside any method, was silently dropped.
    // Finding no enclosing function reproduces that gate exactly.
    const enclosing = findEnclosingFunction(enclosers, call.node);
    if (!enclosing) {
      orphanCalls.push(call.name);
      continue;
    }
    const raw: RawCall = { from: enclosing.id, callee: call.name, file: idPath };
    if (call.receiver !== undefined) {
      raw.receiver = call.receiver;
      const type = call.receiver !== LITERAL_RECEIVER ? reading.receiverType(call.node, call.name) : undefined;
      if (type !== undefined) raw.receiverType = type;
    }
    const meant = several.target(call);
    // a function declared in the caller itself comes first, as ever
    if (meant !== undefined && resolveInFile(raw.from, call.name, noNames, nested) === "") raw.meant = meant;
    else if (isBareCall(language, call)) raw.bare = true;
    rawCalls.push(raw);
  }

  // `// implements XSPEC-NNN` / `/* implements SPEC-NNN */` — a file-level
  // declaration that this module implements a spec. Attached to the Module
  // (not the enclosing function): the convention annotates whole files.
  const moduleSpecs = new Set<string>();
  for (const text of collectComments(tree.rootNode)) {
    for (const specId of extractImplementsSpecs(text)) moduleSpecs.add(specId);
  }

  // Emit a stub Spec node (empty properties — never clobbers title/status/
  // confidence a later `index --docs` pass MERGEs onto the same id) so the
  // IMPLEMENTS edge's target always exists, then the Module→Spec edge itself.
  const implementsEdges: GraphEdge[] = [];
  for (const specId of moduleSpecs) {
    nodes.push({ label: "Spec", id: specId, properties: { origin: "annotated" } });
    implementsEdges.push({
      label: "IMPLEMENTS",
      fromLabel: "Module",
      from: moduleId,
      toLabel: "Spec",
      to: specId,
    });
  }

  const importBindings = extractImportBindings(language, tree.rootNode);
  const bare = METHODS_NEED_RECEIVER.has(language) ? new Set(rawCalls.filter((c) => c.receiver === undefined).map((c) => c.callee)) : new Set<string>();
  const taken = bare.size > 0 ? [...takenNames(tree.rootNode, source)].filter((name) => bare.has(name)) : [];

  return { nodes, defines, implementsEdges, rawCalls, classes: reading.classes, classNames: reading.classNames, exportRefs: reading.exportRefs, exports: reading.exports, script: isScript(language, tree.rootNode, source), ...(defaultExport !== undefined ? { defaultExport } : {}), orphanCalls, rawImports, importBindings, dottedImports: dottedImportsOf(language, tree.rootNode), names, nested, privateFunctions: hidden, loads: importFamilyOf(language) === "ecmascript" ? loadedModules(source) : [], taken, errorNodes, errorExtent, sourceExtent: source.length, signatures, functionExtents, sameNamed: several.names };
}

/**
 * Resolve a bare callee name inside ONE file: a function declared in the caller itself, or in a
 * function enclosing it, comes first (the innermost scope wins - lexical shadowing); then the
 * file's other functions by bare name. `""` when the file has none.
 *
 * Scope is read from the ids, which are `<file>#<outer>.<inner>.<name>`: a nested function is
 * visible from a caller whose id is its enclosing scope or lies below it.
 */
export function resolveInFile(
  from: string,
  callee: string,
  names: ReadonlyMap<string, string>,
  nested: ReadonlyArray<readonly [string, string]>,
): string {
  let best = "";
  let bestDepth = -1;
  for (const [name, id] of nested) {
    if (name !== callee) continue;
    const scope = id.slice(0, id.length - name.length - 1); // `<file>#<outer>...` the enclosing scope
    if ((from === scope || from.startsWith(`${scope}.`)) && scope.length > bestDepth) {
      best = id;
      bestDepth = scope.length;
    }
  }
  return best || names.get(callee) || "";
}

/** What the by-name part of the resolution is given to choose from. */
interface NameIndex {
  classes: ClassIndex;
  /** The file's own functions by bare name, its functions inside functions, all its function ids. */
  names: ReadonlyMap<string, string>;
  nested: ReadonlyArray<readonly [string, string]>;
  fnIds: ReadonlySet<string>;
}

/** Where a call goes as far as its own file and its receiver's class can say; see {@link resolveCall}. */
type CallTarget =
  /** This function. `local` when the file's own names led there, not the class. */
  | { kind: "link"; to: string; tier: CallResolutionTier; local: boolean }
  /** No function is known to be meant, and no other function of the name may be taken for it. */
  | { kind: "none"; why: NoLinkReason }
  /** Several methods of the file carry the name; only an import that names one (`util.render()`) may pick. */
  | { kind: "several" }
  /** Not in this file. */
  | { kind: "elsewhere" };

/**
 * Resolve one call inside its file: by the class of its receiver ({@link ClassIndex.resolve}), and by bare name where
 * the receiver leaves that open. A call without a receiver goes by name.
 */
function resolveCall(ix: NameIndex, f: FileFacts, from: string, callee: string, receiver: string | undefined, receiverType: string | undefined): CallTarget {
  const local = resolveInFile(from, callee, ix.names, ix.nested);
  let weak = false;
  if (receiver !== undefined) {
    const outcome = ix.classes.resolve(f, callee, receiver, receiverType, receiver === SUPER_RECEIVER);
    if (outcome.kind === "link") return { kind: "link", to: outcome.to, tier: outcome.weak ? "method-name-only" : outcome.file === f ? "same-file" : "import", local: false };
    if (outcome.kind === "none") return outcome;
    if (outcome.notHere) return { kind: "elsewhere" };
    // the file's own function of the name is not the method of the class a guard names
    if (outcome.narrowed && local && !outcome.narrowed.to.includes(local)) return { kind: "none", why: outcome.narrowed.why };
    // what is no class's own can be a function that is no method (`{ x() {}, go() { this.x() } }`), however many methods there are
    const isFunction = outcome.noClass === true && local !== undefined && !ix.classes.isMethod(local);
    if (!isFunction && ix.classes.methodsNamed(f, callee) >= 2) return { kind: "several" };
    weak = outcome.weak === true || (outcome.noClass === true && !isFunction);
  }
  return local ? { kind: "link", to: local, tier: weak ? "method-name-only" : "same-file", local: true } : { kind: "elsewhere" };
}

/**
 * Turn resolved (from → to) call records into aggregated CALLS edges
 * (call_count per pair, self-recursion dropped). Each pair is stamped with
 * `CALLS_CONFIDENCE[tier]` (XSPEC-333 R3 OQ-4) — if the same (from, to) pair
 * is somehow reached via call sites of differing tiers (not expected in
 * practice: a given caller-file + callee-name combination resolves the same
 * way at every call site within one `collectExtraction`/`extractProject`
 * run, since the same-file map is checked first and is stable per file),
 * the LOWER-confidence tier wins, so an aggregated edge never overstates its
 * own reliability based on only its best call site.
 */
function buildCallEdges(resolved: Array<{ from: string; to: string; tier: CallResolutionTier; count?: number }>): GraphEdge[] {
  const counts = new Map<string, { from: string; to: string; count: number; tier: CallResolutionTier }>();
  for (const { from, to, tier, count: weight = 1 } of resolved) {
    if (!to || to === from) continue;
    const key = `${from} ${to}`;
    const existing = counts.get(key);
    if (existing) {
      existing.count += weight;
      if (CALLS_CONFIDENCE[tier] < CALLS_CONFIDENCE[existing.tier]) existing.tier = tier;
    } else {
      counts.set(key, { from, to, count: weight, tier });
    }
  }
  return [...counts.values()].map(({ from, to, count, tier }) => ({
    label: "CALLS",
    fromLabel: "Function",
    from,
    toLabel: "Function",
    to,
    properties: { call_count: count, confidence: CALLS_CONFIDENCE[tier], provider: PROVIDER },
  }));
}

/**
 * Extract a {@link GraphFragment} from a single source file (CALLS resolved
 * within this file only). Stable Phase 2 API.
 *
 * @throws if the source cannot be parsed into a syntax tree.
 */
export function extractCodeGraph(source: string, opts: ExtractOptions): GraphFragment {
  const extraction = collectExtraction(source, opts);
  const { nodes, defines, implementsEdges, rawCalls, names, nested } = extraction;
  // Single-file extraction only ever resolves against this file's own name
  // map — every resolution here is by construction "same-file" (XSPEC-333
  // R3 OQ-4's higher-confidence tier; see CALLS_CONFIDENCE's module doc).
  // The receiver rules of `resolveFacts` apply here too ({@link resolveCall}): a method called on a literal is the
  // language's own, and a method the receiver's class does not settle is not picked among several of one file.
  const moduleId = toPosixPath(opts.idPath ?? opts.filePath);
  const language = opts.language ?? detectLanguage(toPosixPath(opts.filePath))!;
  const facts = factsOf(extraction, language, {} as FileParseHealth, moduleId); // the resolution never reads the health record
  const index: NameIndex = { classes: new ClassIndex(buildImportIndex([facts])), names, nested, fnIds: new Set(facts.fnIds) };
  const resolved: Array<{ from: string; to: string; tier: CallResolutionTier }> = [];
  for (const c of rawCalls) {
    if (c.receiver === LITERAL_RECEIVER) continue;
    if (c.meant !== undefined) {
      if (c.meant !== null) resolved.push({ from: c.from, to: c.meant, tier: "same-file" });
      continue;
    }
    const target = resolveCall(index, facts, c.from, c.callee, c.receiver, c.receiverType);
    if (target.kind === "link") resolved.push({ from: c.from, to: target.to, tier: target.tier });
  }
  return { nodes, edges: [...defines, ...buildCallEdges(resolved), ...implementsEdges] };
}

/** A TypeScript / JavaScript file that is no module: what it declares is global. */
function isScript(language: SupportedLanguage, root: Parser.SyntaxNode, source: string): boolean {
  if (importFamilyOf(language) !== "ecmascript" || /\b(module\.)?exports\b|\brequire\s*\(/.test(source)) return false;
  return !/\b(import|export)\b/.test(source) || !root.namedChildren.some((n) => n.type === "import_statement" || n.type === "export_statement");
}

/** Stats for a cross-file extraction. */
export interface ProjectExtraction {
  fragment: GraphFragment;
  files: number;
  functions: number;
  classes: number;
  calls: number;
  /** IMPLEMENTS edges (Module → Spec) from `// implements` comments. */
  implements: number;
  /**
   * IMPORTS edges (Module → Module) resolved from `#include`/`source`/`.`
   * (XSPEC-414 R2/R4). Only C and Bash's tag queries currently capture
   * `@reference.import` — every other language contributes zero. A target
   * that does not resolve to any file in THIS batch (a system header, an
   * external dependency, an ambiguous basename match) is silently dropped,
   * same precision-over-recall policy as CALLS resolution; there is no
   * separate ambiguous/unresolved counter for imports (a much rarer,
   * lower-stakes edge than CALLS, not worth a second pair of counters yet).
   */
  imports: number;
  /** Calls whose callee name matched >1 function across the repo (skipped). */
  ambiguous: number;
  /** Calls whose callee name matched no known function (skipped). */
  unresolved: number;
  /** The skipped call sites that a function of the project could be the callee of, by name (see {@link DroppedCalls}). */
  droppedCalls: DroppedCalls;
  /**
   * The call sites on a receiver that were left without an edge although a function of the name may exist, because
   * something says that it is not meant ({@link NoLinkReason}), counted by what says so.
   */
  notLinked: Partial<Record<NoLinkReason, number>>;
  /** Per-file raw parse-health, one entry per input file (XSPEC-334 R1b). */
  parseHealth: FileParseHealth[];
  /** Languages skipped for want of a grammar (XSPEC-365 R2). Empty is normal. */
  skippedLanguages: SkippedLanguage[];
  /**
   * Files whose extension is not recognized at all (XSPEC-414 R1). These are
   * skipped — NOT parsed as JavaScript, which is what happened before this
   * field existed. Empty is normal.
   */
  skippedUnrecognized: SkippedUnrecognizedExtension[];
}

/**
 * Extract a {@link GraphFragment} from a whole repository, resolving CALLS
 * **across files**.
 *
 * Resolution policy per call (caller invokes a name): a same-file definition
 * wins (lexical shadowing); otherwise a globally unique definition of that
 * name; otherwise the call is dropped and counted as ambiguous/unresolved
 * (precision over recall).
 *
 * Per-file fault tolerance (XSPEC-334 R1a): each file's `collectExtraction`
 * runs in its own try/catch. A file that throws (rare — tree-sitter recovers
 * from malformed source without throwing; this catches genuine failures like
 * an unreadable-encoding edge case) is recorded as `failed` in `parseHealth`
 * and skipped, and every OTHER file is still indexed — a single bad file no
 * longer aborts the whole index run (which is what happened before: the old
 * `files.map(collectExtraction)` let one throw propagate out of the batch).
 *
 * `opts.root`: see {@link DetailedExtractOptions.root}.
 */
export function extractProject(files: ProjectFile[], opts: { root?: string } = {}): ProjectExtraction {
  const { facts: _facts, freshPaths: _fresh, parsed: _parsed, reused: _reused, ...extraction } = extractProjectDetailed(files, opts);
  return extraction;
}

/**
 * What the cross-file resolution needs to know about one parsed file — and
 * nothing else (XSPEC-508 R6).
 *
 * Resolving CALLS/IMPORTS across files only reads each file's own function
 * names, its unresolved call records and its unresolved import targets. Those
 * are small and serializable, so an incremental `egr index` can keep them for
 * the files it does not re-parse and still run the SAME resolution over the
 * whole project. That is what makes "a file nobody touched, whose call now
 * resolves differently because another file changed" come out right: the
 * resolution is redone for everyone, only the parsing is skipped.
 */
export interface FileFacts {
  /**
   * POSIX path relative to the index root. Relative `#include`/`source` targets resolve against
   * it, and the incremental state is keyed by it.
   */
  path: string;
  /**
   * The Module id (and the id prefix of every node below) when it is not `path` — a file whose
   * relative path another root of the same graph holds carries a root-qualified id (XSPEC-508 R6,
   * `root-ids.ts`). Absent means `path`; read it through {@link moduleIdOf}.
   */
  moduleId?: string;
  language: SupportedLanguage;
  /** sha256 of the source text, when the caller asked for hashes. */
  hash?: string;
  /** Function node ids. Duplicates are kept: they are counted (C# overloads share an id). */
  fnIds: string[];
  classIds: string[];
  /** Spec ids this file declares with `// implements`. */
  specIds: string[];
  /** Bare function name → id (last definition wins), as {@link Extraction.names}. */
  names: Array<[string, string]>;
  /** Functions declared inside another function, as {@link Extraction.nested}. Absent in state an older egr wrote. */
  nested?: Array<[string, string]>;
  /** {@link Extraction.privateFunctions}. Absent when there is none. */
  privateFunctions?: PrivateFunction[];
  /** {@link Extraction.loads}. Absent when there is none. */
  loads?: string[];
  /** {@link Extraction.taken}. Absent when there is none. */
  taken?: string[];
  /**
   * Unresolved calls aggregated per (caller id, callee name, receiver, receiver's class):
   * `[from, callee, how many call sites, receiver?, class?]`.
   * The receiver is absent for a bare call and in state an older egr wrote; see {@link RawCall.receiver}.
   */
  calls: CallFact[];
  /** The calls {@link RawCall.meant} settles: `[from, callee, the function or null, how many call sites]`. Absent when there is none. */
  settled?: Array<[string, string, string | null, number]>;
  /** {@link Extraction.sameNamed}. Absent when there is none. */
  sameNamed?: SameNamedGroup[];
  /** The calls of {@link calls} that are {@link RawCall.bare}: `[from, callee, how many call sites]`, not in `calls`. Absent when there is none. */
  bareCalls?: Array<[string, string, number]>;
  /** {@link Extraction.classes}. Absent when the file has none. */
  classes?: ClassFact[];
  /** {@link Extraction.classNames}. Absent when there is none. */
  classNames?: Array<[string, string]>;
  /** {@link Extraction.script}, for a file that has classes. */
  script?: true;
  /** {@link Extraction.defaultExport}. */
  defaultExport?: string;
  /** {@link Extraction.exportRefs}. Absent when there is none. */
  exportRefs?: Array<[string, string]>;
  /** {@link Extraction.exports}. Absent when there is none. */
  exports?: string[];
  /**
   * Callee names of call sites with no enclosing function, with how many sites each: `[callee, count]` (see
   * {@link Extraction.orphanCalls}). Absent when there are none, and in state an older egr wrote (which the state
   * version refuses, so it is never read as "none").
   */
  orphanCalls?: Array<[string, number]>;
  /** What the file imports, as names (decision 736A). Absent when it imports nothing a binding can describe, and in state an older egr wrote. */
  bindings?: ImportBinding[];
  /** Python: the dotted names of `import a.b` statements. Read by the import evidence only, never by the resolution. */
  dottedImports?: string[];
  /** Cleaned `#include`/`source` targets, unresolved. */
  imports: string[];
  /** The parse-health record this file contributes to the manifest. */
  health: FileParseHealth;
}

/** One entry of {@link FileFacts.calls}. */
export type CallFact = [string, string, number] | [string, string, number, string] | [string, string, number, string, string];

/** The Module id a file's facts describe: its `moduleId`, else its relative `path`. */
export function moduleIdOf(f: Pick<FileFacts, "path" | "moduleId">): string {
  return f.moduleId ?? f.path;
}

/** Reduce a per-file {@link Extraction} to the {@link FileFacts} resolution needs. */
export function factsOf(ex: Extraction, language: SupportedLanguage, health: FileParseHealth, path: string, hash?: string, moduleId?: string): FileFacts {
  const callCounts = new Map<string, CallFact>();
  const settled = new Map<string, [string, string, string | null, number]>();
  const bare = new Map<string, [string, string, number]>();
  for (const c of ex.rawCalls) {
    if (c.meant !== undefined) {
      const key = `${c.from}\u0000${c.callee}\u0000${c.meant ?? ""}`;
      const hit = settled.get(key);
      if (hit) hit[3] += 1;
      else settled.set(key, [c.from, c.callee, c.meant, 1]);
      continue;
    }
    if (c.bare) {
      const hit = bare.get(`${c.from}\u0000${c.callee}`);
      if (hit) hit[2] += 1;
      else bare.set(`${c.from}\u0000${c.callee}`, [c.from, c.callee, 1]);
      continue;
    }
    const key = `${c.from}\u0000${c.callee}\u0000${c.receiver === undefined ? "" : `.${c.receiver}`}\u0000${c.receiverType ?? ""}`;
    const hit = callCounts.get(key);
    if (hit) hit[2] += 1;
    else if (c.receiver === undefined) callCounts.set(key, [c.from, c.callee, 1]);
    else if (c.receiverType === undefined) callCounts.set(key, [c.from, c.callee, 1, c.receiver]);
    else callCounts.set(key, [c.from, c.callee, 1, c.receiver, c.receiverType]);
  }
  const orphanCounts = new Map<string, number>();
  for (const name of ex.orphanCalls) orphanCounts.set(name, (orphanCounts.get(name) ?? 0) + 1);
  return {
    path,
    ...(moduleId !== undefined && moduleId !== path ? { moduleId } : {}),
    language,
    ...(hash !== undefined ? { hash } : {}),
    fnIds: ex.nodes.filter((n) => n.label === "Function").map((n) => n.id),
    classIds: ex.nodes.filter((n) => n.label === "Class").map((n) => n.id),
    specIds: ex.implementsEdges.map((e) => e.to),
    names: [...ex.names.entries()],
    ...(ex.nested.length > 0 ? { nested: ex.nested } : {}),
    ...(ex.privateFunctions.length > 0 ? { privateFunctions: ex.privateFunctions } : {}),
    ...(ex.loads.length > 0 ? { loads: ex.loads } : {}),
    ...(ex.taken.length > 0 ? { taken: ex.taken } : {}),
    calls: [...callCounts.values()],
    ...(settled.size > 0 ? { settled: [...settled.values()] } : {}),
    ...(ex.sameNamed.length > 0 ? { sameNamed: ex.sameNamed } : {}),
    ...(bare.size > 0 ? { bareCalls: [...bare.values()] } : {}),
    ...(ex.classes.length > 0 ? { classes: ex.classes } : {}),
    ...(ex.classNames.length > 0 ? { classNames: ex.classNames } : {}),
    ...(ex.script && ex.classes.length > 0 ? { script: true as const } : {}),
    ...(ex.defaultExport !== undefined ? { defaultExport: ex.defaultExport } : {}),
    ...(ex.exportRefs.length > 0 ? { exportRefs: ex.exportRefs } : {}),
    ...(ex.exports.length > 0 ? { exports: ex.exports } : {}),
    ...(orphanCounts.size > 0 ? { orphanCalls: [...orphanCounts] } : {}),
    ...(ex.importBindings.length > 0 ? { bindings: ex.importBindings } : {}),
    ...(ex.dottedImports.length > 0 ? { dottedImports: ex.dottedImports } : {}),
    imports: ex.rawImports.map((i) => i.target),
    health,
  };
}

/** The cross-file edges {@link resolveFacts} derives. */
export interface ResolvedEdges {
  calls: GraphEdge[];
  imports: GraphEdge[];
  /** Call sites (not edges) skipped because the callee name matched >1 function and the caller's imports did not pick one. */
  ambiguous: number;
  /**
   * Call sites skipped because the callee name matched no function, or because the call is known to reach no function
   * of the project: a method called on a literal, or a name the file imports from outside the project.
   */
  unresolved: number;
  /** The call sites no edge stands for, by callee name — see {@link DroppedCalls}. */
  dropped: DroppedCalls;
  /** The call sites that no function of the name may be taken for, by what says so. */
  notLinked: Partial<Record<NoLinkReason, number>>;
}

/**
 * The call sites of a project that the graph holds NO edge for, keyed by the callee's name, for the names that some
 * function of the project carries (a call to a name nothing in the project defines cannot reach a project function, so
 * it is not kept). Two kinds, and only these two, because they are the ones where a project function IS the callee
 * and the graph still has no edge to it:
 *
 *  - `ambiguous`: the call sites skipped because several functions carry the name and the caller's imports did not
 *    pick one (`r.ServeHTTP(w, req)` with two `ServeHTTP` in the project), and the calls ON a receiver that were linked to
 *    the caller's own file's function of that name while other functions of the project carry it too (the receiver's
 *    type is not known, so the other definitions may be the callee, and no edge says so). The count is call sites.
 *  - `topLevel`: the call sites with no enclosing function (a package-level `var x = New()`, the func literal inside
 *    it, module-level code), which have no caller node to draw an edge from.
 *
 * `linked` says how many of the `ambiguous` ones do have an edge, to their own file's function (absent for none, and in
 * what an older egr wrote).
 *
 * `egr affected-tests` reads it (through the parse manifest) to tell that a function it reaches is also called from a
 * place the call graph cannot see, and `egr callers` to say how many call sites of the name are not in its list; a name
 * absent from it has no such call site.
 */
export type DroppedCalls = Record<string, { ambiguous?: number; topLevel?: number; linked?: number }>;

/**
 * Resolve CALLS and IMPORTS across files from {@link FileFacts} alone — the
 * second half of {@link extractProject}, unchanged in policy:
 *
 *  - a method called on a literal is dropped (the language's own method),
 *  - a call on a receiver goes to the method of the receiver's class or of what it extends, where the source tells
 *    the class ({@link ClassIndex}); a class that is known but gives no sure answer drops the call; where the source
 *    says nothing and the caller's file has two or more class methods of the name, it is dropped as ambiguous unless
 *    an import names one,
 *  - a call the file's imports place outside the project (`from urllib.parse import urlencode`, `import json` +
 *    `json.dumps()`) is dropped (`isImportedFromOutside`), unless a bare call names a function the file itself defines,
 *  - in C#, Java, PHP and Ruby, a call of a name that several methods of its file have goes to the one the file says
 *    (`same-named.ts`), else it is dropped as ambiguous,
 *  - a call resolves to a same-file definition first (lexical shadowing),
 *  - else to the one definition of that name in the whole batch (`method-name-only` when only a method name on an
 *    unknown receiver matched), unless the languages rule it out (`reach.ts`: another language, or a function private to
 *    its own module) — then the call is dropped as unresolved,
 *  - else, when several definitions carry the name, to the one the caller's imports name
 *    (`import-resolve.ts`: only ever one of those candidates, never a guess),
 *  - else it is dropped (ambiguous / unresolved: precision over recall).
 *
 * Pure: the same facts always give the same edges, in the same order. The
 * incremental index relies on that — it resolves the facts of the PREVIOUS run
 * and of THIS run and writes only the difference. For the same reason both have to be given the same `root`
 * ({@link DetailedExtractOptions.root}).
 */
export function resolveFacts(facts: readonly FileFacts[], root?: string): ResolvedEdges {
  const localByFile = new Map<string, Map<string, string>>();
  const nestedByFile = new Map<string, Array<[string, string]>>();
  const globalIndex = new Map<string, Set<string>>();
  for (const f of facts) {
    // Key by the POSIX-normalized path: the call records below carry the same
    // normalized path (XSPEC-333), so a raw Windows `src\a.ts` key would never
    // match and every same-file resolution would be demoted or dropped.
    const names = new Map(f.names);
    localByFile.set(f.path, names);
    if (f.nested?.length) nestedByFile.set(f.path, f.nested);
    for (const [name, id] of names) {
      let ids = globalIndex.get(name);
      if (!ids) {
        ids = new Set();
        globalIndex.set(name, ids);
      }
      ids.add(id);
    }
  }

  const importIndex = buildImportIndex(facts, root);
  const classes = new ClassIndex(importIndex);
  // `f.names` keeps one definition per name, the file's last. Where several classes of a file have a method of the
  // name, a call from ANOTHER file would find that one alone and take it for the only one in the project: all of
  // them are candidates, so such a call is ambiguous unless its imports or the receiver's class say which.
  for (const f of facts) {
    if (importFamilyOf(f.language) === undefined) continue;
    for (const [name, ids] of classes.sharedMethods(f)) for (const id of ids) globalIndex.get(name)?.add(id);
  }
  // The same for the languages whose classes are not read (`same-named.ts`).
  for (const f of facts) for (const [name, ids] of f.sameNamed ?? []) for (const id of ids) globalIndex.get(name)?.add(id);
  // Where the functions of a name are all in one file and one of them is in no class, a call with nothing before the name means that one.
  const freeAlone = new Map<string, string>();
  for (const f of facts) for (const [name, ids, free] of f.sameNamed ?? []) if (free !== undefined && globalIndex.get(name)?.size === ids.length) freeAlone.set(name, free);
  const resolved: Array<{ from: string; to: string; tier: CallResolutionTier; count: number }> = [];
  const definedIn = new Map<string, FileFacts>();
  const privacy = new Map<string, number>();
  for (const f of facts) {
    for (const id of f.fnIds) definedIn.set(id, f);
    for (const [id, flags] of f.privateFunctions ?? []) privacy.set(id, flags);
  }
  let ambiguous = 0;
  let unresolved = 0;
  const notLinked: ResolvedEdges["notLinked"] = {};
  // a Map: `toString` and `constructor` are names of every object
  const dropped = new Map<string, DroppedCalls[string]>();
  const drop = (name: string, kind: "ambiguous" | "topLevel" | "linked", count: number): void => {
    const entry = dropped.get(name) ?? {};
    entry[kind] = (entry[kind] ?? 0) + count;
    dropped.set(name, entry);
  };
  for (const f of facts) {
    const moduleId = moduleIdOf(f);
    const nested = nestedByFile.get(f.path) ?? [];
    const index: NameIndex = { classes, names: localByFile.get(f.path) ?? new Map(), nested, fnIds: importIndex.fnIds.get(f)! };
    const calls: readonly CallFact[] = f.bareCalls ? [...f.calls, ...f.bareCalls] : f.calls;
    for (const [at, [from, callee, count, receiver, receiverType]] of calls.entries()) {
      // A method called on a literal (`"".join()`, `b"".decode()`) is the language's own, never a project function.
      if (receiver === LITERAL_RECEIVER) {
        unresolved += count;
        continue;
      }
      // A variable of the file is not the module an import of the same name brings in.
      const imported = receiver === undefined || receiverType === undefined ? receiver : DECLARED_UNKNOWN;
      // The file's imports say the callee comes from outside the project (`from urllib.parse import urlencode`,
      // `import json` + `json.dumps()`): a project function that happens to carry the name is not it.
      const outside = isImportedFromOutside(importIndex, f, imported, callee);
      // The class of the receiver first, before any match by name alone; then the file's own names.
      const target = resolveCall(index, f, from, callee, receiver, outside && receiver !== undefined ? DECLARED_UNKNOWN : receiverType);
      if (target.kind === "none") {
        // An object of `ctypes.CDLL` is of no class of the project, and its functions can be the project's own.
        if (f.language === "python" && isLoadedLibrary(receiverType)) {
          const loadable = [...(globalIndex.get(callee) ?? [])].filter((id) => LOADABLE.has(definedIn.get(id)!.language) && !classes.isMethod(id));
          if (loadable.length === 1) {
            resolved.push({ from, to: loadable[0]!, tier: "method-name-only", count });
            continue;
          }
        }
        notLinked[target.why] = (notLinked[target.why] ?? 0) + count;
        // `droppedCalls` keeps it where some function of the project has the name: that function may be the one
        if (outside || (!globalIndex.has(callee) && classes.methodsNamed(f, callee) === 0)) unresolved += count;
        else {
          ambiguous += count;
          drop(callee, "ambiguous", count);
        }
        continue;
      }
      if (target.kind === "several" && !outside) {
        // Several methods of this file carry the name: only an import that names one (`util.render()`) may pick.
        const viaImport = resolveByImport(importIndex, f, imported, callee, globalIndex.get(callee) ?? new Set());
        if (viaImport) resolved.push({ from, to: viaImport, tier: "import", count });
        else {
          ambiguous += count;
          drop(callee, "ambiguous", count);
        }
        continue;
      }
      if (target.kind === "link" && !target.local) {
        resolved.push({ from, to: target.to, tier: target.tier, count });
        continue;
      }
      if (target.kind === "link") {
        // Same file first: a function declared in the caller (or a function around it), then the file's own names.
        // A bare call to a function the file itself defines at the top level (or inside the caller) shadows an
        // import of the same name; a module-qualified call to an outside module, or a bare call that only matches a
        // method of some class of this file, does not reach this file's definition.
        const lexical = receiver === undefined && (target.to === `${moduleId}#${callee}` || nested.some(([, id]) => id === target.to));
        if (outside && !lexical) {
          unresolved += count;
          continue;
        }
        // Lexical shadowing: this caller's own file defines the name (XSPEC-333 R3 OQ-4: same-file tier).
        resolved.push({ from, to: target.to, tier: target.tier, count });
        // A call ON something (`a.Run()`) that lands on this file's `Run` while other functions of the project carry the
        // name too: nothing says the receiver is of this file's type, so the call may have meant one of the others, and
        // no edge to those exists (a test file with its own fake `Run` that calls the real `a.Run()`).
        if (receiver !== undefined && (globalIndex.get(callee)?.size ?? 0) > 1) {
          drop(callee, "ambiguous", count);
          drop(callee, "linked", count);
        }
        continue;
      }
      if (outside) {
        unresolved += count;
        continue;
      }
      const ids = globalIndex.get(callee);
      if (!ids || ids.size === 0) {
        unresolved += count;
      } else if (ids.size === 1) {
        // No local match, so this unique project-wide name is defined in some OTHER file: the weaker
        // cross-file tier (see CALLS_CONFIDENCE's module doc). A call ON something (`x.name()`) is weaker still unless
        // the caller's imports say what `x` is: only the method name matched.
        const only = [...ids][0]!;
        const target = definedIn.get(only)!;
        const impossible = cannotBeMeant(importIndex, f, target, only, callee, receiver, privacy.get(only) ?? 0, classes.isMethod(only));
        // Not this function, whatever the name says: a call that reaches no function of the project.
        if (impossible) {
          unresolved += count;
          continue;
        }
        const tier: CallResolutionTier =
          receiver === undefined ? "cross-file-unique" : resolveByImport(importIndex, f, imported, callee, ids) === only ? "import" : "method-name-only";
        resolved.push({ from, to: only, tier, count });
      } else {
        // Several definitions carry this name and none is in the caller's file: the caller's imports may name one.
        const viaImport = resolveByImport(importIndex, f, imported, callee, ids);
        const free = at >= f.calls.length ? freeAlone.get(callee) : undefined;
        const only = free !== undefined && definedIn.get(free)!.language === f.language ? free : undefined;
        if (viaImport) resolved.push({ from, to: viaImport, tier: "import", count });
        else if (only !== undefined) resolved.push({ from, to: only, tier: "cross-file-unique", count });
        else {
          ambiguous += count;
          drop(callee, "ambiguous", count);
        }
      }
    }
    for (const [from, callee, to, count] of f.settled ?? []) {
      if (to !== null) resolved.push({ from, to, tier: "same-file", count });
      else {
        ambiguous += count;
        drop(callee, "ambiguous", count);
      }
    }
    // Call sites with no enclosing function have no caller node: no edge, whatever the name resolves to.
    for (const [callee, count] of f.orphanCalls ?? []) if (globalIndex.has(callee)) drop(callee, "topLevel", count);
  }
  const calls = buildCallEdges(resolved);

  // -- module relationships: #include / source / . (XSPEC-414 R2/R4) --------
  // Same-directory-relative match first, else a globally-unique basename match, else dropped.
  // Resolution reads RELATIVE paths (an `#include "x.h"` is relative to the including file's
  // directory); the edges it writes name Module IDS, which differ for a root-qualified file.
  const idOfPath = new Map(facts.map((f) => [f.path, moduleIdOf(f)] as const));
  const pathSet = new Set(facts.map((f) => f.path));
  const basenameIndex = new Map<string, Set<string>>();
  for (const path of pathSet) {
    const base = posix.basename(path);
    let ids = basenameIndex.get(base);
    if (!ids) {
      ids = new Set();
      basenameIndex.set(base, ids);
    }
    ids.add(path);
  }
  const importEdgeKeys = new Set<string>();
  const imports: GraphEdge[] = [];
  for (const f of facts) {
    for (const target of f.imports) {
      if (!target) continue;
      const file = f.path;
      const candidate = posix.normalize(posix.join(posix.dirname(file), target));
      let resolvedPath: string | null = pathSet.has(candidate) ? candidate : null;
      if (!resolvedPath) {
        const matches = basenameIndex.get(posix.basename(target));
        if (matches && matches.size === 1) resolvedPath = [...matches][0]!;
      }
      if (!resolvedPath || resolvedPath === file) continue;
      const key = `${file} ${resolvedPath}`;
      if (importEdgeKeys.has(key)) continue;
      importEdgeKeys.add(key);
      imports.push({ label: "IMPORTS", fromLabel: "Module", from: idOfPath.get(file)!, toLabel: "Module", to: idOfPath.get(resolvedPath)! });
    }
  }
  return { calls, imports, ambiguous, unresolved, dropped: Object.fromEntries(dropped), notLinked };
}

/** What {@link extractProjectDetailed} returns beyond a {@link ProjectExtraction}. */
export interface DetailedProjectExtraction extends ProjectExtraction {
  /** One entry per successfully parsed (or reused) file, in input order. */
  facts: FileFacts[];
  /** Paths whose source was parsed in THIS call (not taken from `reuse`). */
  freshPaths: Set<string>;
  /** How many files this call parsed. */
  parsed: number;
  /** How many files this call took from `reuse` instead of parsing. */
  reused: number;
}

/** Options for {@link extractProjectDetailed}. */
export interface DetailedExtractOptions {
  /**
   * The absolute path of the directory the files' paths are relative to. Only its last names are read, and only when it is
   * itself a Python package: `from pkg.base import Base` then names `base.py` of an index of `.../pkg`.
   */
  root?: string;
  /** Hash every file's source into `FileFacts.hash`. Implied by `reuse`, which hashes the files it asks about. */
  hash?: boolean;
  /**
   * Return the facts of a file that does not need parsing again, or `undefined`
   * to parse it. Called after the file's language is decided (so an `.h` file
   * whose C/C++ reading flipped is a miss), and only for files with a usable
   * grammar. With `reuse` given, `fragment.nodes`/`DEFINES`/`IMPLEMENTS` hold
   * only the files parsed in this call; `CALLS`/`IMPORTS` are always resolved
   * over every file.
   */
  reuse?: (file: ProjectFile, language: SupportedLanguage, hash: () => string) => FileFacts | undefined;
}

/** sha256 of a source text (hex). */
export function hashSource(source: string): string {
  return createHash("sha256").update(source).digest("hex");
}

/** The id path a file's nodes get: its root-qualified `id` when it has one, else its relative path. */
const idOf = (f: ProjectFile): string => toPosixPath(f.id ?? f.path);

/** {@link extractProject} plus what an incremental index needs: the per-file facts and which files were really parsed. */
export function extractProjectDetailed(files: ProjectFile[], opts: DetailedExtractOptions = {}): DetailedProjectExtraction {
  const parseHealth: FileParseHealth[] = [];
  const wantHash = opts.hash === true || opts.reuse !== undefined;
  const facts: FileFacts[] = [];
  const freshPaths = new Set<string>();
  let reused = 0;
  // `extractions` and `okFiles` are kept parallel (same length/order): files
  // that threw are recorded in parseHealth and excluded from BOTH, so the
  // cross-file resolution below only ever sees successfully-parsed files.
  const extractions: Extraction[] = [];
  const okFiles: ProjectFile[] = [];
  // Languages whose grammar isn't available here (XSPEC-365 R2), tallied per
  // language rather than per file. Checked before the try/catch below on
  // purpose: an unavailable grammar is not a parse failure, and letting it
  // fall into that catch would file every .dart file as a blindspot in the
  // source — sending the reader to inspect code when the actual fix is a
  // toolchain. See SkippedLanguage's doc comment.
  const skipped = new Map<SupportedLanguage, SkippedLanguage>();
  // Extensions `detectLanguage` doesn't recognize at all (XSPEC-414 R1),
  // tallied per extension. Checked first, before the grammar-availability
  // check below: an unrecognized extension isn't a "known language, missing
  // grammar" situation (SkippedLanguage's territory) — there is no language
  // to look up a grammar for.
  const unrecognized = new Map<string, number>();
  // XSPEC-414 R2 OQ1: `.h` defaults to C++ in `detectLanguage` (see that
  // function's doc comment) because an isolated file has no way to know
  // what kind of project it belongs to. A whole-BATCH signal is available
  // here, though, and takes precedence: a `.h` file in a batch with NO
  // unambiguous C++ source (`.cpp`/`.cc`/`.cxx`/`.hpp`/`.hh` — deliberately
  // excluding `.h` itself, which is the ambiguous extension being decided)
  // is treated as C instead, matching the far more common "pure C project"
  // case while leaving a real C++ (or mixed) project's `.h` files exactly as
  // before ("既有 C++ 專案結果不變").
  //
  // This is a per-CALL heuristic, not a whole-repository one: `egr index
  // <dir>` hands every file under `<dir>` to ONE `extractProject` call, so a
  // CLI run sees the full batch OQ1 intends. MCP's `index_code` tool funnels
  // through this same function (`mcp/server.ts` → `indexProject` →
  // `extractProject`), so it gets the identical batch-aware behavior for
  // whatever files arrive in ONE tool call — but a caller that submits `.h`
  // files across SEPARATE `index_code` calls (e.g. one call per file) gives
  // each call its own, smaller batch: a call containing only a `.h` file
  // with no sibling C++ source in THAT call defaults to C even if a prior or
  // later call in the same session indexed real C++ sources. Documented, not
  // fixed: there is no "whole MCP session" batch boundary this function can
  // see or accumulate state across.
  const hasCppSource = files.some((f) => {
    const lower = f.path.toLowerCase();
    return (
      lower.endsWith(".cpp") ||
      lower.endsWith(".cc") ||
      lower.endsWith(".cxx") ||
      lower.endsWith(".hpp") ||
      lower.endsWith(".hh")
    );
  });
  for (const f of files) {
    const isAmbiguousHeader = !f.language && f.path.toLowerCase().endsWith(".h");
    const language = f.language ?? (isAmbiguousHeader ? (hasCppSource ? "cpp" : "c") : detectLanguage(f.path));
    if (!language) {
      const ext = extname(f.path).toLowerCase() || "(none)";
      unrecognized.set(ext, (unrecognized.get(ext) ?? 0) + 1);
      continue;
    }
    if (!isLanguageAvailable(language)) {
      const existing = skipped.get(language);
      // The directory of the file as its graph id names it, the space `indexHealth` compares in
      // (index-health.ts): a query whose result sits in one of these directories may be missing what
      // the skipped files hold. Distinct, in first-seen order.
      const skippedDir = posix.dirname(idOf(f)) === "." ? "" : posix.dirname(idOf(f));
      if (existing) {
        existing.files += 1;
        if (!existing.dirs!.includes(skippedDir)) existing.dirs!.push(skippedDir);
      } else {
        // `languageFor` is the one call that can hand us the load error's
        // details; it is memoized, so this costs nothing after the first file.
        let reason = "grammar unavailable";
        let pkg = "(unknown)";
        try {
          languageFor(language);
        } catch (err) {
          if (err instanceof GrammarUnavailableError) {
            reason = err.cause;
            pkg = err.grammarPackage;
          } else {
            reason = err instanceof Error ? err.message : String(err);
          }
        }
        skipped.set(language, {
          language,
          label: labelFor(language),
          package: pkg,
          reason,
          files: 1,
          dirs: [skippedDir],
        });
      }
      continue;
    }
    // Hashed lazily: a caller that trusts something other than the content (a git
    // diff) never pays for a file it does not look at, and a file that is both
    // looked at and then parsed is still hashed once.
    let hashed: string | undefined;
    const getHash = (): string => (hashed ??= hashSource(f.source));
    if (opts.reuse) {
      const hit = opts.reuse(f, language, getHash);
      if (hit) {
        facts.push(hit);
        okFiles.push(f);
        parseHealth.push(hit.health);
        reused += 1;
        continue;
      }
    }
    try {
      // Pass the already-resolved `language` explicitly (not `f.language`,
      // which is `undefined` for most files) — `collectExtraction` would
      // otherwise re-derive it via a bare `detectLanguage(f.path)` call with
      // no batch context, silently discarding the `.h` → C override computed
      // above for exactly the files that override was meant to change.
      const ex = collectExtraction(f.source, { filePath: f.path, language, ...(f.id !== undefined ? { idPath: f.id } : {}) });
      extractions.push(ex);
      okFiles.push(f);
      const health: FileParseHealth = {
        path: toPosixPath(f.path),
        ...(idOf(f) !== toPosixPath(f.path) ? { id: idOf(f) } : {}),
        language,
        errorNodes: ex.errorNodes,
        errorExtent: ex.errorExtent,
        sourceExtent: ex.sourceExtent,
        functions: ex.nodes.reduce((n, node) => n + (node.label === "Function" ? 1 : 0), 0),
        classes: ex.nodes.reduce((n, node) => n + (node.label === "Class" ? 1 : 0), 0),
        // Signatures only on a partial parse (R3a) — omitted on clean files to
        // keep the manifest lean.
        ...(ex.signatures.length > 0 ? { signatures: ex.signatures } : {}),
      };
      parseHealth.push(health);
      facts.push(factsOf(ex, language, health, toPosixPath(f.path), wantHash ? getHash() : undefined, idOf(f)));
      freshPaths.add(toPosixPath(f.path));
    } catch (err) {
      // `failed` is best-effort truncated (not source text by design, but
      // `err.message` comes from arbitrary downstream code — truncating caps a
      // pathological message and shrinks the surface for any accidental source
      // leak; see FileParseHealth.failed's doc). `f.source.length` is guarded
      // because a non-string source (the very thing that made parse throw) has
      // no `.length` number.
      const message = err instanceof Error ? err.message : String(err);
      parseHealth.push({
        path: toPosixPath(f.path),
        ...(idOf(f) !== toPosixPath(f.path) ? { id: idOf(f) } : {}),
        language,
        errorNodes: 0,
        errorExtent: 0,
        sourceExtent: typeof f.source === "string" ? f.source.length : 0,
        functions: 0,
        classes: 0,
        failed: message.slice(0, 200),
      });
    }
  }

  const nodes: GraphNode[] = [];
  const defines: GraphEdge[] = [];
  const implementsEdges: GraphEdge[] = [];
  for (const ex of extractions) {
    nodes.push(...ex.nodes);
    defines.push(...ex.defines);
    implementsEdges.push(...ex.implementsEdges);
  }

  // Cross-file CALLS / IMPORTS: one resolution over every file's facts, the
  // freshly parsed and (with `reuse`) the reused alike.
  const { calls, imports: importEdges, ambiguous, unresolved, dropped, notLinked } = resolveFacts(facts, opts.root);

  const fnCount = facts.reduce((n, f) => n + f.fnIds.length, 0);
  const classCount = facts.reduce((n, f) => n + f.classIds.length, 0);
  const implementsCount = facts.reduce((n, f) => n + f.specIds.length, 0);

  return {
    fragment: { nodes, edges: [...defines, ...calls, ...implementsEdges, ...importEdges] },
    // Files the engine actually looked at, which is `parseHealth.length` (one
    // entry per attempted file) rather than `files.length` (everything handed
    // in). The two are equal unless a language was skipped for want of a
    // grammar — and in that case reporting the input count would claim credit
    // for indexing files that were never opened. `skippedLanguages` carries
    // the difference.
    files: parseHealth.length,
    functions: fnCount,
    classes: classCount,
    calls: calls.length,
    implements: implementsCount,
    imports: importEdges.length,
    ambiguous,
    unresolved,
    droppedCalls: dropped,
    notLinked,
    parseHealth,
    skippedLanguages: [...skipped.values()],
    skippedUnrecognized: [...unrecognized.entries()].map(([ext, files]) => ({ ext, files })),
    facts,
    freshPaths,
    parsed: freshPaths.size,
    reused,
  };
}
