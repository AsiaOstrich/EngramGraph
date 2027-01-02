/**
 * EngramGraph MCP server.
 *
 * Exposes the graph-memory queries as MCP tools so any MCP-capable coding
 * assistant (Claude Code, Codex, Cursor, Windsurf, ...) can use EngramGraph as a
 * plug-and-play code + knowledge graph. A thin adapter over the existing,
 * tested query functions — zero LLM, deterministic.
 *
 * Tools: index_code, index_docs, call_chain, impact_analysis, ingest_feedback,
 * implementers, implemented_specs, related, blindspots, signatures, doctor,
 * refs_check, cochange, lint, explore, page_refs.
 *
 * ## A read-only server offers thirteen tools, not sixteen
 *
 * `index_code`, `index_docs` and `ingest_feedback` write to the graph, and the
 * stdio server never writes. 0.13.0-beta.4 listed them anyway and
 * answered each call with a refusal; an assistant reads `tools/list` and calls
 * what it finds, so the first thing it tried was a tool that could not work.
 * Now a read-only source (`GraphSource.readOnly`, which is what stdio uses) does
 * not offer them at all, and says in the server `instructions` which `egr`
 * command does each job. A writable source — a bare connection, tests,
 * embedding — still has all sixteen (`cochange` reads git and `lint` reads
 * documents, not the graph, so both kinds of server have them). `explore`
 * (XSPEC-531) reads the graph with plain MATCH queries and ranks in process, so
 * it is offered on both, and so is `related`, which does the same.
 *
 * ## The graph is held per query, not per session (XSPEC-457 R1)
 *
 * The server asks a {@link GraphSource} for the graph each time a tool needs
 * it (`graph.use(...)`). Over stdio that source is a `GraphLease`: open
 * read-only, answer, close. A server that stays open all day therefore does
 * not keep the graph locked all day — `egr index` in a terminal succeeds while
 * the editor is open, on every platform, and the next query sees its result.
 * A query that meets a writer retries briefly and then says so; it never
 * answers with an empty result it could not actually look up.
 *
 * ## Tool annotations (DEC-115 L2)
 *
 * Every `registerTool` call below carries an `annotations` object (the MCP
 * spec's `readOnlyHint`/`destructiveHint`/`idempotentHint`/`openWorldHint` —
 * all four are HINTS, not guarantees a client may skip verifying, but a
 * server that omits them entirely gives a client nothing to go on). Each one
 * was set by reading the tool's own implementation, not by trusting its
 * name or description — `related` is the concrete reason this mattered: it
 * read like a query and for several releases was not one (see
 * `read-only-commands.ts`'s module doc for the CLI-side version of the same
 * trap).
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import pkg from "../../package.json" with { type: "json" };
import type { GraphConnection } from "../graph-db/connection.js";
import { fixedGraph, GraphBusyError, type GraphSource } from "../graph-db/lease.js";
import {
  indexProject,
  callChainAt,
  implementers,
  implementedSpecs,
  readIndexHealth,
  explore,
  DEFAULT_EXPLORE_LIMIT,
  DEFAULT_EXPLORE_MAX_CHARS,
  MAX_EXPLORE_LIMIT,
  MAX_EXPLORE_MAX_CHARS,
  NotInGraphError,
  resolveFunction,
  requireSpec,
  refuseOtherKind,
} from "../code-graph/index.js";
import { cmdBlindspots, cmdSignatures, cmdDoctor, cmdLint } from "../cli/run.js";
import { existsSync } from "node:fs";
import { MCP_INDEX_ROOT, readManifest, upsertRun, writeManifest } from "../code-graph/parse-manifest.js";
import { indexKnowledgeDocs, impactAnalysis } from "../knowledge-graph/index.js";
import { applyFeedback, feedbackForEventType, CONFIDENCE_LABELS } from "../sage/index.js";
import { sourceName } from "../sage/writer.js";
import type { FeedbackEvent } from "../adapters/signal-source.js";
import { related } from "../structural-memory/index.js";
import { checkRefs } from "../cli/refs-check.js";
import { PAGE_REFS_SHORT_NOTE, pageRefs } from "../cli/page-refs.js";
import { coChange, undeterminedMessage } from "../cochange/index.js";
import { checkServerVersion } from "./installed-version.js";
import type { IndexHealth } from "../code-graph/index-health.js";
import { budgetAnswer, clip, limitChars, locatorOf, MAX_TOKENS_NOTE, renderJson, type BudgetAnswerOptions, type BudgetEntry } from "./response-budget.js";

const EGR_VERSION = (pkg as { version: string }).version;

// `renderJson` is the function the size limit (`maxTokens`, response-budget.ts) measures with: the limit is on this text.
const ok = (data: unknown) => ({
  content: [{ type: "text" as const, text: renderJson(data) }],
});
const fail = (message: string) => ({
  content: [{ type: "text" as const, text: `error: ${message}` }],
  isError: true,
});
/**
 * One place that turns a thrown error into a tool result. A lock held by a
 * writer and a name that is not in the graph are both ANSWERS, not crashes —
 * and neither may read as an empty result (XSPEC-457 R1, R4).
 *
 * Any OTHER error (a corrupt graph file, an engine or SDK exception, a bug) is
 * reported the same way: `isError: true` with the original message. Chosen over
 * re-throwing because the MCP SDK's own handler would produce the same shape
 * (`isError` with the message, minus our `error: ` prefix) — so re-throwing buys
 * nothing and makes the visible result depend on the SDK version; and because
 * the tool's caller is an agent that needs to read what failed in the tool
 * result, not a protocol-level error it may not surface. What this must never
 * do is lose the message or turn into an empty result: beta.1 shipped a default
 * branch that called `failFrom` again, so every such error overflowed the stack
 * and the caller read "Right-hand side of 'instanceof' is not an object" (what
 * V8 raises when the overflow lands inside the `instanceof` above) instead of
 * the real cause.
 */
const failFrom = (e: unknown) => {
  if (e instanceof NotInGraphError || e instanceof GraphBusyError) return fail(e.message);
  const message = e instanceof Error ? e.message || e.name : String(e);
  return fail(message);
};

/**
 * What a read-only server tells a client at `initialize` (XSPEC-481 R3), because
 * the three tools it does not offer are exactly the ones an assistant is likely to
 * look for, and "not in the list" does not say where the work goes instead.
 */
const READ_ONLY_INSTRUCTIONS =
  "This server only reads the graph: it holds the graph for the length of one query, so an `egr` command in a terminal " +
  "never collides with it. The operations that write are therefore not offered here — run them in a terminal, which works " +
  "while this server is running, and this server sees the result on its next query (no restart): " +
  "index code `egr index <dir>`, index documents `egr index <dir> --docs`, record feedback `egr feedback <type> <node-id>`.";

/**
 * What the four tools that attach `indexHealth` say about it in their descriptions. `staleFiles` is the one field whose
 * meaning is not obvious from its name, and an assistant that reads "indexHealth is absent" as "complete" is wrong
 * once `staleFiles` can appear on a graph that parsed cleanly: completeness is `possiblyIncomplete`.
 */
const INDEX_HEALTH_NOTE =
  "The answer may carry `indexHealth`. `indexHealth.staleFiles` is how many indexed files were changed on disk after the last index (or are gone), counted for the whole graph, not for this answer: the answer may describe their old content, so re-run `egr index <dir> --incremental` (or keep `egr watch <dir>` running) before relying on it. " +
  "`indexHealth.lastIndexAttempts` lists roots whose last `egr index` run failed or started and never ended; each carries the command to run (`fix`). " +
  "`indexHealth.notIndexed` counts, by extension, the pages, templates, styles and SQL files that the index did not read (no supported language): the answer did not look in them, and code may be used from them; it does not set `possiblyIncomplete`. " +
  "`indexHealth.indexedElsewhere` is there only when an indexed folder is now at another commit than the one indexed (`indexed` and `current`, each with `commit` and `branch`): the answer is about the indexed commit, so re-run `egr index <dir> --incremental` before relying on it. " +
  "`indexHealth.skippedLanguages` lists languages whose files are NOT in the graph because the machine that indexed had no grammar for them; when this answer is near such files, `possiblyIncomplete` is true and `missingLanguagesNear` names the languages (`skippedLanguagesFix` says what to do). " +
  "To judge whether the answer is complete read `indexHealth.possiblyIncomplete`, not whether `indexHealth` is present.";

/**
 * The few `indexHealth` fields that still fit in the lean frame of a limited answer: whether the answer may be incomplete,
 * why the health is not known, and how far the graph is behind its files. Everything else of `indexHealth` is the detail of those.
 */
function leanHealth(h: IndexHealth | null | undefined): Record<string, unknown> | undefined {
  if (!h) return undefined;
  const near = h.missingLanguagesNear ? shortNames(h.missingLanguagesNear, "missingLanguagesNear") : {};
  const lean = {
    ...(h.possiblyIncomplete ? { possiblyIncomplete: true } : {}),
    ...near,
    ...(h.unavailable !== undefined ? { unavailable: clip(h.unavailable, 80) } : {}),
    ...(h.staleFiles ? { staleFiles: h.staleFiles } : {}),
    ...(h.notIndexed ? { notIndexed: { files: h.notIndexed.files } } : {}),
    ...(h.indexedElsewhere ? { indexedAtAnotherCommit: true } : {}),
  };
  return Object.keys(lean).length > 0 ? lean : undefined;
}

/** How many language names a lean frame names; the rest are counted. The minimum limit (400 characters) has to hold them. */
const LEAN_LANGUAGE_NAMES = 4;
/** The longest a language name is in a lean frame. */
const LEAN_LANGUAGE_NAME_LENGTH = 16;

/** `{ <field>: [the first names, each short], <field>NotShown: how many are not in it }`; the count is only there when there are some. */
function shortNames(names: readonly string[], field: string, cap = LEAN_LANGUAGE_NAMES, length = LEAN_LANGUAGE_NAME_LENGTH): Record<string, unknown> {
  const shown = names.slice(0, cap).map((n) => clip(n, length));
  return { [field]: shown, ...(names.length > shown.length ? { [`${field}NotShown`]: names.length - shown.length } : {}) };
}

/**
 * What of `indexHealth` is left in the smallest frame of a limited answer: that the answer may be incomplete and, in the fewest
 * characters, which languages are missing near it. With the staleness and the "why unknown" fields it would not fit in the
 * minimum limit next to the lists (400 characters), and a warning that is lost with the frame is worse than a smaller one.
 */
function vitalHealth(h: IndexHealth | null | undefined): Record<string, unknown> {
  if (!h?.possiblyIncomplete) return {};
  return { indexHealth: { possiblyIncomplete: true, ...(h.missingLanguagesNear ? shortNames(h.missingLanguagesNear, "missingLanguagesNear", 2, 12) : {}) } };
}

const maxTokensInput = z.number().int().positive().optional();

/**
 * What EVERY server tells a client at `initialize`, read-only or writable: which tool to start with for which kind of
 * question, and what to do when the index may be out of date. A tool description is read only when the tool is
 * considered; this is read once, up front, so a question that fits `explore` is not answered by grep because `explore`
 * was never looked at. (Adopted because an assistant asked "how does X work" never called an EGR
 * tool; the question-to-tool table is the part that was missing.)
 */
const ROUTING_INSTRUCTIONS =
  "Which tool to start with, by the kind of question:\n" +
  "- How does X work / where is Y handled / what is the flow of Z (you have words, not a symbol name): `explore`. " +
  "It takes the sentence and returns the matching symbols, how they call each other and their source in one answer — call it before grep or before reading files one by one. " +
  "Test code is left out unless `includeTests` is true.\n" +
  "- Who calls this function / what does it call / what breaks if I change it: `call_chain` (it needs the function's name; if you only have a question, get the name from `explore`).\n" +
  "- Which spec constrains this code, or which code implements this spec: `implemented_specs` (code to spec), `implementers` (spec to code), `impact_analysis` (what changing a spec touches).\n" +
  "- Do the documents still match the code (the file paths and symbols they name still exist): `refs_check`.\n" +
  "- Which files change together in git history: `cochange`.\n" +
  "- Which pages pull in this script or stylesheet: `page_refs` (it takes the file's path).\n" +
  "The index is a snapshot and can be out of date or partly parsed. If an answer is empty or surprising, check before trusting it: " +
  "`doctor` says whether the index exists, is current, and belongs to this checkout; `blindspots` lists the files that did not parse fully, which makes answers near them possibly incomplete. " +
  "A result that carries `possiblyIncomplete` or `truncated: true` says so itself — read that before relying on the list. " +
  "The list tools (`call_chain`, `impact_analysis`, `related`, `implementers`, `implemented_specs`, `blindspots`, `page_refs`) carry `budget.truncated`: false is a complete list. For a popular function give `maxTokens`.";

/**
 * The environment variable that lists the tools to load at the start of every conversation instead of on demand
 * (comma-separated tool names). Unset means the default list, {@link ALWAYS_LOAD_DEFAULT}; any value that is set
 * replaces the default, so `none` (or an empty value) turns every up-front load off.
 */
export const ALWAYS_LOAD_ENV = "ENGRAM_MCP_ALWAYS_LOAD";

/** The tools loaded up front when {@link ALWAYS_LOAD_ENV} is not set. Only `explore`; every other tool stays deferred. */
export const ALWAYS_LOAD_DEFAULT = "explore";

/**
 * `_meta` for a tool definition: `{ "anthropic/alwaysLoad": true }` when the tool is named in {@link ALWAYS_LOAD_ENV}
 * (or, when that is not set, in {@link ALWAYS_LOAD_DEFAULT}), nothing otherwise. Claude Code defers MCP tool
 * definitions and fetches one when it searches for it; this key asks it to have the definition in context from the
 * first turn. **On by default for `explore` since 0.17**: with it deferred, an assistant asked "how does X work" never
 * searched for `explore` (0 of 8 runs called it); with it loaded, 8 of 8 did (one project, eight runs each; see
 * docs/MCP.md for the cost and the limits of that sample). It is still a cost on every conversation (the tool's whole description is loaded
 * whether or not the tool is used), so it can be turned off with `ENGRAM_MCP_ALWAYS_LOAD=none`. Read at server
 * creation, so the value comes from the environment the client launched `egr-mcp` with.
 */
function alwaysLoadMeta(tool: string): { _meta: Record<string, unknown> } | Record<string, never> {
  const wanted = (process.env[ALWAYS_LOAD_ENV] ?? ALWAYS_LOAD_DEFAULT)
    .split(",")
    .map((n) => n.trim().toLowerCase())
    .filter((n) => n.length > 0);
  return wanted.includes(tool) ? { _meta: { "anthropic/alwaysLoad": true } } : {};
}

/**
 * Register EngramGraph's tools on an MCP server backed by a graph.
 *
 * `graph` is either a {@link GraphSource} (the stdio server passes a
 * `GraphLease`, which holds the graph only while a tool runs) or a bare
 * {@link GraphConnection} the caller owns and keeps open (tests, embedding).
 * A bare connection is never closed here.
 *
 * `opts.manifestPath` (XSPEC-334 R2) is the graph's parse-health manifest
 * sibling — when given, code queries attach an `indexHealth` field warning the
 * querier that the answer may be built on partially-parsed files (see
 * `index-health.ts`). Omitting it disables the surfacing (queries behave
 * exactly as before R2).
 */
export function createMcpServer(graph: GraphConnection | GraphSource, opts: { manifestPath?: string } = {}): McpServer {
  const source: GraphSource = "use" in graph ? graph : fixedGraph(graph);
  const server = new McpServer(
    { name: "engramgraph", version: EGR_VERSION },
    { instructions: source.readOnly ? `${ROUTING_INSTRUCTIONS}\n\n${READ_ONLY_INSTRUCTIONS}` : ROUTING_INSTRUCTIONS },
  );
  const manifestPath = opts.manifestPath;

  const indexCode = server.registerTool(
    "index_code",
    {
      title: "Index code",
      description:
        "Index source files into the code graph (tree-sitter → Function/Class/Module + cross-file CALLS). Pass file contents.",
      inputSchema: {
        files: z.array(z.object({ path: z.string(), source: z.string() })),
      },
      // Writes the graph (indexProject → writer.ts's writeFragment). Not
      // destructive: writer.ts's own doc says it "idempotently MERGE"s a
      // fragment in — it never DELETEs nodes/edges outside what's passed, so
      // running it twice with the SAME files converges rather than
      // compounding (idempotentHint: true, verified by reading writer.ts,
      // not assumed from the tool's name).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ files }) => {
      try {
        // The per-file `parseHealth` array is not returned in the tool result
        // (that stays the pre-R2 shape — health is surfaced on QUERY responses
        // as the compact `indexHealth`, not on index_code). But it IS written
        // to the manifest under a sentinel root (R2): otherwise a long-running
        // server would keep warning about blindspots the agent already fixed
        // via index_code (false positive → warning fatigue) and miss new
        // failures (false negative) — the served health would drift from the
        // graph it describes. Known limitation: successive index_code batches
        // replace this one section (one MCP "project" tracked at a time).
        // Best-effort — a manifest-write failure must not fail the index.
        const { parseHealth, ...indexed } = await source.use((conn) => indexProject(conn, files));
        // The skipped directories go to the manifest (a query near them says "possibly incomplete"); the tool result keeps
        // the shape it had, as the CLI summary does.
        const res = { ...indexed, skippedLanguages: indexed.skippedLanguages.map(({ dirs: _dirs, ...rest }) => rest) };
        if (manifestPath) {
          try {
            const next = upsertRun(readManifest(manifestPath), MCP_INDEX_ROOT, new Date().toISOString(), parseHealth, EGR_VERSION, undefined, undefined, undefined, undefined, undefined, indexed.skippedLanguages);
            writeManifest(manifestPath, next);
          } catch {
            // observability write failure must not undo a successful index
          }
        }
        return ok(res);
      } catch (e) {
        return failFrom(e);
      }
    },
  );

  const indexDocs = server.registerTool(
    "index_docs",
    {
      title: "Index docs",
      description:
        "Index spec/decision markdown into the knowledge graph (front-matter related/impacts/supersedes + [[ref]] → Spec/Decision + IMPACTS/SUPERSEDES/DECISION_RELATES; only the supersedes field replaces).",
      inputSchema: {
        docs: z.array(z.object({ content: z.string(), fallbackId: z.string().optional() })),
      },
      // Same reasoning as index_code: writes via writer.ts's idempotent MERGE.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ docs }) => {
      try {
        return ok(await source.use((conn) => indexKnowledgeDocs(conn, docs)));
      } catch (e) {
        return failFrom(e);
      }
    },
  );

  server.registerTool(
    "call_chain",
    {
      title: "Call chain",
      description:
        "Who calls / is called by a function symbol — 'what breaks if I change X?'. direction: callers | callees | both. " +
        "Needs the function's name: if all you have is a question (\"how does X work\"), call `explore` first. " +
        "`Class.method` (also `Class::method`, `Class#method`) asks about that class's method only. " +
        "When no function has the name and exactly one name is close as text, the answer is for that name: `substituted` is true, `requestedSymbol` is what you asked, `symbol` is what was answered, and `note` says so. " +
        "This is a text comparison, not a spelling check: it can be another function (record for records), so check `symbol`. A small `maxTokens` drops that `note` and shortens one about missing calls. " +
        "A name several functions share is answered, not refused: the result lists every definition (`definitions`, with file and line) " +
        "and `mergedDefinitions` says how many the answer combines — more than 1 means the callers of different functions are in one list (overloads of one class appear as several entries with the same id and different lines). " +
        "Pass `file` (a path, or its trailing part if unique) to ask about the definition(s) in that file only; a file with no such definition is an error, not an empty list. " +
        "With `maxTokens` the nearer ones (fewest calls away) come first, callers before callees at the same distance. " +
        MAX_TOKENS_NOTE + " " +
        INDEX_HEALTH_NOTE,
      inputSchema: {
        symbol: z.string(),
        direction: z.enum(["callers", "callees", "both"]).optional(),
        depth: z.number().int().optional(),
        file: z.string().optional(),
        maxTokens: maxTokensInput,
      },
      // Pure MATCH query — no writeFragment call anywhere in callChain/query.ts.
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ symbol, direction, depth, file, maxTokens }) => {
      try {
        // `resolveFunction` answers "is this symbol in the graph at all" before the
        // query does: an unknown name used to come back as `callers: []`, which is
        // the same answer as "nothing calls it" (XSPEC-457 R4). It also returns the
        // symbol's own definition file(s), the anchor for the blindspot match.
        return await source.use(async (conn) => {
          const { name, ids, files: defFiles, requested, substituted, note, shortNote } = await resolveFunction(conn, symbol, file);
          // A `file` that holds no definition of the symbol throws (isError) rather than answering `callers: []`.
          const { result, callerNodes, calleeNodes } = await callChainAt(conn, name, direction ?? "both", depth ?? 1, file, maxTokens !== undefined, ids, substituted ? name : symbol);
          // Coarse index-health (R2). The anchor set for the blindspot match is
          // the queried symbol's OWN definition file(s) PLUS the result files —
          // critically including the def file(s), because the flagship case is an
          // EMPTY result ("nothing calls foo, safe to delete") which has no
          // result files: without the def-file anchor that highest-risk answer
          // would carry no warning even when foo's neighborhood has unparsed
          // files.
          const anchor = [...(result.file !== undefined ? [result.file] : defFiles), ...result.callers.map((n) => n.file), ...result.callees.map((n) => n.file)];
          const health = readIndexHealth(manifestPath, anchor);
          // `symbolFound` is always true here (absence is an error above); it is in
          // the payload so a consumer reading `callers: []` can see which kind of
          // empty it is.
          // `asked` is empty for a name the graph has, so that answer is as it always was; it comes first, so a near name is
          // said before its results.
          const asked = {
            ...(note !== undefined ? { note } : {}),
            ...(requested !== undefined ? { requestedSymbol: requested } : {}),
            ...(substituted ? { substituted } : {}),
          };
          const found = { ...asked, ...result, symbolFound: true as const };
          // Without a limit the lists are what the query gave (file, name, line, id: a total order). With one, the nearer entries
          // come first (`distance`: fewest calls away; ties keep that order), so what stays whole is who calls it directly, not
          // whoever sorts first by file name; across callers and callees the nearer comes first too. An entry is the same as
          // another only when it has the same id at the same line (a function the query returns once, so in practice never
          // twice): two functions that start on one line are two entries, because an answer that says `truncated: false`
          // must hold both.
          const nearer = (a: (typeof callerNodes)[number], b: (typeof callerNodes)[number]): number => (a.distance ?? 0) - (b.distance ?? 0);
          const entry = (n: (typeof callerNodes)[number]): BudgetEntry => ({
            key: `${n.id}@${n.line ?? ""}`,
            full: { id: n.id, name: n.name, file: n.file },
            locator: locatorOf(n),
            rank: n.distance ?? 0,
          });
          // A question answered for another name than the one asked keeps both names whole in a cut answer too.
          const lean = {
            ...asked,
            symbol: requested === undefined ? clip(result.symbol, 40) : result.symbol,
            direction: result.direction,
            depth: result.depth,
            mergedDefinitions: result.mergedDefinitions,
            callers: [],
            callees: [],
            symbolFound: true,
            ...(leanHealth(health) ? { indexHealth: leanHealth(health) } : {}),
          };
          // A name that tens of functions share has tens of definitions, and that list alone can be as long as the limit: in a
          // cut answer it is a few places to pick a `file` from, and `definitionsNotShown` says how many are missing.
          const withDefinitions = (shown: number): Record<string, unknown> => {
            const { callers, callees, ...question } = lean;
            return {
              ...question,
              definitionsLocators: result.definitions.slice(0, shown).map((d) => locatorOf({ id: d.id, file: d.file, line: d.startLine })),
              definitionsNotShown: Math.max(0, result.definitions.length - shown),
              callers,
              callees,
            };
          };
          // The frame for a limit that not even the lean frame fits (it is tried only then): the question, the lists, and the
          // health warning. Without it the answer was `{ budget }` alone, and the warning that the answer is near files that are
          // not in the graph was lost with it.
          const minimal = (shown: (name: string) => string, warning: Record<string, unknown>): Record<string, unknown> => ({
            ...(shortNote !== undefined ? { note: shortNote } : {}),
            ...(requested !== undefined ? { requestedSymbol: shown(requested) } : {}),
            ...(substituted ? { substituted } : {}),
            symbol: shown(result.symbol),
            callers: [],
            callees: [],
            ...warning,
          });
          const cut = (name: string): string => clip(name, 16);
          let smallest = minimal(cut, vitalHealth(health));
          if (requested !== undefined) {
            // Both names whole where the limit allows it, first with the missing languages named, then without them. Only
            // names too long for the limit are cut (they end in "...").
            const whole = (name: string): string => name;
            const incomplete = health?.possiblyIncomplete ? { indexHealth: { possiblyIncomplete: true } } : {};
            const noEntry = { truncated: true, kept: 0, locatorsOnly: 0, dropped: callerNodes.length + calleeNodes.length, frameCut: true };
            const fits = (frame: Record<string, unknown>): boolean =>
              maxTokens !== undefined && renderJson({ ...frame, budget: noEntry }).length <= limitChars(maxTokens);
            smallest = [minimal(whole, vitalHealth(health)), minimal(whole, incomplete)].find(fits) ?? minimal(cut, incomplete);
          }
          const callChainPlan: BudgetAnswerOptions = {
            base: health ? { ...found, indexHealth: health } : found,
            shorter: [withDefinitions(20), withDefinitions(5)],
            lean,
            smallest,
            lists: [
              { field: "callers", entries: [...callerNodes].sort(nearer).map(entry) },
              { field: "callees", entries: [...calleeNodes].sort(nearer).map(entry) },
            ],
            maxTokens,
          };
          const callChainAnswer = budgetAnswer(callChainPlan);
          return ok(callChainAnswer);
        });
      } catch (e) {
        return failFrom(e);
      }
    },
  );

  server.registerTool(
    "impact_analysis",
    {
      title: "Impact analysis",
      description:
        "Decisions in the impact chain of a spec (cross-domain: which decisions affect this spec), via IMPACTS + multi-hop SUPERSEDES. " +
        MAX_TOKENS_NOTE,
      inputSchema: {
        nodeId: z.string(),
        maxHops: z.number().int().optional(),
        maxTokens: maxTokensInput,
      },
      // Pure MATCH query (knowledge-graph/index.ts's impactAnalysis).
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ nodeId, maxHops, maxTokens }) => {
      try {
        // An id that is not a spec in the graph is "unknown", not "no decisions
        // affect it" — both used to come back as `decisions: []` (XSPEC-457 R4).
        const impact = await source.use(async (conn) => {
          await requireSpec(conn, nodeId, "impact_analysis");
          return impactAnalysis(conn, nodeId, maxHops ?? 3);
        });
        const impactPlan: BudgetAnswerOptions = {
          base: { ...impact },
          lean: { nodeId: clip(impact.nodeId, 60), decisions: [] },
          lists: [{ field: "decisions", entries: impact.decisions.map((d) => ({ key: `id:${d.id}`, full: d, locator: d.id })) }],
          maxTokens,
        };
        const impactAnswer = budgetAnswer(impactPlan);
        return ok(impactAnswer);
      } catch (e) {
        return failFrom(e);
      }
    },
  );

  const ingestFeedback = server.registerTool(
    "ingest_feedback",
    {
      title: "Ingest feedback (SAGE)",
      description:
        "Evolve a node's confidence from a feedback event (test_fail / test_pass / human_fix). nodeLabel: Function | Spec | Decision | Doc. " +
        "One source raises one node by at most 0.25 net (it can give back all it took off); the answer then carries `blocked` and `blockedReason`. " +
        "Lowering is not limited. `source` names who reports; all reports without it, here, on the command line and over REST, are one source. " +
        "The name is not verified: this stops repetition, not impersonation.",
      inputSchema: {
        nodeId: z.string(),
        type: z.string(),
        nodeLabel: z.enum(CONFIDENCE_LABELS).optional(),
        weight: z.number().optional(),
        source: z.string().optional(),
      },
      // Writes a confidence delta (sage/writer.ts's applyFeedback: `after =
      // clamp(before + delta(event))`) — cumulative, so NOT idempotent:
      // calling it twice with identical args changes the score twice.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ nodeId, type, nodeLabel, weight, source: reporter }) => {
      try {
        const mapped = feedbackForEventType(type);
        const event: FeedbackEvent = { nodeId, signal: mapped.signal, weight: weight ?? mapped.weight };
        event.source = sourceName(reporter); // reporter: MCP
        const update = await source.use((conn) => applyFeedback(conn, event, nodeLabel ?? "Function"));
        return update ? ok(update) : fail(`node not found: ${nodeLabel ?? "Function"} ${nodeId}`);
      } catch (e) {
        return failFrom(e);
      }
    },
  );

  server.registerTool(
    "implementers",
    {
      title: "Implementers (spec → code)",
      description:
        "Files that declare `// implements <specId>` and the functions they define — 'which code implements this spec?'. Reads IMPLEMENTS(Module→Spec) + DEFINES. " +
        "To find the code behind a topic when you have no spec id, call `explore`. " +
        MAX_TOKENS_NOTE + " " +
        INDEX_HEALTH_NOTE,
      inputSchema: {
        specId: z.string(),
        maxTokens: maxTokensInput,
      },
      // Pure MATCH query (code-graph/query.ts's implementers).
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ specId, maxTokens }) => {
      try {
        // An id no node has stays an answer (`origin: null`). An id that is a Decision, or anything else but a
        // spec, is not "not in the graph": say what it is.
        const result = await source.use(async (conn) => {
          const found = await implementers(conn, specId);
          if (found.origin === null) await refuseOtherKind(conn, specId, "implementers");
          return found;
        });
        const health = readIndexHealth(manifestPath, result.modules.map((m) => m.module));
        const implementersPlan: BudgetAnswerOptions = {
          base: health ? { ...result, indexHealth: health } : { ...result },
          lean: { spec: clip(result.spec, 60), modules: [], origin: result.origin, ...(leanHealth(health) ? { indexHealth: leanHealth(health) } : {}) },
          smallest: { spec: clip(result.spec, 16), modules: [], origin: result.origin, ...vitalHealth(health) },
          // a module is a file: it is its own file locator, and the graph holds no line for it
          lists: [{ field: "modules", entries: result.modules.map((m) => ({ key: `id:${m.module}`, full: m, locator: locatorOf({ id: m.module, file: m.module }) })) }],
          maxTokens,
        };
        const implementersAnswer = budgetAnswer(implementersPlan);
        return ok(implementersAnswer);
      } catch (e) {
        return failFrom(e);
      }
    },
  );

  server.registerTool(
    "implemented_specs",
    {
      title: "Implemented specs (code → spec)",
      description:
        "Specs a file declares it implements — 'which spec governs this code?'. moduleId is the file's indexed path. Reads IMPLEMENTS(Module→Spec). " +
        MAX_TOKENS_NOTE + " " +
        INDEX_HEALTH_NOTE,
      inputSchema: {
        moduleId: z.string(),
        maxTokens: maxTokensInput,
      },
      // Pure MATCH query (code-graph/query.ts's implementedSpecs).
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ moduleId, maxTokens }) => {
      try {
        const result = await source.use((conn) => implementedSpecs(conn, moduleId));
        // The queried file itself is the relevant "result file" here.
        const health = readIndexHealth(manifestPath, [result.module]);
        const implementedSpecsPlan: BudgetAnswerOptions = {
          base: health ? { ...result, indexHealth: health } : { ...result },
          lean: { module: clip(result.module, 60), specs: [], moduleFound: result.moduleFound, ...(leanHealth(health) ? { indexHealth: leanHealth(health) } : {}) },
          smallest: { module: clip(result.module, 16), specs: [], moduleFound: result.moduleFound, ...vitalHealth(health) },
          lists: [{ field: "specs", entries: result.specs.map((sp) => ({ key: `id:${sp.id}`, full: sp, locator: sp.id })) }],
          maxTokens,
        };
        const implementedSpecsAnswer = budgetAnswer(implementedSpecsPlan);
        return ok(implementedSpecsAnswer);
      } catch (e) {
        return failFrom(e);
      }
    },
  );

  server.registerTool(
    "related",
    {
      title: "Related nodes",
      description:
        "Nodes that matter to a seed id, over all edge types — crosses Function/Spec/Module/Decision. 'what's connected to X?'. " +
        "Ranked by seeded PageRank from the seed, divided by how many nodes each one is linked to, so what the seed is connected to comes before what is used from everywhere. " +
        "Needs a node id: to find the area of code a question is about, use `explore`. " +
        "The answer is `{ seedId, nodes, budget }`, the nodes in order of rank (nodes of equal rank by id). " +
        MAX_TOKENS_NOTE,
      inputSchema: {
        seedId: z.string(),
        depth: z.number().int().optional(),
        limit: z.number().int().optional(),
        maxTokens: maxTokensInput,
      },
      // Plain MATCH queries and ranking in process (structural-memory/query.ts's related): no extension, no projected graph.
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ seedId, depth, limit, maxTokens }) => {
      try {
        const nodes = await source.use((conn) => related(conn, seedId, depth ?? 2, limit ?? 10));
        const relatedPlan: BudgetAnswerOptions = {
          // Used to be the bare array of nodes: a field next to them (`budget`) needs an object.
          base: { seedId, nodes },
          lean: { seedId: clip(seedId, 60), nodes: [] },
          lists: [{ field: "nodes", entries: nodes.map((n) => ({ key: `id:${n.id}`, full: n, locator: n.id })) }],
          maxTokens,
        };
        const relatedAnswer = budgetAnswer(relatedPlan);
        return ok(relatedAnswer);
      } catch (e) {
        return failFrom(e);
      }
    },
  );

  // --- Explore an area from a sentence (XSPEC-531) ---
  //
  // The one tool that takes a question instead of a name. It reads the graph with plain MATCH queries and the source
  // files named by the parse-health manifest, and writes nothing: `readOnlyHint: true` was set by reading `explore()`
  // (code-graph/explore.ts), which ranks in process. That is also why a read-only server can offer it.

  server.registerTool(
    "explore",
    {
      title: "Explore an area of code from a question",
      description:
        "When you don't have a symbol name yet (how does X work / where is Y handled), call this first, before grep. Takes a plain-language topic (words, not an exact name) and returns, in one answer: " +
        "the symbols whose names or paths match, the functions they call and are called by (ranked by seeded PageRank around the matches), the call paths among them, " +
        "each symbol's source, and for the most relevant symbols `impact`: who is affected if you change one (the functions that call it, and the tests that reach it, each as `name (file:line)`). No model, deterministic. Use it for architecture questions (\"how does it route requests through its middleware chain\") before reading files one by one. " +
        "`path` limits the search to files under a directory or file, relative to the directory given to `egr index` (the form of the file paths in the answer). `limit` (default " + DEFAULT_EXPLORE_LIMIT + ") is the number of symbols listed, at most " + MAX_EXPLORE_LIMIT + ". The WHOLE answer stays within `maxChars` (default " + DEFAULT_EXPLORE_MAX_CHARS + ", minimum 400 and maximum " + MAX_EXPLORE_MAX_CHARS + ": a value outside that range is clamped, not an error); " +
        "when it does not fit, `impact` lists are shortened and source is left out from the least relevant symbol first, and `notExpanded` names everything left out — `truncated: true` means look there. An `impact` with `fullList` was cut: that is the `call_chain` call (direction `callers`) with the whole list. " +
        "`status: \"no-match\"` means no symbol or file path carried the words (not that the code does not exist). A symbol with no `snippet` carries a `snippetNote` saying why (file not known, moved, or changed since it was indexed). " +
        "Test code (`*_test.go`, `*.test.*`, `*.spec.*`, `test/`, `tests/`, `__tests__/`) is left out and only counted in `testsLeftOut`, because tests repeat the topic's words and crowd out the code they test; pass `includeTests: true` to list them like any other code. The tests in `impact` are listed either way: they are the point of it. " +
        "Symbols with a very generic name (`has`, `get`, `save` ...) or a one-character name, and symbols in build/tool configuration files or minified files (`*.min.*`), are ranked low and marked with `noise` (not lowered when the topic is that file or name). " +
        "`next` lists point queries (`call_chain`) to continue from the symbols found, never from test code or `noise`. A topic with no searchable word, or an empty graph, is an error result. " +
        INDEX_HEALTH_NOTE,
      inputSchema: {
        topic: z.string().min(1),
        path: z.string().min(1).optional(),
        limit: z.number().int().positive().optional(),
        maxChars: z.number().int().positive().optional(),
        includeTests: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      ...alwaysLoadMeta("explore"),
    },
    async ({ topic, path, limit, maxChars, includeTests }) => {
      try {
        return ok(await source.use((conn) => explore(conn, { topic, path, limit: limit ?? DEFAULT_EXPLORE_LIMIT, maxChars, includeTests, manifestPath })));
      } catch (e) {
        return failFrom(e);
      }
    },
  );

  // --- Diagnostics (XSPEC-373 B6) ---
  //
  // These three existed only as CLI commands, so an agent that received
  // `possiblyIncomplete: true` on a query had no way to ask what was missing.
  // The whole point of surfacing index health to a machine consumer is that it
  // can then act on it; without these it could only relay the warning to a
  // human and stop.

  server.registerTool(
    "blindspots",
    {
      title: "Blindspots (where the graph may be incomplete)",
      description:
        "Files that parsed partially or failed outright, from the parse-health manifest — the places the graph may be missing nodes/edges. Use this after a query returns `indexHealth.possiblyIncomplete` to find out WHAT is missing. " +
        "`skippedLanguages` lists the languages whose files are not in the graph at all (no grammar installed on the machine that indexed), with how many files and what to do; they are in neither `partial` nor `failed`. With a small `maxTokens` they are only named, in `missingLanguages` (`missingLanguagesNotShown` counts the names left out). " +
        "`indexVersions` says for each indexed folder the commit, branch and whether there were uncommitted changes when it was indexed (or why there is none, such as not a git project). " +
        "`notIndexed` counts every type of file the index saw and did not read because no supported language covers it (`unknownRoots` names folders indexed by an egr that did not record this: unknown, not 0). " +
        "Failed files first, then by number of error nodes. " +
        MAX_TOKENS_NOTE,
      inputSchema: { maxTokens: maxTokensInput },
      // Reads a JSON manifest file off disk; never opens the graph connection at all.
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ maxTokens }) => {
      try {
        if (!manifestPath) {
          return fail(
            "blindspots needs the parse-health manifest, and this server was started without a manifestPath. " +
              "Nothing is wrong with the graph — this tool simply cannot see it. Start the server with manifestPath set.",
          );
        }
        // `manifestPresent` separates "indexed, nothing wrong" from "never
        // indexed": cmdBlindspots returns all-zeros for both, and an agent
        // reading `blindspots: []` would otherwise conclude the graph is clean
        // when in fact nothing has ever been measured (XSPEC-373).
        const spots = cmdBlindspots(manifestPath);
        // Only the totals in a cut answer: the list of types is the detail.
        const unread = spots.notIndexed
          ? { notIndexed: { ...(spots.notIndexed.files !== undefined ? { files: spots.notIndexed.files } : {}), ...(spots.notIndexed.unknownRoots ? { rootsUnknown: spots.notIndexed.unknownRoots.length } : {}) } }
          : {};
        const blindspotsPlan: BudgetAnswerOptions = {
          base: { ...spots, manifestPresent: existsSync(manifestPath) },
          lean: { filesIndexed: spots.filesIndexed, partial: spots.partial, failed: spots.failed, blindspots: [], ...(spots.skippedLanguages ? { skippedLanguages: spots.skippedLanguages } : {}), ...unread, manifestPresent: existsSync(manifestPath) },
          // When even that does not fit (the detail of a missing language is a package, a reason and a fix), the answer still says
          // WHICH languages are not in the graph: a limited answer that names none reads as a graph with nothing missing.
          smallest: { filesIndexed: spots.filesIndexed, partial: spots.partial, failed: spots.failed, blindspots: [], ...(spots.skippedLanguages ? shortNames(spots.skippedLanguages.map((l) => l.label), "missingLanguages") : {}), manifestPresent: existsSync(manifestPath) },
          lists: [{ field: "blindspots", entries: spots.blindspots.map((b) => ({ key: `id:${b.path}`, full: b, locator: locatorOf({ id: b.path, file: b.path }) })) }],
          maxTokens,
        };
        const blindspotsAnswer = budgetAnswer(blindspotsPlan);
        return ok(blindspotsAnswer);
      } catch (e) {
        return failFrom(e);
      }
    },
  );

  server.registerTool(
    "signatures",
    {
      title: "Unparsed files grouped by cause",
      description:
        "Files that failed or partially parsed, grouped by root cause rather than listed one by one — turns '584 files' into '1 problem'. Use after `blindspots` when the list is long. Empty groups are about the files that were read: `skippedLanguages` (when present) names the languages whose files are not in the graph.",
      inputSchema: {},
      // Same manifest-file read as blindspots; never opens the graph.
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        if (!manifestPath) {
          return fail(
            "signatures needs the parse-health manifest, and this server was started without a manifestPath. " +
              "Nothing is wrong with the graph — this tool simply cannot see it. Start the server with manifestPath set.",
          );
        }
        return ok({ ...cmdSignatures(manifestPath), manifestPresent: existsSync(manifestPath) });
      } catch (e) {
        return failFrom(e);
      }
    },
  );

  server.registerTool(
    "doctor",
    {
      title: "What this installation can do on this machine",
      description:
        "Which languages are available and why any are not, what had to be compiled here, and which commands need network access. Also says which commit and branch each indexed folder was at (`indexVersions`), and whether this running server is the version that is installed (`server`): after an upgrade, a server that was started earlier keeps serving the old version until its MCP client restarts it. Answers WITHOUT opening the graph, so it still works when indexing is what is broken.",
      inputSchema: {},
      // cmdDoctor (run.ts) only inspects local module resolution/platform
      // info; it REPORTS which OTHER commands need network, it does not
      // itself make any network call — verified by reading run.ts's
      // cmdDoctor, not inferred from its description.
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        // `server` (issue #18): the version this process was started with against the one
        // installed now, read from disk on every call. cmdDoctor describes the installation and
        // is shared with the CLI, where the process is always the installed version.
        return ok({ ...cmdDoctor(source.path), server: checkServerVersion(EGR_VERSION) });
      } catch (e) {
        return failFrom(e);
      }
    },
  );

  // --- Memory reference checking (DEC-115 L2) ---
  //
  // Only-query, same shape as `blindspots`/`signatures`/`doctor` above (a
  // filesystem/git read, not a graph write) — this is what makes it safe to
  // declare `readOnlyHint: true` without the `related`-style trap: nothing
  // in `checkRefs` calls `conn.query` with anything but MATCH, and it never
  // touches the filesystem it's given except to `readFileSync` (verified in
  // `test/refs-check.test.ts` by diffing node/edge counts before/after).

  server.registerTool(
    "refs_check",
    {
      title: "Check code references in Markdown",
      description:
        "Check file-path and symbol/function references (backtick-quoted) inside Markdown files/directories against the current graph and git. Reports each reference as present | moved (+ new location) | missing | unresolvable (e.g. a reference into a repo this graph does not index — never conflated with missing). If the result carries `incompleteReasons`, the graph's parse-health manifest exists but could not be read, so the indexed roots were unknown and a `missing` may be wrong — do not treat the list as a complete verdict. Read-only: does not modify the graph or the files checked.",
      inputSchema: {
        paths: z.array(z.string()),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ paths }) => {
      try {
        return ok(await source.use((conn) => checkRefs(conn, paths)));
      } catch (e) {
        return failFrom(e);
      }
    },
  );

  // --- Historical co-change (XSPEC-514 R2) ---
  //
  // Reads the LOCAL git history, never the graph: no `source.use`, so it works on a server whose graph is
  // missing or busy, and it holds nothing. `readOnlyHint: true` was set by reading `coChange`, not its name:
  // it runs `git rev-parse` and two `git log` calls (with GIT_OPTIONAL_LOCKS=0) and writes nothing anywhere.
  // `openWorldHint: false`: git is read from the local disk, no network.

  server.registerTool(
    "cochange",
    {
      title: "Files that changed together (git history)",
      description:
        "Files that changed in the same commits as the given file, most frequent first, from the LOCAL git history " +
        "(no model, no graph) — 'what else did we usually have to change with this file?'. Looks at the last `commits` " +
        "(default 200) non-merge commits that touched the file and skips a commit that changed more than `maxFilesPerCommit` " +
        "(default 30) files; the answer says how many were used and how many skipped. Merge commits are not counted and " +
        "renames are NOT followed (a renamed file's earlier history is credited to its old name). `file` is relative to `repo` " +
        "(a directory inside the git work tree; default: the server's working directory) or absolute; results are repository-root " +
        "paths. Each file carries `existsAtHead` (still in HEAD's tree? false for a deleted file or the old path of a renamed one; null = not known; never filtered). If the answer carries `status: \"undetermined\"` (not a git work tree, no commit touches the file, git failed " +
        "or timed out, every commit skipped as too large) the tool result is an error: that is 無法判定 (cannot determine), " +
        "NOT an empty list.",
      inputSchema: {
        file: z.string().min(1),
        repo: z.string().min(1).optional(),
        commits: z.number().int().positive().optional(),
        maxFilesPerCommit: z.number().int().positive().optional(),
        limit: z.number().int().positive().optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ file, repo, commits, maxFilesPerCommit, limit }) => {
      try {
        const r = coChange({ file, repo, commits, maxFilesPerCommit, limit });
        if (r.status === "undetermined") {
          // The structured status AND the sentence, flagged as an error: an agent must not read this as "[]".
          return { content: [{ type: "text" as const, text: JSON.stringify(r, null, 2) + "\n" + undeterminedMessage(r) }], isError: true };
        }
        return ok(r);
      } catch (e) {
        return failFrom(e);
      }
    },
  );

  // --- Replacement-relation consistency (DEC-140) ---
  //
  // Reads the Markdown documents under `dir` (the ones `egr index --docs` would read), never the graph: no
  // `source.use`, so it works on a server whose graph is missing or busy. `readOnlyHint: true` was set by reading
  // `cmdLint`, not its name: it walks `dir`, parses in memory and writes nothing anywhere. `openWorldHint: false`:
  // no network, no model.

  server.registerTool(
    "lint",
    {
      title: "Replacement-relation consistency of spec/decision documents",
      description:
        "Two ways the replacement relations of the spec/decision Markdown documents under `dir` disagree with themselves " +
        "(no model, no graph): (1) `superseded-without-declaration` - a document whose status says Superseded " +
        "(or Replaced) while no document declares `supersedes: <its id>` in its front matter; (2) `live-cites-superseded` - " +
        "a document with a live status that still cites a superseded decision (through related/depends_on/impacts/" +
        "impacted_by/implements or a [[ref]]). A status is the front-matter `status`, else the first status line (for example " +
        "`> **狀態**: Draft`) before the first `## `; each finding says which (`statusSource`). Reports and does not block " +
        "on findings. A document with no status is counted under `undeterminable` (無法判定): not judged, not a pass. " +
        "When any document could not be judged, or no spec/decision document was found, the result is an ERROR result " +
        "(`isError: true`; the text is the report followed by the 無法判定 sentence), with or without findings next to it - " +
        "never an empty or clean answer. `status` is `findings` | `undetermined` | `clean`. `dir` is a directory; " +
        "`exclude` takes the same globs as `egr index --exclude`.",
      inputSchema: {
        dir: z.string().min(1),
        exclude: z.array(z.string().min(1)).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ dir, exclude }) => {
      try {
        const r = await cmdLint({ dir, exclude });
        // Like `cochange`: an answer that could not judge everything is an error result, not a pass - the structured
        // report AND the sentence - whether or not findings sit next to it.
        if (r.undeterminedReason !== undefined) {
          return { content: [{ type: "text" as const, text: JSON.stringify(r, null, 2) + "\n無法判定 (cannot determine) — " + r.undeterminedReason }], isError: true };
        }
        return ok(r);
      } catch (e) {
        return failFrom(e);
      }
    },
  );

  server.registerTool(
    "page_refs",
    {
      title: "Which pages pull in a script or stylesheet",
      description:
        "Which pages (.aspx, .ascx, .master, .cshtml, .html, .htm) reference a static file with `<script src>` or `<link href>`. Give the file's path. Each entry has `page`, `line`, `url` as written (query string kept) and `match`, in two separate lists: `resolved`, the URL leads to this file (relative, `/`, `~/`, `ResolveUrl(\"~/…\")`, `Url.Content(\"~/…\")`), and `nameOnly`, candidates rather than findings: the URL has a part only known at run time and ends in this file's name, or it is a `/` or `~/` path that could be this file or another (`reason` says so). Read from the pages on disk when asked, within the indexed folders and their `--exclude`. `note` says what cannot be found (bundling configuration, scripts added by code): an empty list is not proof that nothing uses the file. `status: \"incomplete\"` with `unreadable` when a page could not be read. " +
        MAX_TOKENS_NOTE,
      inputSchema: { file: z.string().describe("The script or stylesheet, absolute or relative to the indexed folder"), maxTokens: maxTokensInput },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ file, maxTokens }) => {
      try {
        if (!manifestPath) {
          return fail(
            "page_refs needs the parse-health manifest, which says what folders were indexed, and this server was started without a manifestPath. " +
              "Start the server with manifestPath set.",
          );
        }
        const found = pageRefs(manifestPath, file);
        const entries = (refs: typeof found.resolved): BudgetEntry[] =>
          refs.map((r) => ({ key: `${r.root ?? ""}:${r.page}:${r.line}:${r.url}`, full: r, locator: locatorOf({ id: r.page, file: r.root ? `${r.root}/${r.page}` : r.page, line: r.line }) }));
        const head = { file: clip(found.file, 60), status: found.status, resolved: [], nameOnly: [] };
        return ok(
          budgetAnswer({
            base: { ...found },
            lean: { ...head, pagesRead: found.pagesRead, unreadableCount: found.unreadable.length, note: found.note },
            smallest: { ...head, note: PAGE_REFS_SHORT_NOTE },
            lists: [
              { field: "resolved", entries: entries(found.resolved) },
              { field: "nameOnly", entries: entries(found.nameOnly) },
            ],
            maxTokens,
          }),
        );
      } catch (e) {
        return failFrom(e);
      }
    },
  );

  // On a read-only source these three tools can only refuse, so they are not offered. A tool that is
  // listed and always answers "not available here" costs an assistant a call to find out; 0.13.0-beta.4 listed all
  // twelve and refused four. `remove()` takes a tool out of `tools/list` AND out of `tools/call` (an unlisted name
  // is "not found"); registering them first keeps their definitions in one place for the writable server.
  if (source.readOnly) {
    for (const tool of [indexCode, indexDocs, ingestFeedback]) tool.remove();
  }

  return server;
}
