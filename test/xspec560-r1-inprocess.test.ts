// SPDX-License-Identifier: MIT
// implements XSPEC-560 (R1)
import { describe, expect, it } from "vitest";

import { CODE_EXTS } from "../src/cli/run.js";
import { CODE_RELATED_EXTENSIONS, codeRelatedNotIndexed, notIndexedLines, notIndexedNote, notIndexedRecord, notIndexedReport } from "../src/code-graph/not-indexed.js";
import { MCP_INDEX_ROOT, type ParseManifest } from "../src/code-graph/parse-manifest.js";

const manifest = (runs: Record<string, unknown>): ParseManifest => ({ egrVersion: "0", grammarVersions: {}, runs }) as ParseManifest;
const run = (...exts: string[]) => ({ indexedAt: "", files: [], notIndexed: notIndexedRecord(exts.map((ext) => ({ ext }))) });

describe("XSPEC-560 R1: the counts of files that were not read", () => {
  it("R1: which types a query speaks of: pages, templates, styles and SQL, none of which egr reads", () => {
    expect([...CODE_RELATED_EXTENSIONS].sort()).toEqual(
      [
        ".asax", ".ascx", ".ashx", ".asmx", ".asp", ".aspx", ".astro", ".cshtml", ".css", ".ejs", ".erb", ".ftl", ".gohtml", ".gotmpl", ".haml", ".handlebars",
        ".hbs", ".htm", ".html", ".j2", ".jade", ".jinja", ".jinja2", ".jsp", ".jspf", ".jspx", ".less", ".liquid", ".master", ".mustache", ".njk", ".pug",
        ".razor", ".sass", ".scss", ".slim", ".sql", ".styl", ".svelte", ".tmpl", ".tpl", ".twig", ".vbhtml", ".vm", ".vue", ".xaml", ".xhtml",
      ],
    );
    expect(CODE_RELATED_EXTENSIONS.filter((e) => CODE_EXTS.includes(e))).toEqual([]);
  });

  it("R1: roots are added up, the most common type first; the index_code record is not a root", () => {
    const m = manifest({ "/a": run(".md", ".aspx", ".aspx"), "/b": run(".aspx", ".sql"), [MCP_INDEX_ROOT]: { indexedAt: "", files: [] } });
    expect(notIndexedReport(m)).toEqual({ files: 5, extensions: [{ ext: ".aspx", count: 3 }, { ext: ".md", count: 1 }, { ext: ".sql", count: 1 }] });
    expect(codeRelatedNotIndexed(m)).toEqual({ files: 4, extensions: [{ ext: ".aspx", count: 3 }, { ext: ".sql", count: 1 }] });
    expect(notIndexedNote(codeRelatedNotIndexed(m)!)).toContain("4 file(s) of types egr does not read (.aspx 3, .sql 1)");
  });

  it("R1: nothing to report when every root read everything, and unknown when none recorded", () => {
    expect(notIndexedReport(null)).toBeUndefined();
    expect(notIndexedReport(manifest({ "/a": run() }))).toBeUndefined();
    expect(codeRelatedNotIndexed(manifest({ "/a": run(".md") }))).toBeUndefined();
    const old = notIndexedReport(manifest({ "/a": { indexedAt: "", files: [] }, "/b": { indexedAt: "", files: [] }, "/c": { indexedAt: "", files: [] }, "/d": { indexedAt: "", files: [] } }))!;
    expect(old.files).toBeUndefined();
    expect(old.unknownRoots).toEqual(["/a", "/b", "/c", "/d"]);
    expect(notIndexedLines(old)).toEqual([expect.stringContaining("unknown for /a, /b, /c, and 1 more")]);
    expect(notIndexedLines(undefined)).toEqual([]);
    const mixed = notIndexedReport(manifest({ "/a": run(), "/b": { indexedAt: "", files: [] } }))!;
    expect([mixed.files, mixed.unknownRoots]).toEqual([0, ["/b"]]);
  });
});
