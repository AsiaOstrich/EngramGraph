import type { GraphFragment, GraphNode, GraphEdge } from "../graph-db/types.js";

/**
 * Pluggable knowledge-source adapter.
 *
 * A knowledge source ingests some external corpus (markdown docs, GitHub
 * issues, RFCs, ...) and yields a provider-agnostic {@link GraphFragment}.
 *
 * The spec/decision/ADR parser is a *reference* implementation living
 * outside core (Phase 3); core only ships the generic markdown default below.
 */
export interface KnowledgeSource {
  ingest(): Promise<GraphFragment>;
}

/** A single front-matter markdown document fed to {@link MarkdownKnowledgeSource}. */
export interface MarkdownDoc {
  /** Logical document content, including the leading front-matter block. */
  content: string;
  /** Optional fallback id when front-matter omits `id` (e.g. file path). */
  fallbackId?: string;
}

interface ParsedFrontMatter {
  fields: Record<string, string>;
  body: string;
}

/**
 * Parse a leading YAML-ish front-matter block delimited by `---` lines.
 *
 * Intentionally minimal (top-level `key: value` pairs) to avoid a YAML
 * dependency; this is the generic default. See {@link readFields} for the
 * shapes of a value that are read.
 */
export function parseFrontMatter(content: string): ParsedFrontMatter {
  const normalized = content.replace(/^﻿/, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(normalized);
  if (!match) {
    return { fields: {}, body: normalized };
  }
  const [, raw, body] = match;
  return { fields: readFields(raw ?? ""), body: body ?? "" };
}

const KEY_LINE = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/;
const LIST_ITEM = /^-(?:\s+|$)/;
/** `|` and `>` with their optional indentation and chomping marks: the value is the indented lines below. */
const BLOCK_SCALAR = /^[|>][1-9+-]*(?:\s+#.*)?$/;

/**
 * The top-level keys of a front-matter block, each with its value as one string.
 *
 * A value may take several lines, and each of these gives the same kind of string
 * a one-line value gives:
 *  - a list, indented or at the key's own indentation (`- a`, `- b`): the items
 *    joined with `, `. A comment after an item is not part of it;
 *  - a flow list or a plain or quoted value continued on the next lines, and a
 *    `|` or `>` block: the lines joined with a space.
 *
 * A key nested under another key (`evidence:` then `- status: x`) belongs to
 * that key and is not read: it must not replace the document's own `id`,
 * `status` or `title`. A line indented under a key that already has its value
 * on the same line cannot be nested there, so a `key: value` on it is still
 * read.
 */
function readFields(raw: string): Record<string, string> {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => ({ text: line.trim(), indent: line.length - line.trimStart().length }))
    .filter((l) => l.text !== "" && !l.text.startsWith("#"));
  const top = lines.reduce((min, l) => (l.indent < min && KEY_LINE.test(l.text) ? l.indent : min), Infinity);

  const entries: Array<{ key: string; inline: string; below: typeof lines }> = [];
  let current: (typeof entries)[number] | undefined;
  for (const line of lines) {
    const kv = KEY_LINE.exec(line.text);
    const hasInlineValue = current !== undefined && current.inline !== "" && !BLOCK_SCALAR.test(current.inline);
    if (kv && (line.indent === top || (line.indent > top && hasInlineValue))) {
      const inline = (kv[2] ?? "").trim();
      current = { key: kv[1] ?? "", inline: inline.startsWith("#") ? "" : inline, below: [] };
      entries.push(current);
    } else if (line.indent > top || LIST_ITEM.test(line.text) || line.text.startsWith("]")) {
      current?.below.push(line);
    } else {
      current = undefined; // a top-level line this parser does not read ends the key above it
    }
  }

  const fields: Record<string, string> = {};
  for (const { key, inline, below } of entries) fields[key] = valueOf(inline, below);
  return fields;
}

/** One key's value from what follows its `:` and the lines that belong to it. */
function valueOf(inline: string, below: Array<{ text: string; indent: number }>): string {
  const unquote = (v: string) => v.replace(/^["']|["']$/g, "");
  const first = below[0];
  if (!first) return unquote(inline);

  if (BLOCK_SCALAR.test(inline)) return below.map((l) => l.text).join(" ");
  if (inline === "" && LIST_ITEM.test(first.text)) {
    const items: string[] = [];
    let inItem = false;
    for (const { text, indent } of below) {
      if (indent === first.indent && LIST_ITEM.test(text)) {
        items.push(text.replace(LIST_ITEM, ""));
        inItem = true;
      } else if (inItem && !KEY_LINE.test(text) && !LIST_ITEM.test(text)) {
        items[items.length - 1] += ` ${text}`; // one item written over two lines
      } else {
        inItem = false; // the rest of an item that is a mapping or a list of its own
      }
    }
    return items.map(listItem).filter((v) => v !== "").join(", ");
  }
  // A mapping under the key: nothing of it is this key's value.
  if (inline === "" && KEY_LINE.test(first.text)) return "";
  return unquote([inline, ...below.map((l) => l.text)].join(" ").trim());
}

/** A list item without its quotes and without the comment after it. */
function listItem(item: string): string {
  const quoted = /^(["'])(.*?)\1(?:\s+#.*)?$/.exec(item);
  if (quoted) return quoted[2] ?? "";
  return item.startsWith("#") ? "" : item.replace(/\s#.*$/, "").trim(); // one `\s`: `\s+` is quadratic on a long run of spaces
}

/** Extract `[[ref]]` wiki-style links from a body of text. */
export function extractRefs(body: string): string[] {
  const refs = new Set<string>();
  const re = /\[\[([^\]]+)\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const ref = (m[1] ?? "").trim();
    if (ref) {
      refs.add(ref);
    }
  }
  return [...refs];
}

/**
 * Generic default knowledge source: parses arbitrary front-matter markdown.
 *
 * Each document becomes a `Doc` node keyed by its `id` front-matter field
 * (or `fallbackId`). Every `[[ref]]` link becomes a `REFERENCES` edge to a
 * `Doc` node with that id. No project-specific semantics are baked in.
 */
export class MarkdownKnowledgeSource implements KnowledgeSource {
  constructor(private readonly docs: MarkdownDoc[]) {}

  async ingest(): Promise<GraphFragment> {
    const nodes: GraphNode[] = [];
    const edges: GraphEdge[] = [];
    const seen = new Set<string>();

    for (const doc of this.docs) {
      const { fields, body } = parseFrontMatter(doc.content);
      const id = fields.id ?? doc.fallbackId;
      if (!id) {
        // No identity → cannot place in the graph; skip.
        continue;
      }

      if (!seen.has(id)) {
        seen.add(id);
        nodes.push({
          label: "Doc",
          id,
          properties: {
            title: fields.title ?? id,
            status: fields.status ?? "unknown",
            confidence: 1.0,
          },
        });
      }

      for (const ref of extractRefs(body)) {
        edges.push({
          label: "REFERENCES",
          fromLabel: "Doc",
          from: id,
          toLabel: "Doc",
          to: ref,
        });
      }
    }

    return { nodes, edges };
  }
}
