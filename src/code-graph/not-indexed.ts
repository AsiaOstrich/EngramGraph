// SPDX-License-Identifier: MIT
// implements XSPEC-560 (R1)
/**
 * The files an index run saw and did not read, because no supported language covers their type. The run says them once,
 * on the terminal; recorded per root in the parse-health manifest, `blindspots`, `doctor` and the queries can say them
 * later, so that an answer is not read as one about the whole project.
 *
 * Pure: no disk, no graph. `parse-manifest.ts` stores {@link NotIndexedRecord}; this reads it back.
 */
import { MCP_INDEX_ROOT, type ParseManifest } from "./parse-manifest.js";

export interface ExtensionCount {
  /** Lower-cased, with its dot (`.aspx`); `(none)` for a file without one. */
  ext: string;
  count: number;
}

/** How many files were seen and not read, and of which types (every type, the most common first). */
export interface NotIndexedRecord {
  files: number;
  extensions: ExtensionCount[];
}

/** What `blindspots` and `doctor` say: the counts of the roots that recorded them, and the roots that did not. */
export interface NotIndexedReport {
  /** Absent, with `extensions`, when no root recorded anything: unknown is not 0. */
  files?: number;
  extensions?: ExtensionCount[];
  /** The roots indexed by an egr that did not record the files it could not read. */
  unknownRoots?: string[];
  /** Present with `unknownRoots`: why the numbers are missing, or do not cover them, and what to run. */
  unknown?: string;
}

/**
 * The types of file that refer to code or are referred to by it: pages, templates, styles and SQL. A query says that
 * such files were not read, because code can be used from one of them; documents, data and pictures are left to
 * `blindspots`, or every answer of every project would carry the warning. The one place the list is.
 */
export const CODE_RELATED_EXTENSIONS: readonly string[] = Object.freeze([
  // pages
  ".aspx", ".ascx", ".master", ".ashx", ".asmx", ".asax", ".asp", ".cshtml", ".vbhtml", ".razor", ".xaml",
  ".html", ".htm", ".xhtml", ".jsp", ".jspf", ".jspx", ".vue", ".svelte", ".astro",
  // templates
  ".ejs", ".hbs", ".handlebars", ".mustache", ".pug", ".jade", ".njk", ".twig", ".liquid", ".erb", ".haml", ".slim",
  ".jinja", ".jinja2", ".j2", ".tmpl", ".gotmpl", ".gohtml", ".tpl", ".ftl", ".vm",
  // styles
  ".css", ".scss", ".sass", ".less", ".styl",
  // SQL
  ".sql",
]);

const CODE_RELATED: ReadonlySet<string> = new Set(CODE_RELATED_EXTENSIONS);

const byCount = (a: ExtensionCount, b: ExtensionCount): number => b.count - a.count || (a.ext < b.ext ? -1 : a.ext > b.ext ? 1 : 0);

/** The record of one run, from the files its walk did not read. */
export function notIndexedRecord(files: ReadonlyArray<{ ext: string }>): NotIndexedRecord {
  const counts = new Map<string, number>();
  for (const f of files) counts.set(f.ext, (counts.get(f.ext) ?? 0) + 1);
  return { files: files.length, extensions: [...counts].map(([ext, count]) => ({ ext, count })).sort(byCount) };
}

/** The roots of the manifest added up: what they recorded, and which of them recorded nothing. */
function sum(manifest: ParseManifest): { record: NotIndexedRecord; recorded: number; unknownRoots: string[] } {
  const counts = new Map<string, number>();
  const unknownRoots: string[] = [];
  let recorded = 0;
  let files = 0;
  for (const [root, run] of Object.entries(manifest.runs ?? {})) {
    // The MCP `index_code` record is not a directory that was walked, so it has nothing to say either way.
    if (root === MCP_INDEX_ROOT) continue;
    if (!run.notIndexed) {
      unknownRoots.push(root);
      continue;
    }
    recorded += 1;
    files += run.notIndexed.files;
    for (const e of run.notIndexed.extensions) counts.set(e.ext, (counts.get(e.ext) ?? 0) + e.count);
  }
  return { record: { files, extensions: [...counts].map(([ext, count]) => ({ ext, count })).sort(byCount) }, recorded, unknownRoots: unknownRoots.sort() };
}

/** What `blindspots` and `doctor` report, or `undefined` when every root recorded that it read everything (or there is no root). */
export function notIndexedReport(manifest: ParseManifest | null): NotIndexedReport | undefined {
  if (!manifest) return undefined;
  const { record, recorded, unknownRoots } = sum(manifest);
  if (unknownRoots.length === 0) return record.files > 0 ? record : undefined;
  return {
    ...(recorded > 0 ? record : {}),
    unknownRoots,
    unknown: "the egr that indexed did not record the files it could not read, so how many there are is not known; run `egr index <dir>` again to record it",
  };
}

/** What a query says: only the code-related types, and `undefined` when there is none (or nothing was recorded). */
export function codeRelatedNotIndexed(manifest: ParseManifest): NotIndexedRecord | undefined {
  const extensions = sum(manifest).record.extensions.filter((e) => CODE_RELATED.has(e.ext));
  if (extensions.length === 0) return undefined;
  return { files: extensions.reduce((n, e) => n + e.count, 0), extensions };
}

const listed = (extensions: readonly ExtensionCount[]): string => extensions.map((e) => `${e.ext} ${e.count}`).join(", ");

/** The line a query prints after its answer. */
export function notIndexedNote(r: NotIndexedRecord): string {
  return `⚠ not indexed: ${r.files} file(s) of types egr does not read (${listed(r.extensions)}) — this answer did not look in them (\`egr blindspots\` lists every type)`;
}

/** The lines `blindspots` and `doctor` print; empty when there is nothing to report. */
export function notIndexedLines(r: NotIndexedReport | undefined): string[] {
  if (!r) return [];
  const lines: string[] = [];
  if (r.files !== undefined && r.files > 0) {
    lines.push(`not indexed: ${r.files} file(s) of types egr does not read, so no query looks in them: ${listed(r.extensions ?? [])}`);
  }
  if (r.unknownRoots && r.unknownRoots.length > 0) {
    const roots = r.unknownRoots.slice(0, 3).join(", ") + (r.unknownRoots.length > 3 ? `, and ${r.unknownRoots.length - 3} more` : "");
    lines.push(`not indexed: unknown for ${roots} — ${r.unknown ?? ""}`);
  }
  return lines;
}
