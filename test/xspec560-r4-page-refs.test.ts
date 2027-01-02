// SPDX-License-Identifier: MIT
// implements XSPEC-560 (R4)
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";
import { cleanEnv, ThrowawayRepo } from "./helpers/throwaway-repo.js";

/** XSPEC-560 R4: `egr page-refs` and the MCP tool `page_refs` say which pages pull in a script or stylesheet. */

const script = (src: string): string => `<script src="${src}"></script>\n`;

/** The pages of the spec's scenario, and the two scripts named `x.js`. */
const SITE: Record<string, string> = {
  "js/x.js": "function x() { return 1; }\n",
  "other/x.js": "function y() { return 2; }\n",
  "a.aspx": `<%@ Page Language="C#" %>\n<html>\n${script("~/js/x.js?v=3")}</html>\n`,
  "sub/b.html": script("../js/x.js"),
  "c.cshtml": `<div></div>\n${script('@Url.Content("~/js/x.js")')}`,
  "d.aspx": script("<%= cdn %>/x.js"),
  "e.html": script("other/x.js"),
  "f.html": `<!--\n${script("js/x.js")}-->\n`,
};

interface Ref {
  page: string;
  line: number;
  url: string;
  match: string;
  root?: string;
  reason?: string;
}
interface Answer {
  file: string;
  status: string;
  resolved: Ref[];
  nameOnly: Ref[];
  pagesRead: number;
  unreadable: Array<{ page: string; reason: string }>;
  note: string;
}

let built: BuiltEgr;
const repos: ThrowawayRepo[] = [];

function repo(files: Record<string, string | Buffer>, ...indexArgs: string[]): ThrowawayRepo {
  const r = new ThrowawayRepo(built.cli);
  repos.push(r);
  for (const [f, text] of Object.entries(files)) {
    r.write(f, "");
    writeFileSync(join(r.dir, f), text);
  }
  const i = r.egr(["index", r.dir, ...indexArgs]);
  if (i.status !== 0) throw new Error(`fixture index failed: ${i.stderr}`);
  return r;
}

beforeAll(() => {
  built = buildEgr();
});
afterAll(() => {
  built?.cleanup();
  for (const r of repos) r.remove();
});

function ask(r: ThrowawayRepo, file: string): Answer {
  const out = r.egr(["page-refs", file, "--json"]);
  if (out.status !== 0) throw new Error(`egr page-refs ${file} exited ${out.status}: ${out.stderr}\n${out.stdout}`);
  return JSON.parse(out.stdout) as Answer;
}
const pages = (refs: Ref[]): string[] => refs.map((x) => x.page);

describe("XSPEC-560 R4: which pages pull in this file", () => {
  let site: ThrowawayRepo;
  beforeAll(() => {
    site = repo(SITE);
  });

  it("R4: the scenario: a, b, c are resolved with the query kept, d is name-only, e and f are not listed", () => {
    const r = ask(site, "js/x.js");
    expect(r.resolved).toEqual([
      { page: "a.aspx", line: 3, url: "~/js/x.js?v=3", match: "resolved" },
      { page: "c.cshtml", line: 2, url: '@Url.Content("~/js/x.js")', match: "resolved" },
      { page: "sub/b.html", line: 1, url: "../js/x.js", match: "resolved" },
    ]);
    expect(r.nameOnly).toEqual([{ page: "d.aspx", line: 1, url: "<%= cdn %>/x.js", match: "name-only" }]);
    expect(r.status).toBe("ok");
    expect(r.pagesRead).toBe(6);
    expect(r.unreadable).toEqual([]);
    expect(r.note).toContain("BundleConfig");
    expect(r.note).toContain("added by code");
  });

  it("R4: the text keeps the two kinds apart and ends with what cannot be found", () => {
    const text = site.egr(["page-refs", "js/x.js"]).stdout;
    expect(text).toContain("page-refs js/x.js: 3 resolved, 1 name-only (6 page(s) read)");
    const [resolved, nameOnly] = [text.indexOf("resolved (the URL"), text.indexOf("name-only (may be")];
    expect(text.indexOf("a.aspx:3  ~/js/x.js?v=3")).toBeGreaterThan(resolved);
    expect(text.indexOf("a.aspx:3")).toBeLessThan(nameOnly);
    expect(text.indexOf("d.aspx:1")).toBeGreaterThan(nameOnly);
    expect(text).toContain("An empty list does not mean nothing uses the file.");
  });

  it("R4: a file no page references gives exit 0, empty lists and what cannot be found", () => {
    const r = ask(site, "other/x.js");
    // e.html does reference this one; the other script of the same name is not mixed in.
    expect(pages(r.resolved)).toEqual(["e.html"]);
    const none = repo({ "js/lonely.js": "function l() {}\n", "a.html": "<p></p>\n" });
    const out = none.egr(["page-refs", "js/lonely.js", "--json"]);
    expect(out.status).toBe(0);
    const empty = JSON.parse(out.stdout) as Answer;
    expect([empty.resolved, empty.nameOnly]).toEqual([[], []]);
    expect(empty.note).toContain("BundleConfig");
    expect(none.egr(["page-refs", "js/lonely.js"]).stdout).toContain("does not mean nothing uses the file");
  });

  it("R4: the MCP tool says what cannot be found even in the smallest answer a limit allows", async () => {
    const none = repo({ "js/lonely.js": "function l() {}\n", "a.html": "<p></p>\n" });
    const client = new Client({ name: "t", version: "0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [built.mcp], cwd: none.dir, env: cleanEnv({ ENGRAM_DB: none.db }) as Record<string, string>, stderr: "ignore" }));
    try {
      const res = (await client.callTool({ name: "page_refs", arguments: { file: "js/lonely.js", maxTokens: 100 } })) as { content: Array<{ text: string }> };
      const small = JSON.parse(res.content[0]!.text) as { resolved: unknown[]; note?: string };
      expect(res.content[0]!.text.length).toBeLessThanOrEqual(400);
      expect(small.resolved).toEqual([]);
      expect(small.note).toContain("not proof");
    } finally {
      await client.close();
    }
  });

  it("R4: a file that does not exist is an error that says so", () => {
    const out = site.egr(["page-refs", "js/nothing.js"]);
    expect(out.status).toBe(1);
    expect(out.stderr).toContain('no file "js/nothing.js"');
    expect(out.stdout).toBe("");
  });

  it("R4: the MCP tool page_refs answers the same, and refuses a missing file", async () => {
    const client = new Client({ name: "t", version: "0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [built.mcp], cwd: site.dir, env: cleanEnv({ ENGRAM_DB: site.db }) as Record<string, string>, stderr: "ignore" }));
    try {
      const tools = (await client.listTools()).tools;
      expect(tools.find((t) => t.name === "page_refs")?.annotations?.readOnlyHint).toBe(true);
      const res = (await client.callTool({ name: "page_refs", arguments: { file: "js/x.js" } })) as { content: Array<{ text: string }> };
      const data = JSON.parse(res.content[0]!.text) as Answer & { budget: { truncated: boolean } };
      const { budget, ...answer } = data;
      expect(budget.truncated).toBe(false);
      // Said literally, not only "as the CLI": a change inside the shared query would move both together.
      expect(answer.resolved.map((x) => `${x.page}:${x.line} ${x.match}`)).toEqual(["a.aspx:3 resolved", "c.cshtml:2 resolved", "sub/b.html:1 resolved"]);
      expect(answer.nameOnly.map((x) => `${x.page}:${x.line} ${x.match} ${x.url}`)).toEqual(["d.aspx:1 name-only <%= cdn %>/x.js"]);
      expect(answer).toEqual(ask(site, "js/x.js"));
      const cut = (await client.callTool({ name: "page_refs", arguments: { file: "js/x.js", maxTokens: 100 } })) as { content: Array<{ text: string }> };
      const small = JSON.parse(cut.content[0]!.text) as { budget: { truncated: boolean }; note?: string };
      expect(small.budget.truncated).toBe(true);
      const missing = (await client.callTool({ name: "page_refs", arguments: { file: "js/nothing.js" } })) as { isError?: boolean; content: Array<{ text: string }> };
      expect(missing.isError).toBe(true);
      expect(missing.content[0]!.text).toContain("no file");
    } finally {
      await client.close();
    }
  });
});

describe("XSPEC-560 R4: comments, page types and how a URL is written", () => {
  it("R4: a reference in a comment does not count, whichever comment the page type has, and line numbers stay true", () => {
    const ref = script("~/js/x.js");
    const r = repo({
      "js/x.js": "function x() {}\n",
      // Server code inside a server comment does not end the comment.
      "a.aspx": `<%--\n<%= Old %>\n${ref}--%>\n${ref}`,
      "b.cshtml": `@*\n${ref}*@\n\n${ref}`,
      "c.master": `<!-- ${ref} -->\n<!--[if lt IE 9]>\n${ref}<![endif]-->\n${ref}`,
      "d.ascx": `<% Response.Write("<script src='js/x.js'></script>"); %>\n${ref}`,
      "e.htm": `<script>document.write('<script src="js/x.js"><\\/script>');</script>\n<script src="js/x.js"></script>\n`,
      "f.html": '<div data-a="<script src=\'js/x.js\'>"></div>\n<!-- open and never closed\n<script src="js/x.js"></script>\n',
    });
    const got = ask(r, "js/x.js").resolved.map((x) => `${x.page}:${x.line}`);
    expect(got).toEqual(["a.aspx:5", "b.cshtml:5", "c.master:6", "d.ascx:2", "e.htm:2"]);
  });

  it("R4: every way of writing a fixed URL is resolved; a URL through other code is name-only; other servers are neither", () => {
    const r = repo({
      "js/x.js": "function x() {}\n",
      "css/site.css": "a {}\n",
      "a/relative.html": script("../js/x.js") + script("./../js/x.js?x=1#y"),
      "a/rooted.html": script("/js/x.js") + "<SCRIPT SRC='~/js/x.js'></SCRIPT>\n<script src=../js/x.js></script>\n",
      "a/resolveurl.aspx": script('<%= ResolveUrl("~/js/x.js") %>') + "<script src='<%: Page.ResolveUrl(\"~/js/x.js?v=2\") %>'></script>\n",
      "a/query.cshtml": script('~/js/x.js?v=@Version') + script('@(Url.Content("~/js/x.js"))?v=@DateTime.Now.Ticks'),
      "a/other.aspx": script('<%= ResolveClientUrl("~/js/x.js") %>') + script('<%# Root + "js/x.js" %>'),
      "a/other.cshtml": script("@Model.Root/x.js") + script('@Url.Content(Model.Path + "x.js")'),
      "a/templates.html": script("{{ base }}/x.js") + script("${root}/x.js"),
      "a/none.html": script("https://cdn.example.com/js/x.js") + script("//cdn.example.com/js/x.js") + script("{{ base }}/xx.js") + script("{{ name }}"),
      "a/styles.html": '<link rel="stylesheet" href="../css/site.css?v=9">\n<a href="../css/site.css">not a link element</a>\n',
    });
    const got = ask(r, "js/x.js");
    const of = (refs: Ref[], page: string): number => refs.filter((x) => x.page === page).length;
    expect([of(got.resolved, "a/relative.html"), of(got.resolved, "a/rooted.html"), of(got.resolved, "a/resolveurl.aspx"), of(got.resolved, "a/query.cshtml")]).toEqual([2, 3, 2, 2]);
    expect([of(got.nameOnly, "a/other.aspx"), of(got.nameOnly, "a/other.cshtml"), of(got.nameOnly, "a/templates.html")]).toEqual([2, 2, 2]);
    expect(pages(got.resolved).concat(pages(got.nameOnly))).not.toContain("a/none.html");
    expect([got.resolved.length, got.nameOnly.length]).toEqual([9, 6]);
    expect(ask(r, "css/site.css").resolved).toEqual([{ page: "a/styles.html", line: 1, url: "../css/site.css?v=9", match: "resolved" }]);
  });

  it("R4: in a nested application `~/` and `/` lead to its own file, also under wwwroot, not to a same-named one elsewhere", () => {
    const r = repo({
      "src/Shop/wwwroot/js/x.js": "function a() {}\n",
      "src/Shop/Views/Home/Index.cshtml": script("~/js/x.js"),
      "src/Admin/js/x.js": "function b() {}\n",
      "src/Admin/Pages/List.aspx": script("~/js/x.js") + script("/js/x.js"),
    });
    expect(ask(r, "src/Shop/wwwroot/js/x.js").resolved.map((x) => x.page)).toEqual(["src/Shop/Views/Home/Index.cshtml"]);
    expect(ask(r, "src/Admin/js/x.js").resolved.map((x) => `${x.page}:${x.line}`)).toEqual(["src/Admin/Pages/List.aspx:1", "src/Admin/Pages/List.aspx:2"]);
    expect(ask(r, "src/Admin/js/x.js").nameOnly).toEqual([]);
  });

  it("R4: a same-named file in a nearer folder is not taken for the site root's", () => {
    const pages = { "admin/index.html": `<link href="/css/site.css">\n<link href="~/css/site.css">\n` };
    const files = { "css/site.css": "a {}\n", "admin/css/site.css": "b {}\n", ...pages };
    // Nothing says which folder is the application root: neither file is claimed, both are told to look.
    const bare = repo(files);
    for (const file of ["css/site.css", "admin/css/site.css"]) {
      const r = ask(bare, file);
      expect(r.resolved, file).toEqual([]);
      expect(r.nameOnly.map((x) => `${x.page}:${x.line}`), file).toEqual(["admin/index.html:1", "admin/index.html:2"]);
      expect(r.nameOnly[0]!.reason, file).toContain("more than one folder");
    }
    expect(bare.egr(["page-refs", "css/site.css"]).stdout).toContain("(more than one folder above the page holds this path");
    // A marker of an application root decides `~/` (line 2). It does not say where the web site starts, so `/` (line 1) stays open.
    for (const [marker, own, other] of [["Web.csproj", "css/site.css", "admin/css/site.css"], ["admin/Global.asax", "admin/css/site.css", "css/site.css"]] as const) {
      const r = repo({ ...files, [marker]: "" });
      const lines = (file: string): [number[], number[]] => [ask(r, file).resolved.map((x) => x.line), ask(r, file).nameOnly.map((x) => x.line)];
      expect(lines(own), marker).toEqual([[2], [1]]);
      expect(lines(other), marker).toEqual([[], [1]]);
    }
  });

  it("R4: letter case does not separate a URL from its file, and an upper-case page type is read", () => {
    const r = repo({ "Scripts/Site.js": "function s() {}\n", "Default.ASPX": script("~/scripts/site.js") });
    expect(ask(r, "Scripts/Site.js").resolved.map((x) => x.page)).toEqual(["Default.ASPX"]);
  });

  it("R4: a UTF-16 page is read", () => {
    const r = repo({ "js/x.js": "function x() {}\n", "u.aspx": Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(script("js/x.js"), "utf16le")]) });
    expect(ask(r, "js/x.js").resolved.map((x) => x.page)).toEqual(["u.aspx"]);
  });
});

describe("XSPEC-560 R4: what the index left out, and what could not be read", () => {
  it("R4: --exclude and the folders the index never walks are not read", () => {
    const r = repo(
      { "js/x.js": "function x() {}\n", "a.html": script("js/x.js"), "old/b.html": script("../js/x.js"), "node_modules/m/c.html": script("../../js/x.js") },
      "--exclude",
      "old/**",
    );
    expect(pages(ask(r, "js/x.js").resolved)).toEqual(["a.html"]);
  });

  it("R4: indexed folders that hold each other: a page is read and listed once, whichever was indexed first", () => {
    const files = {
      "js/x.js": "function x() {}\n",
      "q.html": script("js/x.js"),
      // `~/` here is found only from the outer folder, so stopping at the inner one would miss it.
      "sub/p.html": script("~/js/x.js"),
      "sub/big.htm": " ".repeat(2_000_001),
      "sub/a.ts": "export const a = 1;\n",
    };
    const indexed = (order: string[], exclude: string[] = []): Answer => {
      const r = new ThrowawayRepo(built.cli);
      repos.push(r);
      for (const [f, text] of Object.entries(files)) r.write(f, text);
      for (const folder of order) {
        const out = r.egr(["index", join(r.dir, folder), ...(folder === "" ? exclude : [])]);
        expect(out.status, out.stderr).toBe(0);
      }
      return ask(r, join(r.dir, "js/x.js"));
    };
    // The last arm: the outer index left the inner folder out, so its pages are read through the inner one.
    for (const got of [indexed(["", "sub"]), indexed(["sub", ""]), indexed(["sub", ""], ["--exclude", "sub/**"])]) {
      expect(got.pagesRead).toBe(2);
      expect(got.resolved.map((x) => x.url)).toEqual(expect.arrayContaining(["js/x.js", "~/js/x.js"]));
      expect(got.resolved).toHaveLength(2);
      expect(got.unreadable).toHaveLength(1);
    }
  });

  it("R4: a page over the size limit is listed and the answer is marked incomplete", () => {
    const r = repo({ "js/x.js": "function x() {}\n", "a.html": script("js/x.js"), "big.html": script("js/x.js") + " ".repeat(2_000_001) });
    const out = r.egr(["page-refs", "js/x.js", "--json"]);
    expect(out.status).toBe(0);
    const data = JSON.parse(out.stdout) as Answer;
    expect(data.status).toBe("incomplete");
    expect(data.unreadable).toEqual([{ page: "big.html", reason: expect.stringContaining("larger than 2000000 bytes") }]);
    expect(pages(data.resolved)).toEqual(["a.html"]);
    expect(out.stderr).toContain("big.html");
    expect(r.egr(["page-refs", "js/x.js"]).stdout).toContain("INCOMPLETE");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("R4: a page that cannot be read is listed", async () => {
    const { chmodSync } = await import("node:fs");
    const r = repo({ "js/x.js": "function x() {}\n", "locked.html": script("js/x.js") });
    chmodSync(join(r.dir, "locked.html"), 0o000);
    try {
      const out = r.egr(["page-refs", "js/x.js", "--json"]);
      expect((JSON.parse(out.stdout) as Answer).status).toBe("incomplete");
      expect((JSON.parse(out.stdout) as Answer).unreadable.map((u) => u.page)).toEqual(["locked.html"]);
    } finally {
      chmodSync(join(r.dir, "locked.html"), 0o644);
    }
  });

  it("R4: the graph is not opened: the answer comes with no graph file, and with no index it is an error", () => {
    const r = repo({ "js/x.js": "function x() {}\n", "a.html": script("js/x.js") });
    rmSync(r.db, { recursive: true, force: true });
    rmSync(`${r.db}.wal`, { recursive: true, force: true });
    expect(pages(ask(r, "js/x.js").resolved)).toEqual(["a.html"]);
    rmSync(r.db.replace(/\.db$/, ".parse-manifest.json"));
    const out = r.egr(["page-refs", "js/x.js"]);
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("egr index");
  });
});
