/** What is asked of one expression of a syntax tree both where receivers and where guards are read. */

import type Parser from "tree-sitter";

/** A plain name chain (`C`, `ns.C`), else `undefined`. */
export function chain(node: Parser.SyntaxNode | null | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === "identifier" || node.type === "type_identifier" || node.type === "property_identifier") return node.text;
  if (node.type === "member_expression" || node.type === "attribute" || node.type === "nested_type_identifier" || node.type === "nested_identifier") {
    const text = node.text.replace(/\s+/g, "");
    return /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)+$/.test(text) ? text : undefined;
  }
  return undefined;
}
