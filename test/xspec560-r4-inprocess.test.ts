// SPDX-License-Identifier: MIT
// implements XSPEC-560 (R4)
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { formatPageRefs, MAX_PAGE_BYTES, PAGE_REFS_NOTE, pageRefs } from "../src/cli/page-refs.js";
import { namesFile, pageSyntax, pathPart, tagReferences, urlKind } from "../src/code-graph/page-tags.js";
import { MCP_INDEX_ROOT, upsertRun, writeManifest } from "../src/code-graph/parse-manifest.js";
import { realPath } from "../src/code-graph/path-utils.js";

const razor = pageSyntax("a.cshtml");
const aspx = pageSyntax("a.ASPX");
const plain = pageSyntax("a.html");

describe("XSPEC-560 R4: reading a page", () => {
  it("R4: which comment and code forms a page type has", () => {
    expect([plain, aspx, razor]).toEqual([{ aspx: false, razor: false }, { aspx: true, razor: false }, { aspx: false, razor: true }]);
  });

  it("R4: references with their lines; bodies of scripts, comments and other elements are left out", () => {
    const page = '<head>\n<link\n  rel="x"\n  href = "a.css">\n<a href="no.html">x</a>\n<script type="text/x">var s = "<script src=\'no.js\'>";</script>\n<script src=""></script>\n<script defer src=b.js></script>\n';
    expect(tagReferences(page, plain)).toEqual([{ line: 4, url: "a.css" }, { line: 8, url: "b.js" }]);
  });

  it("R4: a tag that is never closed, a value that is never closed and a lone < do not hide what follows or hang", () => {
    expect(tagReferences('a < b\n<div class="x"\n<script src="c.js"></script>', plain)).toEqual([{ line: 3, url: "c.js" }]);
    expect(tagReferences('<script src="open', plain)).toEqual([{ line: 1, url: "open" }]);
    expect(tagReferences("<link href=a.css /><script src=d.js", plain).map((r) => r.url)).toEqual(["a.css", "d.js"]);
    expect(tagReferences('<script src="@(x + ")")/e.js"></script><script src="@Url.Content("~/f.js")"></script><script src="@@g/h.js"></script>', razor).map((r) => r.url)).toEqual(['@(x + ")")/e.js', '@Url.Content("~/f.js")', "@@g/h.js"]);
    expect(tagReferences('<script @* note > *@ src="i.js"></script>', razor).map((r) => r.url)).toEqual(["i.js"]);
    expect(tagReferences('<script <%-- x > --%> src="j.js"></script>', aspx).map((r) => r.url)).toEqual(["j.js"]);
  });

  it("R4: what a URL is", () => {
    expect(urlKind("a/b.js?v=1#x", plain)).toEqual({ kind: "path", path: "a/b.js" });
    expect(urlKind("<%= ResolveUrl(\"~/b.js?v=2\") %>", aspx)).toEqual({ kind: "path", path: "~/b.js" });
    expect(urlKind("@Url.Content(\"~/b.js\")", razor)).toEqual({ kind: "path", path: "~/b.js" });
    expect(urlKind("lib/@@popper/p.js", razor)).toEqual({ kind: "path", path: "lib/@popper/p.js" });
    expect(urlKind("lib/@popper/p.js", plain)).toEqual({ kind: "path", path: "lib/@popper/p.js" });
    expect(urlKind("@Model.Root/b.js", razor).kind).toBe("variable");
    expect(urlKind("[[x]]/b.js", plain).kind).toBe("variable");
    for (const url of ["https://h/b.js", "//h/b.js", "data:text/css,a{}", "javascript:void(0)"]) expect(urlKind(url, plain), url).toEqual({ kind: "external" });
    expect(pathPart("<%= a ? b : c %>/x.js?v=<%= v %>", aspx)).toBe("<%= a ? b : c %>/x.js");
  });

  it("R4: a file name at the end of a variable URL, whole", () => {
    expect(namesFile("{{a}}/x.js", "x.js")).toBe(true);
    expect(namesFile("<%= P(\"X.JS\") %>", "x.js")).toBe(true);
    expect(namesFile("{{a}}/ax.js", "x.js")).toBe(false);
    expect(namesFile("{{a}}/x.json", "x.js")).toBe(false);
  });
});

describe("XSPEC-560 R4: the query over indexed folders", () => {
  let work: string;
  let manifest: string;
  let one: string;
  let two: string;
  const write = (root: string, file: string, text: string): void => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };

  beforeAll(() => {
    work = realPath(mkdtempSync(join(tmpdir(), "egr-x560-r4-")));
    one = join(work, "one");
    two = join(work, "two");
    write(one, "js/x.js", "");
    write(one, "a.html", '<script src="js/x.js"></script><script src="js%2Fx.js"></script><script src="js\\x.js"></script><script src="js/%.js"></script>');
    write(one, "old/b.html", '<script src="../js/x.js"></script>');
    write(one, "big.htm", " ".repeat(MAX_PAGE_BYTES + 1));
    write(two, "js/x.js", "");
    write(two, "c.html", '<script src="{{a}}/x.js"></script>');
    write(two, "own.html", '<script src="/js/x.js"></script>');
    write(two, "be.cshtml", "");
    writeFileSync(join(two, "be.cshtml"), Buffer.from([0xfe, 0xff, ...Buffer.from('<link href="~/js/x.js">', "utf16le").swap16()]));
    manifest = join(work, "g.parse-manifest.json");
    let m = upsertRun(null, one, "t", [], "1", ["old/**"]);
    m = upsertRun(m, two, "t", [], "1");
    m = upsertRun(m, MCP_INDEX_ROOT, "t", [], "1");
    m = upsertRun(m, join(work, "gone"), "t", [], "1");
    writeManifest(manifest, m);
  });
  afterAll(() => rmSync(work, { recursive: true, force: true }));

  it("R4: several roots: each entry names its folder, and what could not be read makes the answer incomplete", () => {
    const r = pageRefs(manifest, join(one, "js/x.js"), work);
    expect(r.resolved.map((x) => `${x.root}|${x.page}`)).toEqual([`${one}|a.html`, `${one}|a.html`, `${one}|a.html`]);
    expect(r.nameOnly.map((x) => `${x.root}|${x.page}`)).toEqual([`${two}|c.html`]);
    expect(r.status).toBe("incomplete");
    expect(r.unreadable.map((u) => `${u.root}|${u.page}`).sort()).toEqual([`${join(work, "gone")}|.`, `${one}|big.htm`].sort());
    const text = formatPageRefs(r);
    expect(text).toContain("INCOMPLETE");
    expect(text).toContain("big.htm");
    expect(text).toContain(PAGE_REFS_NOTE);
    expect(pageRefs(manifest, join(two, "js/x.js"), work).resolved.map((x) => x.page)).toEqual(["be.cshtml", "own.html"]);
  });

  it("R4: a list of unreadable pages longer than the text shows is cut with a count", () => {
    const r = pageRefs(manifest, join(one, "js/x.js"), work);
    const many = { ...r, unreadable: Array.from({ length: 25 }, (_, i) => ({ page: `p${i}.html`, reason: "x" })) };
    expect(formatPageRefs(many)).toContain("and 5 more");
  });

  it("R4: the file: from where you stand, else under an indexed folder; ambiguous, outside and missing are errors", () => {
    expect(pageRefs(manifest, "x.js", join(two, "js")).root).toBe(two);
    expect(() => pageRefs(manifest, "js/x.js", work)).toThrow("more than one indexed folder");
    write(work, "outside.js", "");
    expect(() => pageRefs(manifest, "outside.js", work)).toThrow("is not under an indexed folder");
    expect(() => pageRefs(manifest, "nothing.js", work)).toThrow('no file "nothing.js"');
    expect(() => pageRefs(join(work, "none.parse-manifest.json"), "x.js", work)).toThrow("egr index");
    const broken = join(work, "broken.parse-manifest.json");
    writeFileSync(broken, "{");
    expect(() => pageRefs(broken, "x.js", work)).toThrow("cannot be read");
  });
});
