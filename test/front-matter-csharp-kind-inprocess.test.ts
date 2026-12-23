// SPDX-License-Identifier: MIT
// Front-matter values over several lines, C# types that end with `;`, and an id that is not a spec, asked of the
// functions in this process. The same three are proved through the built CLI and MCP server in
// `front-matter-lists.test.ts`, `csharp-bodyless-types.test.ts` and `spec-id-wrong-kind.test.ts`; a child process is not
// counted by the coverage gate, so the shapes each parser reads are listed here.
import { beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseFrontMatter } from "../src/adapters/knowledge-source.js";
import { collectExtraction } from "../src/code-graph/extractor.js";
import { NotASpecError, NotInGraphError, requireSpec } from "../src/code-graph/lookup.js";
import { GraphConnection } from "../src/graph-db/connection.js";
import { initSchema } from "../src/graph-db/schema.js";
import { indexKnowledgeDocs } from "../src/knowledge-graph/parser.js";

const fields = (...lines: string[]) => parseFrontMatter(["---", ...lines, "---", "body"].join("\n")).fields;

describe("parseFrontMatter: the shapes of a value", () => {
  it("reads a list at either indentation, without quotes and without the comment after an item", () => {
    expect(fields("related:", "  - ADR-1 # not ADR-9", '  - "ADR-2" # c', "  - # nothing", "depends_on:", "- SPEC-1", "- SPEC-2")).toEqual({
      related: "ADR-1, ADR-2",
      depends_on: "SPEC-1, SPEC-2",
    });
  });

  it("joins an item written over two lines, and takes the first line of an item that is a mapping", () => {
    expect(fields("related:", "  - ADR-1", "    continued", "  - id: ADR-2", "    note: ADR-9", "    more:", "      - ADR-8").related).toBe("ADR-1 continued, id: ADR-2");
  });

  it("joins a block value and a flow or quoted value continued on the next lines", () => {
    expect(fields("a: |-", "  one", "  two", "b: [ADR-1,", "  ADR-2", "]", 'c: "three', '  four"', "d:", "  [ADR-3]")).toEqual({
      a: "one two",
      b: "[ADR-1, ADR-2 ]",
      c: "three four",
      d: "[ADR-3]",
    });
  });

  it("does not read a nested key as the document's own, and ends a key at a line it cannot read", () => {
    expect(fields("id: ADR-1", "meta:", "  id: ADR-9", "  status: removed", "a.b: ADR-8", "  ADR-7")).toEqual({ id: "ADR-1", meta: "" });
  });

  it("still reads a key indented under a key that has its value, and a block indented as a whole", () => {
    expect(fields("id: ADR-1", "  status: Accepted")).toEqual({ id: "ADR-1", status: "Accepted" });
    expect(fields("  id: ADR-1", "  related: # list", "    - ADR-2")).toEqual({ id: "ADR-1", related: "ADR-2" });
  });
});

describe("collectExtraction: C# types that end with `;`", () => {
  const classes = (source: string) => {
    const r = collectExtraction(source, { filePath: "T.cs" });
    return { names: r.nodes.filter((n) => n.label === "Class").map((n) => n.properties.name).sort(), errorNodes: r.errorNodes };
  };

  it("keeps every type, and reports the file as fully parsed", () => {
    const source = [
      "public sealed class A : P;",
      '[Tag("class No;")]',
      "public interface I : J;",
      "public struct /* note */ S;",
      "public class G<T>(int x) : P<List<T>>(x) where T : class, new();",
      "public enum E : byte;",
      "public record class R;",
      "public class Last { void M<U>() where U : class { } }",
    ].join("\n");
    expect(classes(source)).toEqual({ names: ["A", "G", "I", "Last", "R", "S"], errorNodes: 0 });
  });

  it("leaves a file with some other error reported", () => {
    expect(classes("public class B { void M( { }\n").errorNodes).toBeGreaterThan(0);
  });
});

describe("requireSpec: an id that is some other kind of node", () => {
  let conn: GraphConnection;

  beforeAll(async () => {
    conn = GraphConnection.open(join(mkdtempSync(join(tmpdir(), "egr-kind-inproc-")), "graph.db"));
    await initSchema(conn);
    await indexKnowledgeDocs(conn, [{ content: "---\nid: ADR-1\nimpacts:\n  - SPEC-1\n---\n" }]);
  });

  it("names the kind, stays a NotInGraphError, and leaves a spec and an unknown id as they were", async () => {
    const refused = await requireSpec(conn, "ADR-1", "impact").catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(NotASpecError);
    expect(refused).toBeInstanceOf(NotInGraphError);
    expect((refused as Error).message).toContain("Decision node, not a Spec — `impact` takes a spec id");
    await expect(requireSpec(conn, "SPEC-1")).resolves.toBeUndefined();
    await expect(requireSpec(conn, "SPEC-9")).rejects.toThrow('no spec with id "SPEC-9" is in the graph');
  });
});
