// SPDX-License-Identifier: MIT
// implements XSPEC-560 (R4)
/**
 * The `<script src>` and `<link href>` of a page, and what each URL says about a file. Pure: text in, references out.
 *
 * A small scanner, not an HTML parser: what it has to get right is what is a comment, and where an attribute value ends
 * when server code with its own quotes is inside it (`src="<%= ResolveUrl("~/js/x.js") %>"`).
 */

export interface TagReference {
  /** 1-based line of the attribute value. */
  line: number;
  /** The value as written, query string and all. */
  url: string;
}

/** Which comment forms a page has: every one has `<!-- -->`. */
export interface PageSyntax {
  /** `<%-- --%>` and `<% %>` server code (`.aspx`, `.ascx`, `.master`). */
  aspx: boolean;
  /** `@* *@` and `@Name(...)` expressions (`.cshtml`). */
  razor: boolean;
}

export function pageSyntax(path: string): PageSyntax {
  const p = path.toLowerCase();
  return { aspx: /\.(aspx|ascx|master)$/.test(p), razor: p.endsWith(".cshtml") };
}

/** The index just after `end` found from `from`; the end of the text when it is not there. */
function past(text: string, end: string, from: number): number {
  const at = text.indexOf(end, from);
  return at < 0 ? text.length : at + end.length;
}

/** When a comment or a server block starts at `i`, the index just after it; else `i`. */
function skipAside(text: string, i: number, syntax: PageSyntax): number {
  if (text.startsWith("<!--", i)) return past(text, "-->", i + 4);
  if (syntax.aspx && text.startsWith("<%--", i)) return past(text, "--%>", i + 4);
  if (syntax.aspx && text.startsWith("<%", i)) return past(text, "%>", i + 2);
  if (syntax.razor && text.startsWith("@*", i)) return past(text, "*@", i + 2);
  return i;
}

/** The index just after the string that opens at `i` (a C# literal inside a Razor expression). */
function skipString(text: string, i: number): number {
  const quote = text[i];
  for (let j = i + 1; j < text.length; j += 1) {
    if (text[j] === "\\") j += 1;
    else if (text[j] === quote || text[j] === "\n") return j + 1;
  }
  return text.length;
}

/** The index just after the Razor expression that starts with the `@` at `i`: `@Model.Path`, `@Url.Content("~/x")`, `@(a + b)`. */
function skipRazor(text: string, i: number): number {
  if (text[i + 1] === "@") return i + 2; // `@@` is a literal `@`
  let j = i + 1;
  while (j < text.length && /[\w.]/.test(text[j]!)) j += 1;
  while (text[j] === "(" || text[j] === "[") {
    let depth = 0;
    do {
      const c = text[j]!;
      if (c === '"' || c === "'") {
        j = skipString(text, j);
        continue;
      }
      if (c === "(" || c === "[") depth += 1;
      else if (c === ")" || c === "]") depth -= 1;
      j += 1;
    } while (depth > 0 && j < text.length);
    while (j < text.length && /[\w.]/.test(text[j]!)) j += 1;
  }
  return j;
}

/** The index just after the server code that starts at `i` inside a value, or `i`. */
function skipCode(text: string, i: number, syntax: PageSyntax): number {
  if (syntax.aspx && text.startsWith("<%", i)) return past(text, "%>", i + 2);
  if (syntax.razor && text[i] === "@") return skipRazor(text, i);
  return i;
}

interface Attribute {
  name: string;
  value: string;
  /** Where the value starts. */
  at: number;
}

interface Tag {
  name: string;
  attributes: Attribute[];
  /** Just after the `>`. */
  end: number;
  selfClosing: boolean;
}

/** The tag whose `<` is at `i` (the caller saw a letter after it). */
function readTag(text: string, i: number, syntax: PageSyntax): Tag {
  let j = i + 1;
  while (j < text.length && !/[\s/>]/.test(text[j]!)) j += 1;
  const name = text.slice(i + 1, j).toLowerCase();
  const attributes: Attribute[] = [];
  while (j < text.length) {
    const aside = skipAside(text, j, syntax);
    if (aside !== j) {
      j = aside;
      continue;
    }
    const c = text[j]!;
    if (c === ">") return { name, attributes, end: j + 1, selfClosing: text[j - 1] === "/" };
    // A `<` that opens another element: this tag was never closed, so it does not swallow the next one.
    if (c === "<" && /[a-zA-Z]/.test(text[j + 1] ?? "")) return { name, attributes, end: j, selfClosing: false };
    if (/[\s/]/.test(c)) {
      j += 1;
      continue;
    }
    let k = j;
    while (k < text.length && !/[\s=/>]/.test(text[k]!)) k += 1;
    if (k === j) k = j + 1;
    const attribute = text.slice(j, k).toLowerCase();
    j = k;
    while (/\s/.test(text[j] ?? "")) j += 1;
    if (text[j] !== "=") continue;
    j += 1;
    while (/\s/.test(text[j] ?? "")) j += 1;
    const quote = text[j] === '"' || text[j] === "'" ? text[j] : undefined;
    const from = quote ? j + 1 : j;
    let to = from;
    while (to < text.length) {
      const code = skipCode(text, to, syntax);
      if (code !== to) {
        to = code;
        continue;
      }
      if (quote ? text[to] === quote : /[\s>]/.test(text[to]!)) break;
      to += 1;
    }
    attributes.push({ name: attribute, value: text.slice(from, to), at: from });
    j = quote ? to + 1 : to;
  }
  return { name, attributes, end: text.length, selfClosing: false };
}

/** The references of one page, in the order written. */
export function tagReferences(text: string, syntax: PageSyntax): TagReference[] {
  const found: TagReference[] = [];
  let line = 1;
  let counted = 0;
  const lineAt = (at: number): number => {
    for (; counted < at; counted += 1) if (text[counted] === "\n") line += 1;
    return line;
  };
  let i = 0;
  while (i < text.length) {
    const aside = skipAside(text, i, syntax);
    if (aside !== i) {
      i = aside;
      continue;
    }
    if (text[i] !== "<" || !/[a-zA-Z]/.test(text[i + 1] ?? "")) {
      i += 1;
      continue;
    }
    const tag = readTag(text, i, syntax);
    const wanted = tag.name === "script" ? "src" : tag.name === "link" ? "href" : undefined;
    const attribute = wanted === undefined ? undefined : tag.attributes.find((a) => a.name === wanted);
    if (attribute && attribute.value.trim() !== "") found.push({ line: lineAt(attribute.at), url: attribute.value });
    i = tag.end;
    // The body of a script or a style is not markup: a tag written in a string there is added by code, if at all.
    if ((tag.name === "script" || tag.name === "style") && !tag.selfClosing) {
      const close = new RegExp(`</${tag.name}[\\s/>]`, "ig");
      close.lastIndex = i;
      const end = close.exec(text);
      if (end) i = end.index;
    }
  }
  return found;
}

/** The URL up to its query or fragment; server code in it may hold a `?` of its own. */
export function pathPart(url: string, syntax: PageSyntax): string {
  let i = 0;
  while (i < url.length) {
    const code = skipCode(url, i, syntax);
    if (code !== i) {
      i = code;
      continue;
    }
    if (url[i] === "?" || url[i] === "#") return url.slice(0, i);
    i += 1;
  }
  return url;
}

/** `ResolveUrl("~/…")` in `<%= %>`, and `@Url.Content("~/…")`: the two ways of writing a fixed URL through code. */
const RESOLVE_URL = /^<%[=:#]\s*(?:(?:Page|this)\s*\.\s*)?ResolveUrl\s*\(\s*(["'])(~\/[^"'<>]*)\1\s*\)\s*;?\s*%>$/;
const URL_CONTENT = /^@\(?\s*Url\s*\.\s*Content\s*\(\s*(["'])(~\/[^"'<>]*)\1\s*\)\s*\)?$/;

/** Marks of a value only known when the page is served or run: server code, Razor, and the braces of template languages. */
const VARIABLE = /<%|%>|\{\{|\$\{|\{%|<\?|\[\[/;

export type UrlKind =
  /** A fixed path: relative, `/...` or `~/...`. */
  | { kind: "path"; path: string }
  /** It has a part that is only known at run time. */
  | { kind: "variable"; path: string }
  /** Another server, or not a file (`data:`, `https:`, `//host`). */
  | { kind: "external" };

export function urlKind(url: string, syntax: PageSyntax): UrlKind {
  const path = pathPart(url.trim(), syntax).trim();
  const through = (syntax.aspx ? RESOLVE_URL.exec(path) : null) ?? (syntax.razor ? URL_CONTENT.exec(path) : null);
  // The string given to the function may carry a query of its own: `ResolveUrl("~/x.js?v=1")`.
  if (through) return { kind: "path", path: through[2]!.replace(/[?#].*$/, "") };
  if (/^(?:[a-z][a-z0-9+.-]+:|\/\/)/i.test(path)) return { kind: "external" };
  if (VARIABLE.test(path) || (syntax.razor && /(^|[^@])@[A-Za-z_(]/.test(path))) return { kind: "variable", path };
  // `@@` is how a `.cshtml` writes `@` (a folder like `node_modules/@@popperjs`).
  return { kind: "path", path: syntax.razor ? path.replace(/@@/g, "@") : path };
}

/** Whether a variable URL ends in this file name: after a `/`, a quote or the end of the code, and followed by nothing that continues a name. */
export function namesFile(path: string, name: string): boolean {
  const text = path.toLowerCase();
  const wanted = name.toLowerCase();
  for (let at = text.indexOf(wanted); at >= 0; at = text.indexOf(wanted, at + 1)) {
    const before = text.charAt(at - 1);
    const after = text.charAt(at + wanted.length);
    if ((before === "" || /[/\\"'\s>)}\]+=(~]/.test(before)) && (after === "" || /["'\s)<%+?#;]/.test(after))) return true;
  }
  return false;
}
