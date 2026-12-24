// SPDX-License-Identifier: MIT
/**
 * Parse a source file, working round a gap of one grammar.
 *
 * C# 12 lets a class, struct, interface or enum end with `;` where its body
 * would be (`public sealed class A : P;`). `tree-sitter-c-sharp` 0.23.1 takes
 * that only after a `record`; for the others it recovers badly, and types
 * after such a line are read as part of it or not at all. Upstream accepts it
 * from 0.23.5, but that release is generated for language ABI 15 and needs
 * `tree-sitter` 0.25, while the engine pinned here loads ABI 13 to 14.
 *
 * So when a C# file does not parse cleanly, each such `;` is read as `{}` and
 * the file is parsed again. No newline is added or removed: every line number
 * stays. A column after the replaced `;`, on its own line, is one higher than
 * in the file, and so is every later string offset — positions in the returned
 * tree belong to the text that was parsed, so take rows from it, not offsets
 * into the file.
 */
import type Parser from "tree-sitter";

import { parserFor } from "./grammar-registry.js";
import type { SupportedLanguage } from "./types.js";

/** The keywords whose declaration this grammar wants a body for (`record` already takes `;`). */
const NEEDS_BODY = new Set(["class", "struct", "interface", "enum"]);
/** What may follow the name in a declaration header: `;`, type parameters, a primary constructor, a base list, a constraint. */
const AFTER_NAME = new Set([";", "<", "(", ":", "where"]);
/**
 * The declared name, read from the text: inside a broken parse the grammar does not always show it as a node.
 * The comments and blank space before it are skipped.
 */
const NAME = /(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*@?[\p{ID_Start}_][\p{ID_Continue}]*/uy;
const COMMENTS = /\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;

export function parseSource(language: SupportedLanguage, source: string): Parser.Tree {
  const parser = parserFor(language);
  const tree = parser.parse(source);
  if (language !== "csharp" || !tree.rootNode.hasError) return tree;
  const ends = bodylessTypeEnds(tree.rootNode, source);
  if (ends.length === 0) return tree;
  let text = "";
  let from = 0;
  for (const at of ends) {
    text += `${source.slice(from, at)}{}`;
    from = at + 1;
  }
  return parser.parse(text + source.slice(from));
}

/**
 * Where the `;` of each body-less type declaration is. Found among the tree's
 * tokens rather than in the raw text, so a `class X;` inside a comment or a
 * string is never one.
 */
function bodylessTypeEnds(root: Parser.SyntaxNode, source: string): number[] {
  const tokens: Parser.SyntaxNode[] = [];
  const stack = [root];
  for (let node = stack.pop(); node; node = stack.pop()) {
    if (node.type === "comment") continue;
    const children = node.children;
    if (children.length === 0) {
      if (node.endIndex > node.startIndex) tokens.push(node);
      continue;
    }
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }

  const ends = new Set<number>();
  for (let i = 0; i < tokens.length; i++) {
    const keyword = tokens[i]!;
    if (!NEEDS_BODY.has(keyword.type) || tokens[i - 1]?.type === "record") continue;
    NAME.lastIndex = keyword.endIndex;
    if (!NAME.test(source)) continue;
    const nameEnd = NAME.lastIndex;

    let j = i + 1;
    while (j < tokens.length && tokens[j]!.startIndex < nameEnd) j++;
    const next = tokens[j];
    if (!next || !AFTER_NAME.has(next.type) || source.slice(nameEnd, next.startIndex).replace(COMMENTS, "").trim() !== "") continue;

    let depth = 0;
    for (; j < tokens.length; j++) {
      const t = tokens[j]!.type;
      if (t === "(" || t === "[") depth++;
      else if (t === ")" || t === "]") depth--;
      else if (depth === 0 && (t === ";" || t === "{" || t === "}" || t === "=")) {
        if (t === ";") ends.add(tokens[j]!.startIndex);
        break;
      }
    }
  }
  return [...ends].sort((a, b) => a - b);
}
