// SPDX-License-Identifier: MIT
// implements XSPEC-560 (R4)
/**
 * `egr page-refs <static file>` — which pages pull in this script or stylesheet.
 *
 * Found when asked, by reading the pages of the indexed folders from disk: nothing is added to the graph or to the time
 * an index takes, and the graph is not opened. The parse-health manifest gives the folders and the `--exclude` patterns,
 * and the walk is the one `egr index` uses.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { compileExcludes } from "./exclude.js";
import { walkFiles } from "./walk.js";
import { MCP_INDEX_ROOT, readManifest } from "../code-graph/parse-manifest.js";
import { namesFile, pageSyntax, tagReferences, urlKind } from "../code-graph/page-tags.js";
import { realPath, toPosixPath } from "../code-graph/path-utils.js";

/** The types read for references. */
export const PAGE_EXTENSIONS: readonly string[] = Object.freeze([".aspx", ".ascx", ".master", ".cshtml", ".html", ".htm"]);

/** A page larger than this is not read, and is named. */
export const MAX_PAGE_BYTES = 2_000_000;

/** On every answer, so that an empty list is not read as "nothing uses the file". */
export const PAGE_REFS_NOTE =
  "Only <script src> and <link href> written in pages are read. Not found: bundling configuration (for example BundleConfig), " +
  "ScriptReference controls, scripts or styles added by code while the page runs, imports from CSS or JavaScript, and " +
  "a / or ~/ URL served from a folder that is not above the page (a virtual directory, a mapped static folder). " +
  "An empty list does not mean nothing uses the file.";

/** The part of {@link PAGE_REFS_NOTE} that still fits in the smallest answer under a size limit. */
export const PAGE_REFS_SHORT_NOTE = "Not found: bundles, scripts added by code. An empty list is not proof of no use.";

/** Said on a `/` or `~/` URL that more than one folder above the page could answer. */
export const AMBIGUOUS_ROOT_REASON = "more than one folder above the page holds this path, and nothing says which of them the URL starts from";

export class PageRefsError extends Error {}

export interface PageReference {
  /** The page, relative to its indexed folder, `/`-separated. */
  page: string;
  /** The indexed folder; only when the graph holds more than one. */
  root?: string;
  line: number;
  /** As written, query string and all. */
  url: string;
  /** `resolved`: the URL leads to this file. `name-only`: it may, and could not be shown to: see `reason`. */
  match: "resolved" | "name-only";
  /** Why a `name-only` entry whose URL is a fixed `/` or `~/` path; absent for a URL with a part known only at run time. */
  reason?: string;
}

export interface PageRefsResult {
  /** The file asked about, relative to its indexed folder. */
  file: string;
  root: string;
  /** `incomplete` when a page could not be read: the lists may be short. */
  status: "ok" | "incomplete";
  resolved: PageReference[];
  nameOnly: PageReference[];
  pagesRead: number;
  unreadable: Array<{ page: string; root?: string; reason: string }>;
  note: string;
}

/** The text of a page; throws, with the reason, for one that is too large. Visual Studio saves UTF-16 with a byte order mark. */
function readPage(path: string): string {
  const size = statSync(path).size;
  if (size > MAX_PAGE_BYTES) throw new Error(`larger than ${MAX_PAGE_BYTES} bytes (${size}), not read`);
  const bytes = readFileSync(path);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  return bytes.toString("utf8");
}

/**
 * The file at `path` under `base`, as the disk spells it, matching a name that is not there without regard to letter
 * case (as IIS serves it). `undefined` when there is no such file.
 */
function fileFinder(): (base: string, path: string) => string | undefined {
  const listings = new Map<string, string[]>();
  const names = (dir: string): string[] => {
    let found = listings.get(dir);
    if (!found) {
      try {
        found = readdirSync(dir);
      } catch {
        found = [];
      }
      listings.set(dir, found);
    }
    return found;
  };
  return (base, path) => {
    const parts: string[] = [];
    let at = base;
    for (const part of path.split("/")) {
      if (part === "" || part === ".") continue;
      if (part === "..") {
        at = dirname(at);
        continue;
      }
      const here = names(at);
      const name = here.includes(part) ? part : here.find((n) => n.toLowerCase() === part.toLowerCase());
      if (name === undefined) return undefined;
      at = join(at, name);
      parts.push(name);
    }
    return parts.length > 0 && statSync(at, { throwIfNoEntry: false })?.isFile() ? at : undefined;
  };
}

const decoded = (path: string): string => {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
};

const inside = (root: string, path: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/** The folders of the graph: every indexed root (the MCP `index_code` record is not one) with what its index left out. */
function indexedRoots(manifestPath: string): Array<{ root: string; exclude?: string[] }> {
  const manifest = readManifest(manifestPath);
  if (!manifest && existsSync(manifestPath)) throw new PageRefsError(`the parse-health manifest cannot be read (${manifestPath}); run \`egr index <dir>\` again`);
  const roots = Object.entries(manifest?.runs ?? {})
    .filter(([root]) => root !== MCP_INDEX_ROOT)
    .map(([root, run]) => ({ root, exclude: run.exclude }));
  if (roots.length === 0) throw new PageRefsError("no folder has been indexed into this graph, so there are no pages to look in; run `egr index <dir>` first");
  return roots;
}

/** The file the caller means: from where they stand, else relative to an indexed folder. Throws when there is none, or several. */
function targetOf(file: string, cwd: string, roots: readonly string[]): { abs: string; root: string } {
  const real = (p: string): string | undefined => (statSync(p, { throwIfNoEntry: false })?.isFile() ? realPath(p) : undefined);
  const rootOf = (p: string): string | undefined => roots.filter((r) => inside(r, p)).sort((a, b) => b.length - a.length)[0];
  const here = real(isAbsolute(file) ? file : resolve(cwd, file));
  const hereRoot = here === undefined ? undefined : rootOf(here);
  if (here !== undefined && hereRoot !== undefined) return { abs: here, root: hereRoot };
  const under = isAbsolute(file) ? [] : [...new Set(roots.map((r) => real(resolve(r, file))).filter((p): p is string => p !== undefined))];
  if (under.length === 1) return { abs: under[0]!, root: rootOf(under[0]!)! };
  if (under.length > 1) throw new PageRefsError(`"${file}" is in more than one indexed folder; give one of these paths:\n  ${under.join("\n  ")}`);
  if (here !== undefined) throw new PageRefsError(`"${file}" is not under an indexed folder (${roots.join(", ")})`);
  throw new PageRefsError(`no file "${file}": looked from ${cwd} and in the indexed folder(s) ${roots.join(", ")}`);
}

export function pageRefs(manifestPath: string, file: string, cwd: string = process.cwd()): PageRefsResult {
  const recorded = indexedRoots(manifestPath);
  // Outer folders first: where indexed folders hold each other, a page is read once, through the outermost one that
  // walks it, whatever order they were indexed in.
  const roots = recorded
    .map((r) => ({ ...r, real: existsSync(r.root) ? realPath(r.root) : undefined }))
    .sort((a, b) => (a.real ?? a.root).length - (b.real ?? b.root).length);
  const target = targetOf(file, cwd, roots.map((r) => r.real).filter((r): r is string => r !== undefined));
  const targetName = target.abs.slice(target.abs.lastIndexOf(sep) + 1);
  const find = fileFinder();
  const several = roots.length > 1;

  const resolved: PageReference[] = [];
  const nameOnly: PageReference[] = [];
  /** Whether a folder is where an application starts: what `~/` is relative to. */
  const appRoot = (dir: string): boolean => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return false;
    }
    return names.some((n) => /\.(cs|vb)proj$/i.test(n) || n.toLowerCase() === "global.asax" || n === "wwwroot");
  };
  /** The outermost indexed folder that holds a page: as far up as `~/` and `/` are looked for, whoever walked it. */
  const outermost = (abs: string): string | undefined => roots.find((r) => r.real !== undefined && inside(r.real, abs))?.real;
  const unreadable: PageRefsResult["unreadable"] = [];
  const seen = new Set<string>();
  let pagesRead = 0;

  /**
   * Where `path`, written in the page at `pageDir` under `root`, leads: `yes`, to the file asked about; `maybe`, to it
   * or to another one and nothing says which; `no`.
   *
   * `~/` starts at the application root and `/` at the web site's root; either may be any folder between the indexed
   * one and the page. With one folder holding the path there is no choice. With several, a marker of an application
   * root decides `~/`; nothing decides `/`, since an application may sit below the site's root. Taking the nearest would
   * call `/css/site.css` of a page in `admin/` the file in `admin/css/`.
   */
  const leadsTo = (root: string, pageDir: string, path: string): "yes" | "maybe" | "no" => {
    const url = decoded(path.replace(/\\/g, "/"));
    const ofApplication = url.startsWith("~/");
    const rooted = ofApplication ? url.slice(2) : url.startsWith("/") ? url.slice(1) : undefined;
    if (rooted === undefined) return find(pageDir, url) === target.abs ? "yes" : "no";
    const held = new Set<string>();
    let application: string | undefined;
    let marked = false;
    for (let base = pageDir; inside(root, base); base = dirname(base)) {
      // `wwwroot` is where ASP.NET Core serves from.
      const served = find(base, `wwwroot/${rooted}`);
      const found = served ?? find(base, rooted);
      if (served !== undefined) held.add(served);
      else if (found !== undefined) held.add(found);
      if (ofApplication && !marked && appRoot(base)) {
        marked = true;
        application = found;
      }
      if (base === root) break;
    }
    if (!held.has(target.abs)) return "no";
    if (held.size === 1) return "yes";
    if (application === undefined) return "maybe";
    return application === target.abs ? "yes" : "no";
  };

  for (const { root, real, exclude } of roots) {
    const where = several ? { root } : {};
    if (real === undefined) {
      unreadable.push({ page: ".", root, reason: "the indexed folder is no longer there" });
      continue;
    }
    const walk = walkFiles(real, PAGE_EXTENSIONS, { exclude: exclude?.length ? compileExcludes(exclude) : undefined, foldCase: true, read: readPage, onlyMatching: true });
    const isPage = (path: string): boolean => PAGE_EXTENSIONS.some((e) => path.toLowerCase().endsWith(e));
    for (const u of walk.unreadable.filter((u) => isPage(u.path))) {
      if (seen.has(join(real, u.path))) continue;
      seen.add(join(real, u.path));
      unreadable.push({ page: toPosixPath(u.path), ...where, reason: u.reason });
    }
    for (const page of walk.files) {
      const abs = join(real, page.path);
      if (seen.has(abs)) continue; // two indexed folders can hold each other
      seen.add(abs);
      pagesRead += 1;
      const syntax = pageSyntax(page.path);
      for (const ref of tagReferences(page.source, syntax)) {
        const url = urlKind(ref.url, syntax);
        const entry = { page: page.path, ...where, line: ref.line, url: ref.url };
        const leads = url.kind === "path" ? leadsTo(outermost(abs) ?? real, dirname(abs), url.path) : "no";
        if (leads === "yes") resolved.push({ ...entry, match: "resolved" });
        else if (leads === "maybe") nameOnly.push({ ...entry, match: "name-only", reason: AMBIGUOUS_ROOT_REASON });
        else if (url.kind === "variable" && namesFile(url.path, targetName)) nameOnly.push({ ...entry, match: "name-only" });
      }
    }
  }

  const order = (a: PageReference, b: PageReference): number =>
    (a.root ?? "").localeCompare(b.root ?? "") || (a.page < b.page ? -1 : a.page > b.page ? 1 : a.line - b.line);
  return {
    file: toPosixPath(relative(target.root, target.abs)),
    root: target.root,
    status: unreadable.length > 0 ? "incomplete" : "ok",
    resolved: resolved.sort(order),
    nameOnly: nameOnly.sort(order),
    pagesRead,
    unreadable,
    note: PAGE_REFS_NOTE,
  };
}

const MAX_LISTED_UNREADABLE = 20;

export function formatPageRefs(r: PageRefsResult): string {
  const lines = [`page-refs ${r.file}: ${r.resolved.length} resolved, ${r.nameOnly.length} name-only (${r.pagesRead} page(s) read)`];
  const list = (title: string, refs: readonly PageReference[]): void => {
    if (refs.length === 0) return;
    lines.push("", title);
    for (const x of refs) lines.push(`  ${x.root ? `${x.root}${sep}` : ""}${x.page}:${x.line}  ${x.url}${x.reason ? `  (${x.reason})` : ""}`);
  };
  list("resolved (the URL leads to this file):", r.resolved);
  list("name-only (may be this file: part of the URL is known only at run time, or the reason after it):", r.nameOnly);
  if (r.unreadable.length > 0) {
    lines.push("", `INCOMPLETE — not read, so the lists may be short (${r.unreadable.length}):`);
    for (const u of r.unreadable.slice(0, MAX_LISTED_UNREADABLE)) lines.push(`  ${u.root ? `${u.root}${sep}` : ""}${u.page}: ${u.reason}`);
    if (r.unreadable.length > MAX_LISTED_UNREADABLE) lines.push(`  … and ${r.unreadable.length - MAX_LISTED_UNREADABLE} more (--json lists them all)`);
  }
  lines.push("", r.note);
  return lines.join("\n");
}
