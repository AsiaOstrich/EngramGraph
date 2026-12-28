/**
 * `egr callers` / `egr callees` and the MCP tool `call_chain` read `Class.method`, and answer for a near name when
 * there is only one it can be.
 *
 * Every entry test drives the built CLI or the built MCP stdio server as a child process and reads what it says.
 * The writable server's `ingest_feedback` is the one exception (the stdio server does not offer it).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { isSameNameMisspelt, splitQualified } from "../src/code-graph/lookup.js";
import { GraphConnection } from "../src/graph-db/connection.js";
import { createMcpServer } from "../src/mcp/server.js";
import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";

let built: BuiltEgr;
let work: string;
let db: string;
let client: Client;

const DECO = `class DecoratorInfos:
    def build(self):
        return inner_infos()

    def collect(self):
        return self.build()


class Decorator:
    def build(self):
        return inner_deco()

    def wrap(self):
        return self.build()


class Outer:
    class Inner:
        def method(self):
            return inner_deco()


def inner_infos():
    pass


def inner_deco():
    pass


def _decorator_infos_for_class():
    pass


def decorator():
    pass


def decorator_infos_for_class_build():
    pass


def process_payment_record():
    pass


def process_payment_records():
    pass


def uses_it():
    _decorator_infos_for_class()


def factory():
    def build():
        pass

    return build


_decorator_infos_for_class()
`;

const MORE = `class DecoratorInfos:
    def build(self):
        return other_thing()

    def again(self):
        return self.build()


def other_thing():
    pass
`;

const GO = `package p

type Server struct{}
type Client struct{}

func (s *Server) Close() {}
func (c *Client) Close() {}

func shutdown(s *Server) { s.Close() }
`;

const RUST = `struct Alpha;
struct Beta;

impl Alpha {
    fn store(&self) {}
    fn run(&self) { self.store() }
}

impl Beta {
    fn store(&self) {}
    fn go(&self) { self.store() }
}
`;

const CPP = `class Account {
public:
  void persist() {}
};

void Account::persist(int times) {}
`;

const KOTLIN = `class Ledger {
    fun post() {}
}

fun Ledger.extra() {
}
`;

/** One file per language, two classes with a method of one name in each. */
const TWINS: Record<string, string> = {
  "Twin.cs": `class CsA {
  void Keep() {}
  void Run() { this.Keep(); }
}
class CsB {
  void Keep() {}
  void Go() { this.Keep(); }
}
`,
  "Twin.java": `class JvA {
  void keep() {}
  void run() { this.keep(); }
}
class JvB {
  void keep() {}
  void go() { this.keep(); }
}
`,
  "twin.php": `<?php
class PhA {
  function keep() {}
  function run() { $this->keep(); }
}
class PhB {
  function keep() {}
  function go() { $this->keep(); }
}
`,
  "twin.rb": `class RbA
  def keep
    1
  end

  def run
    self.keep
  end
end

class RbB
  def keep
    2
  end

  def go
    self.keep
  end
end
`,
};

/** Longer than two of them fit in the smallest limit (400 characters). */
const LONG_NAME = `_decorator_${"payload_record_".repeat(14)}for_class`;
const LONG_ASKED = LONG_NAME.replace("_decorator_", "_decorative_");

/** Names close as text to the ones asked in the tests, each the only near one. */
const NEAR = `def process_transform_queue():
    pass


def set_refresh_internal_value():
    pass


def validate_important_rules():
    pass


def load_configuratoin_values():
    pass


def list_rows_keys_tags():
    pass


def runs_near():
    process_transform_queue()


def ${LONG_NAME}():
    pass
`;

function egr(args: string[], env: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [built.cli, ...args], {
    encoding: "utf8",
    env: { ...process.env, ENGRAM_DB: db, ...env },
    cwd: work,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

async function chain(args: Record<string, unknown>): Promise<{ isError: boolean; text: string; json: any }> {
  const res = (await client.callTool({ name: "call_chain", arguments: args })) as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
  const text = res.content[0]!.text;
  const isError = res.isError === true;
  return { isError, text, json: isError ? undefined : JSON.parse(text) };
}

const names = (rows: Array<{ name: string; file: string }>): string[] => rows.map((r) => `${r.name}@${r.file}`);

beforeAll(async () => {
  built = buildEgr();
  work = mkdtempSync(join(tmpdir(), "egr-qualified-"));
  db = join(work, "graph.db");
  const proj = join(work, "proj");
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, "deco.py"), DECO);
  writeFileSync(join(proj, "more.py"), MORE);
  writeFileSync(join(proj, "near.py"), NEAR);
  writeFileSync(join(proj, "server.go"), GO);
  writeFileSync(join(proj, "store.rs"), RUST);
  writeFileSync(join(proj, "account.cpp"), CPP);
  writeFileSync(join(proj, "ledger.kt"), KOTLIN);
  for (const [name, source] of Object.entries(TWINS)) writeFileSync(join(proj, name), source);
  const r = egr(["index", proj]);
  if (r.status !== 0) throw new Error(`fixture index failed: ${r.stderr}`);
  client = new Client({ name: "t", version: "0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [built.mcp],
      env: { ...process.env, ENGRAM_DB: db } as Record<string, string>,
      stderr: "ignore",
    }),
  );
}, 180_000);

afterAll(async () => {
  await client?.close();
  built?.cleanup();
  rmSync(work, { recursive: true, force: true });
});

describe("Class.method is that class's method only", () => {
  it("CLI: callers and callees of Decorator.build leave out every other build [qualified-cli-one-class]", () => {
    for (const written of ["Decorator.build", "Decorator::build", "Decorator#build"]) {
      const callers = egr(["callers", written]);
      expect(callers.status, callers.stderr).toBe(0);
      expect(callers.stdout).toBe(`callers(${written}):\n  wrap (deco.py)\n`);
      const callees = egr(["callees", written]);
      expect(callees.stdout).toBe(`callees(${written}):\n  inner_deco (deco.py)\n`);
    }
  });

  it("MCP: call_chain of Decorator.build lists only that definition and its calls [qualified-mcp-one-class]", async () => {
    const r = await chain({ symbol: "Decorator.build" });
    expect(r.isError, r.text).toBe(false);
    expect(r.json.requestedSymbol).toBe("Decorator.build");
    expect(r.json.symbol).toBe("build");
    expect(r.json.substituted).toBeUndefined();
    expect(r.json.definitions.map((d: { id: string }) => d.id)).toEqual(["deco.py#Decorator.build"]);
    expect(names(r.json.callers)).toEqual(["wrap@deco.py"]);
    expect(names(r.json.callees)).toEqual(["inner_deco@deco.py"]);
  });

  it("a class with the method in two files combines the two and says so; --file narrows it [qualified-many-files]", async () => {
    const both = egr(["callers", "DecoratorInfos.build"]);
    expect(both.stdout).toBe(
      `callers(DecoratorInfos.build):\n  ⚠ merged: "DecoratorInfos.build" is defined 2 times (deco.py:2, more.py:2); ` +
        `this answer combines all 2. Narrow it to one with --file <path>.\n  collect (deco.py)\n  again (more.py)\n`,
    );
    const one = egr(["callers", "DecoratorInfos.build", "--file", "more.py"]);
    expect(one.stdout).toContain("again (more.py)");
    expect(one.stdout).not.toContain("collect (deco.py)");
    const mcp = await chain({ symbol: "DecoratorInfos.build", file: "more.py" });
    expect(names(mcp.json.callers)).toEqual(["again@more.py"]);
    expect(mcp.json.mergedDefinitions).toBe(1);
    // a file that has no such method of the class is an error naming the asked method
    const wrong = egr(["callers", "Decorator.build", "--file", "more.py"]);
    expect(wrong.status).toBe(1);
    expect(wrong.stderr).toContain(`"Decorator.build" has no definition in "more.py"`);
  });

  it("an outer class can be written in the path, and --text-check searches for the method name [qualified-nested]", () => {
    expect(egr(["callees", "Outer.Inner.method"]).stdout).toBe("callees(Outer.Inner.method):\n  inner_deco (deco.py)\n");
    const check = egr(["callers", "Decorator.build", "--text-check", "--json"]);
    expect(check.status, check.stderr).toBe(0);
    expect(JSON.parse(check.stdout).textCheck.name).toBe("build");
  });
});

describe("Class.method in C#, Java, PHP and Ruby, two classes of one file", () => {
  it("answers each class's own method with its own callers [qualified-four-languages]", () => {
    const cases: Array<[string, string]> = [
      ["CsA.Keep", "Run (Twin.cs)"],
      ["CsB.Keep", "Go (Twin.cs)"],
      ["JvA.keep", "run (Twin.java)"],
      ["JvB.keep", "go (Twin.java)"],
      ["PhA::keep", "run (twin.php)"],
      ["PhB::keep", "go (twin.php)"],
      ["RbA#keep", "run (twin.rb)"],
      ["RbB#keep", "go (twin.rb)"],
    ];
    for (const [asked, caller] of cases) {
      const r = egr(["callers", asked]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout, asked).toBe(`callers(${asked}):\n  ${caller}\n`);
    }
  });
});

describe("a Class.method the graph cannot answer says why and answers for nothing else", () => {
  it("CLI: the class is there without the method: its own methods are listed [qualified-cli-no-method]", () => {
    const r = egr(["callers", "Decorator.collect"]);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain(`class "Decorator" is in the graph (deco.py), but it has no method "collect" there`);
    expect(r.stderr).toContain("Methods of Decorator: build, wrap.");
    expect(r.stderr).toContain(`"collect" is a method of: DecoratorInfos (deco.py:5).`);
  });

  it("MCP: the same, as an error result [qualified-mcp-no-method]", async () => {
    const r = await chain({ symbol: "Decorator.collect" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Methods of Decorator: build, wrap.");
  });

  it("no such class: the classes that have the method are listed with their files, a function is no class [qualified-no-class]", async () => {
    const r = egr(["callers", "Missing.build"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`no class "Missing" is known to have "build"`);
    expect(r.stderr).toContain(`"build" is a method of: DecoratorInfos (deco.py:2), Decorator (deco.py:10), DecoratorInfos (more.py:2).`);
    expect(r.stderr).toContain(`"build" is a function in no class at deco.py:`);
    expect(r.stderr).not.toContain("factory (");
    const mcp = await chain({ symbol: "Missing.build" });
    expect(mcp.isError).toBe(true);
    expect(mcp.text).toContain("Decorator (deco.py:10)");
  });

  it("Go: a method is not tied to its type, so Type.method is refused and says it cannot tell [qualified-go]", async () => {
    for (const written of ["Server.Close", "Client.Close"]) {
      const r = egr(["callers", written]);
      expect(r.status).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain(`cannot tell whether "Close" belongs to "${written.split(".")[0]}"`);
      expect(r.stderr).toContain("server.go:6, server.go:7");
      const mcp = await chain({ symbol: written });
      expect(mcp.isError).toBe(true);
      expect(mcp.text).toContain("cannot tell");
    }
    // the bare name answers as it did before
    expect(egr(["callers", "Close"]).stdout).toContain("shutdown (server.go)");
  });

  it("Kotlin: an extension function is written outside its class, so it cannot be told; the members are listed [qualified-kotlin]", () => {
    const r = egr(["callers", "Ledger.extra"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`cannot tell whether "extra" belongs to "Ledger"`);
    expect(r.stderr).toContain("ledger.kt:5");
    expect(r.stderr).toContain("Methods written inside Ledger: post.");
  });

  it("C++: an out-of-line definition is left out of the class's answer and said to be [qualified-cpp-outside]", async () => {
    const r = egr(["callers", "Account.persist"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`"persist" is also written outside a class at account.cpp:6`);
    const mcp = await chain({ symbol: "Account.persist" });
    expect(mcp.json.note).toContain("account.cpp:6");
  });

  it("Rust: calls linked by name only, in a file with two methods of the name, are said to be so [qualified-by-name-note]", async () => {
    const r = egr(["callers", "Alpha.store"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`calls of "store" inside store.rs are linked by name only`);
    // the JSON array stays an array, and the sentence goes to stderr
    const json = egr(["callers", "Alpha.store", "--json"]);
    expect(Array.isArray(JSON.parse(json.stdout))).toBe(true);
    expect(json.stderr).toContain("linked by name only");
    expect((await chain({ symbol: "Alpha.store" })).json.note).toContain("linked by name only");
  });
});

describe("a misspelt name with one near name is answered for that name, and says so", () => {
  const ASKED = "_decorative_infos_for_class";
  const REAL = "_decorator_infos_for_class";
  const NOTE = `no function named "${ASKED}" is in the graph — these are the results for "${REAL}".`;

  it("CLI: the first line says which name was answered [misspelt-cli-first-line]", () => {
    const r = egr(["callers", ASKED]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.split("\n")[0]).toBe(NOTE);
    expect(r.stdout.split("\n")[1]).toBe(`callers(${REAL}):`);
    expect(r.stdout).toContain("uses_it (deco.py)");
    expect(egr(["callees", ASKED]).stdout.split("\n")[0]).toBe(NOTE);
  });

  it("CLI --json: both names are fields, and --text-check looks for the real one [misspelt-cli-json]", () => {
    const r = egr(["callers", ASKED, "--json"]);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.requestedSymbol).toBe(ASKED);
    expect(out.symbol).toBe(REAL);
    expect(names(out.graph)).toEqual(["uses_it@deco.py"]);
    expect(r.stderr).toContain(NOTE);
    const checked = JSON.parse(egr(["callers", ASKED, "--text-check", "--json"]).stdout);
    expect(checked.textCheck.name).toBe(REAL);
    expect(checked.textCheck.total).toBeGreaterThan(0);
  });

  it("MCP: call_chain names both, first, also when the answer is cut to a size [misspelt-mcp-fields]", async () => {
    const r = await chain({ symbol: ASKED });
    expect(r.isError, r.text).toBe(false);
    expect(Object.keys(r.json)[0]).toBe("note");
    expect(r.json).toMatchObject({ note: NOTE, requestedSymbol: ASKED, symbol: REAL, substituted: true, symbolFound: true });
    expect(names(r.json.callers)).toEqual(["uses_it@deco.py"]);
    for (const maxTokens of [100, 120, 160, 200, 250]) {
      const cut = await chain({ symbol: ASKED, maxTokens });
      expect(cut.isError).toBe(false);
      expect(cut.text.length, cut.text).toBeLessThanOrEqual(maxTokens * 4);
      expect(cut.json, cut.text).toMatchObject({ requestedSymbol: ASKED, symbol: REAL, substituted: true });
    }
  });

  it("MCP: a small maxTokens keeps the whole names and the warning that calls can be missing [misspelt-mcp-small-limit]", async () => {
    for (const [asked, method] of [["Account.persist", "persist"], ["Alpha.store", "store"]] as const) {
      for (const maxTokens of [100, 120, 150]) {
        const cut = await chain({ symbol: asked, maxTokens });
        expect(cut.isError, cut.text).toBe(false);
        expect(cut.text.length, cut.text).toBeLessThanOrEqual(maxTokens * 4);
        expect(cut.json, cut.text).toMatchObject({ requestedSymbol: asked, symbol: method });
        expect(cut.json.note, cut.text).toMatch(/calls .*(missing|linked by name)/);
      }
    }
    // an answer with nothing to warn about gets no note from being cut
    expect((await chain({ symbol: "Decorator.build", maxTokens: 100 })).json).not.toHaveProperty("note");
  });

  it("MCP: names too long for the limit are cut, and the answer stays inside it and says it was substituted [misspelt-mcp-long-names]", async () => {
    const cut = await chain({ symbol: LONG_ASKED, maxTokens: 100 });
    expect(cut.isError, cut.text).toBe(false);
    expect(cut.text.length, cut.text).toBeLessThanOrEqual(400);
    expect(cut.json.substituted, cut.text).toBe(true);
    expect(cut.json.symbol, cut.text).toBe(`${LONG_NAME.slice(0, 13)}...`);
    expect(cut.json.requestedSymbol, cut.text).toBe(`${LONG_ASKED.slice(0, 13)}...`);
    // a limit they fit keeps them whole
    const fits = await chain({ symbol: LONG_ASKED, maxTokens: 300 });
    expect(fits.json, fits.text).toMatchObject({ requestedSymbol: LONG_ASKED, symbol: LONG_NAME, substituted: true });
  });

  it("CLI and MCP: a name that differs in a word is not taken, one with letters swapped near the end is [misspelt-different-word]", async () => {
    const refused: Array<[string, string]> = [
      ["process_transfer_queue", "process_transform_queue"],
      ["set_refresh_interval_value", "set_refresh_internal_value"],
      ["validate_import_rules", "validate_important_rules"],
      // every word begins alike; less than 85% of the whole name is unchanged
      ["list_row_key_tag", "list_rows_keys_tags"],
    ];
    for (const [asked, near] of refused) {
      const r = egr(["callers", asked]);
      expect(r.status, `${asked}: ${r.stdout}`).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain(`Did you mean: ${near}?`);
      const mcp = await chain({ symbol: asked });
      expect(mcp.isError, mcp.text).toBe(true);
      expect(mcp.text).toContain(`Did you mean: ${near}?`);
    }
    const taken = egr(["callers", "load_configuration_values"]);
    expect(taken.status, taken.stderr).toBe(0);
    expect(taken.stdout.split("\n")[1]).toBe("callers(load_configuratoin_values):");
  });

  it("not taken: a qualified name, two near names, a short name, a file without it [misspelt-refused]", async () => {
    // one character from `decorator_infos_for_class_build`, but it is written as a class's method, and no function is
    // called `class_build`, so nothing but the written form keeps it from being taken
    const qualified = egr(["callers", "decorator_infos_for.class_build"]);
    expect(qualified.status).toBe(1);
    expect(qualified.stdout).toBe("");
    expect(qualified.stderr).toContain("Did you mean: decorator_infos_for_class_build?");
    const two = egr(["callers", "process_payment_recordz"]);
    expect(two.status).toBe(1);
    expect(two.stderr).toContain("Did you mean: process_payment_record, process_payment_records?");
    const short = egr(["callers", "decorater"]);
    expect(short.status).toBe(1);
    expect(short.stderr).toContain("Did you mean: decorator?");
    const elsewhere = egr(["callers", ASKED, "--file", "more.py"]);
    expect(elsewhere.status).toBe(1);
    expect(elsewhere.stderr).toContain(`no function named "${ASKED}" is in the graph`);
    const mcp = await chain({ symbol: ASKED, file: "more.py" });
    expect(mcp.isError).toBe(true);
    expect((await chain({ symbol: ASKED, file: "deco.py" })).json.symbol).toBe(REAL);
  });

  it("a name the graph has is answered as before, with no added field [misspelt-exact-unchanged]", async () => {
    expect(egr(["callers", REAL]).stdout).toBe(
      `callers(${REAL}):\n  uses_it (deco.py)\n  ⚠ 1 more call site(s) of the name "${REAL}" were not linked to a function, ` +
        `so their callers are not listed; search the source for the name to find them.\n`,
    );
    expect(JSON.parse(egr(["callers", REAL, "--json"]).stdout)).toEqual([{ id: "deco.py#uses_it", name: "uses_it", file: "deco.py" }]);
    const r = await chain({ symbol: REAL });
    expect(Object.keys(r.json).slice(0, 3)).toEqual(["symbol", "direction", "depth"]);
    for (const added of ["note", "requestedSymbol", "substituted"]) expect(r.json).not.toHaveProperty(added);
  });
});

describe("what writes to the graph never takes another name", () => {
  const confidences = (): string => egr(["top", "Function", "--limit", "100", "--json"]).stdout;

  it("egr feedback on a misspelt name or id fails and changes no confidence [misspelt-feedback-cli]", () => {
    const before = confidences();
    for (const asked of ["_decorative_infos_for_class", "deco.py#_decorative_infos_for_class", "Decorator.build"]) {
      const r = egr(["feedback", "test_fail", asked]);
      expect(r.status, r.stdout).toBe(1);
    }
    expect(confidences()).toBe(before);
    // the reading does see a change: the same command on a real id moves it
    expect(egr(["feedback", "test_fail", "deco.py#inner_infos"]).status).toBe(0);
    expect(confidences()).not.toBe(before);
  });

  it("ingest_feedback of the writable MCP server changes no other node [misspelt-feedback-mcp]", async () => {
    const before = confidences();
    const conn = GraphConnection.open(db);
    try {
      const server = createMcpServer(conn);
      const writer = new Client({ name: "w", version: "0" });
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(serverSide), writer.connect(clientSide)]);
      const report = (nodeId: string) =>
        writer.callTool({ name: "ingest_feedback", arguments: { type: "test_fail", nodeId } });
      const refused = JSON.stringify(await report("_decorative_infos_for_class"));
      expect(refused).not.toContain("_decorator_infos_for_class");
      // the reading does see a change: a real id moves it
      expect(JSON.stringify(await report("deco.py#inner_deco"))).toContain("deco.py#inner_deco");
      await writer.close();
    } finally {
      await conn.close();
    }
    const changed = (JSON.parse(confidences()) as Array<{ id: string }>).filter(
      (n) => !(JSON.parse(before) as Array<{ id: string }>).some((b) => JSON.stringify(b) === JSON.stringify(n)),
    );
    expect(changed.map((n) => n.id)).toEqual(["deco.py#inner_deco"]);
  });
});

describe("the two rules on their own", () => {
  it("splitQualified reads ., :: and #, keeps a private name, and leaves prose alone", () => {
    expect(splitQualified("A.save")).toEqual({ classPath: "A", method: "save" });
    expect(splitQualified("A::save")).toEqual({ classPath: "A", method: "save" });
    expect(splitQualified("A#save")).toEqual({ classPath: "A", method: "save" });
    expect(splitQualified("M::A#save")).toEqual({ classPath: "M.A", method: "save" });
    expect(splitQualified("A.#save")).toEqual({ classPath: "A", method: "#save" });
    for (const not of ["save", "#save", ".save", "A.", "it: reads a.b"]) expect(splitQualified(not), not).toBeNull();
  });

  it("isSameNameMisspelt takes a misspelling and refuses another function", () => {
    const yes: Array<[string, string]> = [
      ["_decorative_infos_for_class", "_decorator_infos_for_class"],
      ["parse_configuration", "parseConfiguration"],
      ["collect_decorator_info", "collect_decorator_infos"],
      ["load_configuration_values", "load_configuratoin_values"],
      // a known limit: a plural can be another function
      ["fetch_user_account_record", "fetch_user_account_records"],
    ];
    const no: Array<[string, string]> = [
      ["Decorator.build", "decorator"],
      ["parseConfg", "parseConfig"],
      ["load_configuration", "load_configuration_file"],
      ["set_default_timeout", "get_default_timeout"],
      ["enable_telemetry_upload", "disable_telemetry_upload"],
      ["migrate_schema_v1_tables", "migrate_schema_v2_tables"],
      ["_dataclass_schema_for_model", "dataclass_schema_for_model"],
      ["request_to_json_payload", "request_to_bson_payload"],
      ["validate_contract", "validate_content"],
      ["process_information_batch", "process_informal_batch"],
      // the two words that differ share too little of the longer one
      ["process_transfer_queue", "process_transform_queue"],
      ["set_refresh_interval_value", "set_refresh_internal_value"],
      ["validate_import_rules", "validate_important_rules"],
      // every word that differs passes: only the similarity threshold (between 0.80 and 0.85 here) refuses these
      ["list_row_key_tag", "list_rows_keys_tags"],
      ["sync_user_role", "syncs_users_roles"],
    ];
    for (const [a, b] of yes) expect(isSameNameMisspelt(a, b), `${a} -> ${b}`).toBe(true);
    for (const [a, b] of no) expect(isSameNameMisspelt(a, b), `${a} -> ${b}`).toBe(false);
  });
});
