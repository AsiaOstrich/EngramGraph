// implements XSPEC-457
/**
 * "Is the thing you asked about in the graph at all?" — kept apart from the
 * queries that answer questions about it (XSPEC-457 R4).
 *
 * `callers(X)` returns `[]` for two situations that mean opposite things:
 * X is in the graph and nobody calls it (safe to delete), or X is not in the
 * graph at all (a typo, another repo, never indexed — nothing is known). Both
 * printed `(none)` and exited 0, so a mistyped name read as "no callers, safe
 * to delete". `top BogusLabel` already refuses an input that names nothing;
 * this gives the symbol-, spec- and node-keyed queries the same refusal.
 *
 * The check is a separate function on purpose: `callers()`/`callees()` are
 * public API and also back the REST routes, so their return type stays as it
 * was and each entry point asks this module first.
 */

import type { GraphConnection } from "../graph-db/connection.js";
import { NODE_TABLES } from "../graph-db/schema.js";
import { functionDefinitions } from "./query.js";

/** What kind of thing the caller named. */
export type LookupKind = "function" | "spec" | "node" | "module";

/** The named input is not in the graph. Mapped to a non-zero exit by the CLI, to `isError` by MCP. */
export class NotInGraphError extends Error {
  readonly kind: LookupKind;
  readonly query: string;
  readonly suggestions: string[];

  constructor(kind: LookupKind, query: string, suggestions: string[], label?: string) {
    super(notInGraphMessage(kind, query, suggestions, label));
    this.name = "NotInGraphError";
    this.kind = kind;
    this.query = query;
    this.suggestions = suggestions;
  }
}

function notInGraphMessage(kind: LookupKind, query: string, suggestions: string[], label?: string): string {
  const what =
    kind === "function"
      ? `no function named "${query}" is in the graph`
      : kind === "spec"
        ? `no spec with id "${query}" is in the graph`
        : kind === "module"
          ? `no module with path "${query}" is in the graph`
          : `no ${label ? `${label} ` : ""}node with id "${query}" is in the graph`;
  const meaning =
    kind === "function"
      ? ` — this is not the same as "nothing calls it"; the graph knows nothing about this name`
      : "";
  const didYouMean = suggestions.length ? ` Did you mean: ${suggestions.join(", ")}?` : "";
  const next =
    kind === "function"
      ? " Check the spelling, or index the directory that defines it (`egr index <dir>`)."
      : kind === "module"
        ? " Check the path, or index the directory that contains it (`egr index <dir>`)."
        : " Check the id, or index the directory that contains it (`egr index <dir> --docs`).";
  return `${what}${meaning}.${didYouMean}${next}`;
}

/** Levenshtein distance, bounded: returns `max + 1` as soon as it cannot be within `max`. */
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
      cur.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length]!;
}

/**
 * A candidate must be at least this fraction as long as the longer of the two
 * strings to count as "near" (XSPEC-457 R6). Without it every one-letter name
 * is a substring of almost any query, so `callers NoSuchFunctionXyz` was told
 * "Did you mean: n, t, T, u, on?" — names with nothing in common with the
 * input, which reads as a broken tool rather than as help.
 */
const MIN_LENGTH_RATIO = 0.5;

/**
 * Rank candidate names by closeness to `query`: case-insensitive equal, then
 * prefix/substring (either direction), then small edit distance. A candidate
 * far shorter (or longer) than the query is never near, whichever rule would
 * have matched it; when nothing is near the result is `[]` and the caller
 * prints no suggestion at all. Pure — the graph lookups below only feed it.
 */
export function rankSimilar(query: string, candidates: Iterable<string>, limit = 5): string[] {
  const q = query.toLowerCase();
  const maxEdit = Math.max(1, Math.min(3, Math.floor(q.length / 4)));
  const scored: Array<{ name: string; score: number }> = [];
  for (const name of new Set(candidates)) {
    if (!name || name === query) continue;
    const n = name.toLowerCase();
    let score: number | null = null;
    if (n === q) score = 0;
    else {
      const shorter = Math.min(q.length, n.length);
      const longer = Math.max(q.length, n.length);
      if (shorter / longer < MIN_LENGTH_RATIO) continue;
      if (n.startsWith(q) || q.startsWith(n)) score = 1;
      else if (n.includes(q) || q.includes(n)) score = 2;
      else {
        const d = editDistance(q, n, maxEdit);
        // `d * 2 < shorter`: fewer than half of the shorter name's characters
        // may need changing, so a 3-letter name is never "near" through a
        // two-letter edit.
        if (d <= maxEdit && d * 2 < shorter) score = 2 + d;
      }
    }
    if (score !== null) scored.push({ name, score });
  }
  return scored
    .sort((a, b) => a.score - b.score || a.name.length - b.name.length || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map((s) => s.name);
}

/** Near-miss names for a function symbol, or `[]` when nothing is close. */
export async function suggestSymbols(conn: GraphConnection, name: string, limit = 5): Promise<string[]> {
  const rows = await conn.query(`MATCH (f:Function) RETURN DISTINCT f.name AS name`);
  return rankSimilar(name, rows.map((r) => String(r.name)), limit);
}

/** Near-miss ids for a spec. */
export async function suggestSpecs(conn: GraphConnection, id: string, limit = 5): Promise<string[]> {
  const rows = await conn.query(`MATCH (s:Spec) RETURN s.id AS id`);
  return rankSimilar(id, rows.map((r) => String(r.id)), limit);
}

/**
 * Throws {@link NotInGraphError} unless a Function with exactly this name
 * exists. Returns the files that define it — the same answer
 * `definitionFiles()` gives, so a caller that needs both asks once.
 */
export async function requireFunction(conn: GraphConnection, name: string): Promise<string[]> {
  const files = await filesDefining(conn, name);
  if (files === null) throw new NotInGraphError("function", name, await suggestSymbols(conn, name));
  return files;
}

/** The files that define a Function of exactly this name, or `null` when there is no such Function. */
async function filesDefining(conn: GraphConnection, name: string): Promise<string[] | null> {
  const rows = await conn.query(`MATCH (f:Function {name: $name}) RETURN DISTINCT f.file AS file`, { name });
  if (rows.length === 0) return null;
  return rows.map((r) => String(r.file)).filter((f) => f && f !== "null");
}

// --- the name a callers/callees question is answered for --------------------
//
// `requireFunction` takes the name as it is written. The two read-only call
// chain entry points (`egr callers` / `egr callees` and the MCP tool
// `call_chain`) ask `resolveFunction` instead, which also reads `Class.method`
// and takes a near name when there is only one it can be. Nothing that writes
// to the graph goes through it.

/** What a call chain question is answered for. */
export interface ResolvedFunction {
  /** The function name asked of the graph. */
  name: string;
  /** The files that define what is asked about. */
  files: string[];
  /** What was asked, only when it is not `name`. */
  requested?: string;
  /** With `Class.method`: the Function nodes that are that method. */
  ids?: string[];
  /** True when no function has the requested name and `name` is the one near name. */
  substituted?: boolean;
  /** A sentence that must be shown with the answer. */
  note?: string;
  /** With a `note` about definitions or calls the answer can lack: the same warning, short, for an answer cut to a size. */
  shortNote?: string;
}

/** A `Class.method` question the graph cannot answer; the message says why. */
export class QualifiedNameError extends NotInGraphError {
  constructor(query: string, message: string) {
    super("function", query, []);
    this.name = "QualifiedNameError";
    this.message = message;
  }
}

/** `A.save`, `A::save`, `A#save`. A `#` right after a separator belongs to the name (a JavaScript `#private` method). */
const QUALIFIER = /::|\.|(?<![.:])#/;

/** The class path (joined with ".") and the method of a qualified name, or `null` when the name is not one. */
export function splitQualified(query: string): { classPath: string; method: string } | null {
  if (/\s/.test(query)) return null;
  const parts = query.split(QUALIFIER);
  if (parts.length < 2 || parts.some((p) => p === "")) return null;
  return { classPath: parts.slice(0, -1).join("."), method: parts.at(-1)! };
}

/**
 * Languages where a method can be written outside its class (a Go method, a C++
 * `A::save` out of line, a Kotlin extension function). The graph then holds the
 * function with no class, so whose method it is cannot be told.
 */
const OUTSIDE_CLASS: Array<[family: string, extensions: RegExp]> = [
  ["go", /\.go$/i],
  ["cpp", /\.(?:cpp|cc|cxx|hpp|h|hh)$/i],
  ["kotlin", /\.(?:kt|kts)$/i],
];
const outsideFamily = (file: string): string | undefined => OUTSIDE_CLASS.find(([, ext]) => ext.test(file))?.[0];

interface MethodRow {
  id: string;
  name: string;
  file: string;
  line: number | null;
  /** The scopes the function is written in (`Outer.A`), `""` for none. */
  owner: string;
}

async function functionRows(conn: GraphConnection, where: string, params: Record<string, string | string[]>): Promise<MethodRow[]> {
  const rows = await conn.query(
    `MATCH (f:Function) WHERE ${where}
     RETURN f.id AS id, f.name AS name, f.file AS file, f.start_line AS line
     ORDER BY file, line, id`,
    params,
  );
  return rows.map((r) => {
    const id = String(r.id);
    const name = String(r.name);
    const file = String(r.file);
    // the id is `<file>#<scope>.<name>`
    const scoped = id.startsWith(`${file}#`) ? id.slice(file.length + 1) : "";
    const owner = scoped.endsWith(`.${name}`) ? scoped.slice(0, -(name.length + 1)) : "";
    return { id, name, file, line: r.line == null ? null : Number(r.line), owner };
  });
}

const ownedBy = (row: MethodRow, classPath: string): boolean => row.owner === classPath || row.owner.endsWith(`.${classPath}`);
const at = (row: MethodRow): string => (row.line === null ? row.file : `${row.file}:${row.line}`);

/** `file:line` of every definition behind these rows: one row can stand for several (`definition_lines`). */
async function allLines(conn: GraphConnection, name: string, rows: readonly MethodRow[]): Promise<string[]> {
  const ids = new Set(rows.map((r) => r.id));
  return (await functionDefinitions(conn, name))
    .filter((d) => ids.has(d.id))
    .map((d) => (d.startLine === null ? d.file : `${d.file}:${d.startLine}`));
}

/** At most `limit` of the items, and how many are left. */
function some(items: string[], limit = 5): string {
  return items.slice(0, limit).join(", ") + (items.length > limit ? ` (+${items.length - limit} more)` : "");
}

/**
 * The rows that are a method of a class. A scope in an id can also be a function
 * (`{ close() {} }` returned by `watch`), which is no class: the innermost scope
 * has to be a Class node of the same file.
 */
async function methodsOfClasses(conn: GraphConnection, rows: readonly MethodRow[]): Promise<MethodRow[]> {
  const scoped = rows.filter((r) => r.owner !== "");
  if (scoped.length === 0) return [];
  const classes = await conn.query(`MATCH (c:Class) WHERE c.file IN $files RETURN c.name AS name, c.file AS file`, {
    files: [...new Set(scoped.map((r) => r.file))],
  });
  const held = new Set(classes.map((c) => `${String(c.file)}\n${String(c.name)}`));
  return scoped.filter((r) => held.has(`${r.file}\n${r.owner.split(".").at(-1)!}`));
}

/** The files whose calls are linked by the receiver's class or the caller's own; elsewhere by the name alone. */
const RECEIVER_READ = /\.(?:py|pyi|ts|tsx|mts|cts|js|jsx|mjs|cjs|cs|java|php|rb)$/i;

const CANNOT_TELL = "a method written outside its class (Go, C++, Kotlin extension) is in the graph without its type";

async function resolveQualified(
  conn: GraphConnection,
  query: string,
  classPath: string,
  method: string,
): Promise<ResolvedFunction | null> {
  const rows = await functionRows(conn, "f.name = $name", { name: method });
  const className = classPath.split(".").at(-1)!;
  const classRows = await conn.query(`MATCH (c:Class {name: $name}) RETURN DISTINCT c.file AS file`, { name: className });
  const classFiles = new Set(classRows.map((r) => String(r.file)));
  const families = new Set([...classFiles].map(outsideFamily).filter((f) => f !== undefined));

  const methods = rows.filter((r) => ownedBy(r, classPath) && classFiles.has(r.file));
  const outside = rows.filter((r) => r.owner === "" && families.has(outsideFamily(r.file)!));

  if (methods.length > 0) {
    const notes: string[] = [];
    if (outside.length > 0) {
      notes.push(
        `"${method}" is also written outside a class at ${some(await allLines(conn, method, outside))}; ${CANNOT_TELL}, ` +
          `so whether that is ${classPath}'s is not known and it is not in this answer.`,
      );
    }
    // where calls are linked by name, a file with two methods of the name gives every call in it to one of them
    const byName = methods.filter((m) => !RECEIVER_READ.test(m.file) && rows.some((r) => r.file === m.file && r.id !== m.id));
    if (byName.length > 0) {
      notes.push(
        `calls of "${method}" inside ${some([...new Set(byName.map((m) => m.file))])} are linked by name only, and the file ` +
          `has more than one "${method}": callers can be missing here or belong to the other one.`,
      );
    }
    const note = notes.join(" ");
    const shortNote = "calls may be missing or mixed up; ask without maxTokens";
    return {
      name: method,
      requested: query,
      ids: [...new Set(methods.map((r) => r.id))],
      files: [...new Set(methods.map((r) => r.file))],
      ...(note ? { note, shortNote } : {}),
    };
  }

  const head = `no function named "${query}" is in the graph`;
  const inClasses = await methodsOfClasses(conn, rows);
  const elsewhere = some(inClasses.map((r) => `${r.owner} (${at(r)})`));

  if (classFiles.size > 0) {
    const members = (await functionRows(conn, "f.file IN $files", { files: [...classFiles] })).filter((r) => ownedBy(r, classPath));
    const names = [...new Set(members.map((r) => r.name))];
    const near = rankSimilar(method, names);
    const listed = some([...near, ...names.filter((n) => !near.includes(n))]);
    if (outside.length > 0) {
      throw new QualifiedNameError(
        query,
        `cannot tell whether "${method}" belongs to "${classPath}": ${CANNOT_TELL}. ` +
          `"${method}" is defined at ${some(await allLines(conn, method, outside))}, and every definition of one name in a file shares one node. ` +
          `Ask for "${method}" (with a file to narrow it); that answer is not limited to "${classPath}".` +
          (names.length > 0 ? ` Methods written inside ${classPath}: ${listed}.` : ""),
      );
    }
    // `Outer.Inner` is only known from the functions written in it: a Class node has its own name alone
    if (members.length > 0 || classPath === className) {
      const none = families.size > 0
        ? `The graph does not tie a method written outside its class to the type, so it lists none for it.`
        : `The graph lists no method for it.`;
      throw new QualifiedNameError(
        query,
        `${head}: class "${classPath}" is in the graph (${some([...classFiles].sort())}), but it has no method "${method}" there ` +
          `(inherited methods are not listed). ${names.length > 0 ? `Methods of ${classPath}: ${listed}.` : none}` +
          (elsewhere ? ` "${method}" is a method of: ${elsewhere}.` : ""),
      );
    }
  }

  if (rows.length === 0) return null;
  const inNoClass = rows.filter((r) => !inClasses.includes(r));
  const untyped = inNoClass.filter((r) => outsideFamily(r.file) !== undefined);
  const found = [
    elsewhere ? `"${method}" is a method of: ${elsewhere}.` : "",
    untyped.length > 0 ? `"${method}" is also defined at ${some(await allLines(conn, method, untyped))}; ${CANNOT_TELL}, so which type it belongs to is not known.` : "",
    inNoClass.length > untyped.length
      ? `"${method}" is a function in no class at ${some(inNoClass.filter((r) => !untyped.includes(r)).map(at))}.`
      : "",
  ].filter(Boolean);
  throw new QualifiedNameError(query, `${head}: no class "${classPath}" is known to have "${method}". ${found.join(" ")}`);
}

/**
 * A near name is taken in place of the asked one only when both are at least this
 * long. In a short name one or two changed letters are most often another
 * function, and the error with its "Did you mean" costs one more call.
 */
const MIN_SUBSTITUTE_LENGTH = 12;

/**
 * And only when at least this share of the longer name is unchanged (1 - edit
 * distance / length). `_decorative_infos_for_class` for
 * `_decorator_infos_for_class` is 0.89; `parseConfig` for `parseConfigFile`,
 * a longer name that is another function, is 0.73.
 */
const MIN_SIMILARITY = 0.85;

const words = (name: string): string[] =>
  name
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/**
 * Whether `candidate` can be taken for `query` without asking. This compares text,
 * it does not check spelling: `set_…` and `get_…`, `…_v1` and `…_v2`,
 * `_private` and `public`, `…transfer…` and `…transform…` are refused, but
 * `…_record` and `…_records` pass and can be two different functions. The
 * answer therefore has to say which name it is for.
 */
export function isSameNameMisspelt(query: string, candidate: string): boolean {
  if (Math.min(query.length, candidate.length) < MIN_SUBSTITUTE_LENGTH) return false;
  const [a, b] = [query.toLowerCase(), candidate.toLowerCase()];
  const longer = Math.max(a.length, b.length);
  if (1 - editDistance(a, b, longer) / longer < MIN_SIMILARITY) return false;
  if (/^_*/.exec(query)![0] !== /^_*/.exec(candidate)![0]) return false;
  if ((query.match(/\d+/g) ?? []).join() !== (candidate.match(/\d+/g) ?? []).join()) return false;
  const [x, y] = [words(query), words(candidate)];
  // the same letters written another way (`parse_config`, `parseConfig`)
  if (x.join("") === y.join("")) return true;
  return x.length === y.length && x.every((w, i) => beginsAlike(w, y[i]!));
}

/**
 * Whether the beginning two words share is at least 70% of the longer one:
 * `decorative`/`decorator` (7 of 10) yes, `transfer`/`transform` (6 of 9) no.
 * In whole numbers, so that exactly 70% is not lost to rounding.
 */
function beginsAlike(a: string, b: string): boolean {
  let shared = 0;
  while (shared < a.length && a[shared] === b[shared]) shared++;
  return shared * 10 >= Math.max(a.length, b.length) * 7;
}

/**
 * The function(s) a call chain question is about. A name the graph has is taken
 * as it is. Otherwise `Class.method` is read as that method (and never turned
 * into another class or name), and any other name is replaced by a near one only
 * when there is exactly one and it passes {@link isSameNameMisspelt}; the result
 * then says so. Throws {@link NotInGraphError} when none of these applies.
 */
export async function resolveFunction(conn: GraphConnection, query: string, file?: string): Promise<ResolvedFunction> {
  const files = await filesDefining(conn, query);
  if (files !== null) return { name: query, files };

  const qualified = splitQualified(query);
  if (qualified) {
    const found = await resolveQualified(conn, query, qualified.classPath, qualified.method);
    if (found) return found;
  }

  const suggestions = await suggestSymbols(conn, query);
  const [only] = suggestions;
  if (!qualified && suggestions.length === 1 && only !== undefined && isSameNameMisspelt(query, only)) {
    const defined = (await filesDefining(conn, only)) ?? [];
    // with a `file` the near name does not have, the answer stays "not in the graph"
    const wanted = file?.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
    if (wanted === undefined || defined.some((d) => d === wanted || d.endsWith(`/${wanted}`) || wanted.endsWith(`/${d}`))) {
      return {
        name: only,
        files: defined,
        requested: query,
        substituted: true,
        note: `no function named "${query}" is in the graph — these are the results for "${only}".`,
      };
    }
  }
  throw new NotInGraphError("function", query, suggestions);
}

/** Near-miss module paths (compared on the whole path and on the file name). */
export async function suggestModules(conn: GraphConnection, path: string, limit = 5): Promise<string[]> {
  const rows = await conn.query(`MATCH (m:Module) RETURN m.id AS id`);
  const ids = rows.map((r) => String(r.id));
  const base = (p: string) => p.split("/").pop() ?? p;
  const byBase = new Map<string, string[]>();
  for (const id of ids) byBase.set(base(id), [...(byBase.get(base(id)) ?? []), id]);
  const near = rankSimilar(base(path), byBase.keys(), limit);
  return near.flatMap((b) => byBase.get(b) ?? []).slice(0, limit);
}

/**
 * A spec was asked for, and the graph holds this id as another kind of node: `ADR-001` is there, as a Decision.
 * A {@link NotInGraphError} still (no SPEC with this id is in the graph, and a caller that catches that class keeps
 * catching it), with a message that does not say the id is unknown.
 */
export class NotASpecError extends NotInGraphError {
  readonly label: string;

  constructor(id: string, label: string, asker: string) {
    super("spec", id, []);
    this.name = "NotASpecError";
    this.label = label;
    this.message = `"${id}" is in the graph as a ${label} node, not a Spec — \`${asker}\` takes a spec id. To see what is connected to it, run \`egr related ${id}\`.`;
  }
}

/** Throws {@link NotASpecError} when `id` is not a Spec but some other kind of node has it. */
export async function refuseOtherKind(conn: GraphConnection, id: string, asker: string): Promise<void> {
  for (const table of NODE_TABLES) {
    if (table === "Spec") continue;
    const rows = await conn.query(`MATCH (n:${table} {id: $id}) RETURN n.id AS id LIMIT 1`, { id });
    if (rows.length > 0) throw new NotASpecError(id, table, asker);
  }
}

/**
 * Throws {@link NotInGraphError} unless a Spec with this id exists. `asker` is the command or tool that wanted it,
 * named in the message when the id turns out to be something else ({@link NotASpecError}).
 */
export async function requireSpec(conn: GraphConnection, id: string, asker = "this query"): Promise<void> {
  const rows = await conn.query(`MATCH (s:Spec {id: $id}) RETURN s.id AS id LIMIT 1`, { id });
  if (rows.length > 0) return;
  await refuseOtherKind(conn, id, asker);
  throw new NotInGraphError("spec", id, await suggestSpecs(conn, id));
}

/** True when any node table has a node with this id. */
export async function nodeExists(conn: GraphConnection, id: string): Promise<boolean> {
  for (const table of NODE_TABLES) {
    try {
      const rows = await conn.query(`MATCH (n:${table} {id: $id}) RETURN n.id AS id LIMIT 1`, { id });
      if (rows.length > 0) return true;
    } catch (err) {
      // A graph opened read-only may predate a table; it holds no node of that kind.
      if (!/Table \w+ does not exist/i.test(err instanceof Error ? err.message : String(err))) throw err;
    }
  }
  return false;
}

/** Throws {@link NotInGraphError} unless some node has this id. */
export async function requireNode(conn: GraphConnection, id: string): Promise<void> {
  if (await nodeExists(conn, id)) return;
  throw new NotInGraphError("node", id, []);
}
