// SPDX-License-Identifier: MIT
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { create, toBinary } from "@bufbuild/protobuf";

import { GraphConnection } from "../src/graph-db/connection.js";
import {
  DocumentSchema,
  IndexSchema,
  OccurrenceSchema,
  RelationshipSchema,
  SymbolInformationSchema,
  SymbolRole,
} from "../src/code-graph/providers/scip/scip_pb.js";
import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";
import { runEgr } from "./helpers/run-egr.js";

/**
 * `egr callers <name>` linked calls to the seed function by bare name when the call plainly went somewhere else, and
 * neither `--file` nor a SCIP overlay took the link away (seen on httpx: `b64encode(s).decode()` listed as a caller
 * of the project's `decode`, `urlencode` imported from `urllib.parse` listed as a caller of the project's
 * `urlencode`). Each describe below is one kind of call, run through the built `egr` CLI as a child process against
 * a small Python project this file writes; the answer is read back from `egr callers --json` (or `egr callees`).
 *
 *  - no SCIP: `egr index <dir>`  — tree-sitter only;
 *  - SCIP:    `egr index <dir> --scip <file>` — the same, plus a SCIP index this file builds the way scip-python
 *    writes one (reference occurrences on the callee's name token; symbols of the standard library carry a package
 *    that defines nothing in the project). No external indexer runs here; the .scip is synthetic.
 *
 * The child processes get none of the variables git exports to a hook (`git rev-parse --local-env-vars`).
 */

let built: BuiltEgr;
let work: string;
let proj: string;
let env: NodeJS.ProcessEnv;
let dbPlain: string;
let dbScip: string;
let scipOut: string;

const files: Record<string, string> = {
  "pkg/__init__.py": "\n",
  // two classes of one file define `feed`, and `flush` calls its OWN class's; only one class of the project defines
  // `decode`, which is what keeps a receiver nothing is known about linked to it (with two, nothing is picked)
  "pkg/_decoders.py": [
    "class IdentityDecoder:",
    "    def feed(self, data):",
    "        return data",
    "",
    "    def flush(self):",
    '        return self.feed(b"")',
    "",
    "",
    "class GZipDecoder:",
    "    def feed(self, data):",
    "        return data",
    "",
    "    def decode(self, data):",
    "        return data",
    "",
  ].join("\n"),
  // built-in methods: a call result's `.decode()` and a parameter's `.decode()` (bytes, per the SCIP index);
  // the non-ASCII string before the second call puts the UTF-8 column and the UTF-16 column of `decode` apart
  "pkg/_auth.py": [
    "from base64 import b64encode",
    "",
    "",
    "def basic_auth(user):",
    "    return b64encode(user).decode()",
    "",
    "",
    "def plain_bytes(value):",
    '    label = "ü"; text = value.decode("ascii")',
    "    return label + text",
    "",
  ].join("\n"),
  // a method called on a literal
  "pkg/_literal.py": ["def ascii_text():", '    return b"abc".decode()', ""].join("\n"),
  // a true caller: an instance of a project decoder
  "pkg/_stream.py": [
    "from ._decoders import GZipDecoder",
    "",
    "",
    "def decompress(data):",
    "    decoder = GZipDecoder()",
    "    return decoder.decode(data)",
    "",
  ].join("\n"),
  // `util.squeeze()` through a project module the file imports: import-resolved, not a method-name-only match
  "pkg/util.py": ["def squeeze(data):", "    return data", ""].join("\n"),
  "pkg/_viaimport.py": ["from pkg import util", "", "", "def via_module(data):", "    return util.squeeze(data)", ""].join("\n"),
  // an untyped receiver the SCIP index says nothing about: tree-sitter's link stays
  "pkg/_untyped.py": ["def run_any(thing):", "    return thing.decode(1)", ""].join("\n"),
  // imported from outside the project vs from the project
  "pkg/_urlparse.py": ["def urlencode(items):", '    return ""', ""].join("\n"),
  "pkg/_content.py": ["from urllib.parse import urlencode", "", "", "def encode_urlencoded(data):", "    return urlencode(data)", ""].join("\n"),
  "pkg/_request.py": ["from ._urlparse import urlencode", "", "", "def build_query(items):", "    return urlencode(items)", ""].join("\n"),
  // an absolute import of the project's own module is not "outside"
  "pkg/_abs_user.py": ["from pkg._urlparse import urlencode", "", "", "def build_abs(items):", "    return urlencode(items)", ""].join("\n"),
  "pkg/_jsonish.py": ["def dumps(obj):", '    return ""', ""].join("\n"),
  "pkg/_writer.py": ["import json", "", "", "def write(obj):", "    return json.dumps(obj)", ""].join("\n"),
  "pkg/_serial.py": ["from . import _jsonish", "", "", "def serialize(obj):", "    return _jsonish.dumps(obj)", ""].join("\n"),
  // `self.close()` in the transport base reaches the transport's own `close`, not the response's
  "pkg/_transports/__init__.py": "\n",
  "pkg/_transports/base.py": [
    "class BaseTransport:",
    "    def __exit__(self, *args):",
    "        self.close()",
    "",
    "    def handle_request(self, request):",
    "        raise NotImplementedError",
    "",
    "    def close(self):",
    "        pass",
    "",
  ].join("\n"),
  "pkg/_transports/default.py": [
    "from .base import BaseTransport",
    "",
    "",
    "class HTTPTransport(BaseTransport):",
    "    def handle_request(self, request):",
    "        return request",
    "",
  ].join("\n"),
  "pkg/_models.py": ["class Response:", "    def close(self):", "        pass", ""].join("\n"),
  // a polymorphic true caller: `transport` is typed as the base transport
  "pkg/_client.py": [
    "class Client:",
    "    def send(self, request, transport):",
    "        response = transport.handle_request(request)",
    "        response.close()",
    "        return response",
    "",
  ].join("\n"),
  // a project function whose SCIP definition does not map onto a tree-sitter node (here: placed on the comment line)
  "pkg/_hooks.py": ["# event hooks", "def on_event(x):", "    return x", ""].join("\n"),
  "pkg/_hook_user.py": ["def fire(holder):", "    return holder.on_event(1)", ""].join("\n"),
  // a module-qualified call to an outside module in a file that has a method of the same name: not that method
  "pkg/_codec.py": [
    "import json",
    "",
    "",
    "class Codec:",
    "    def loads(self, text):",
    "        return text",
    "",
    "    def parse(self, text):",
    "        return json.loads(text)",
    "",
  ].join("\n"),
  // an outside-imported name the file also defines at the top level: the file's own definition wins
  "pkg/_paths.py": [
    "from os.path import normpath",
    "",
    "",
    "def normpath(p):",
    "    return p",
    "",
    "",
    "def clean(p):",
    "    return normpath(p)",
    "",
  ].join("\n"),
  // TypeScript: a method called on a string literal, and `this.x()` in one of two classes defining `render`
  "ts/util.ts": "export function repeat(n: number) { return n; }\n",
  "ts/banner.ts": 'export function banner() { return "-".repeat(3); }\n',
  "ts/views.ts": [
    "export class Card {",
    "  render() { return 1; }",
    "  paint() { return this.render(); }",
    "}",
    "export class Badge {",
    "  render() { return 2; }",
    "}",
    "",
  ].join("\n"),
  // `self.get()` in a mixin whose base is outside the project (flask's `SessionMixin(MutableMapping)`): the SCIP index
  // resolves it to the outside `Mapping.get`, but a project subclass overrides `get`, so at run time it can be that
  // override. `Bag(dict)` calls `self.get()` too, and no project subclass of `Bag` defines `get`.
  "pkg/_session.py": [
    "from typing import MutableMapping",
    "",
    "",
    "class SessionMixin(MutableMapping):",
    "    def permanent(self):",
    '        return self.get("_permanent", False)',
    "",
    "    @classmethod",
    "    def fresh(cls):",
    '        return cls.get(None, "_fresh")',
    "",
    "",
    "class SecureSession(SessionMixin):",
    "    def get(self, key, default=None):",
    "        return default",
    "",
    "",
    "class Bag(dict):",
    "    def peek(self, key):",
    "        return self.get(key)",
    "",
  ].join("\n"),
  // `widget.render()` in a file that defines its own top-level `render`: tree-sitter takes the file's `render`; the SCIP
  // index says it is `Widget.render` of another file
  "pkg/_widgets.py": ["class Widget:", "    def render(self):", "        return 1", ""].join("\n"),
  "pkg/_render.py": ["def render(x):", "    return x", "", "", "def show(widget):", "    return widget.render()", ""].join("\n"),
  // a file's own definition and a same-name one elsewhere
  "pkg/_utils.py": ["def trace(msg):", "    pass", ""].join("\n"),
  "pkg/_main.py": ["def trace(event):", "    pass", "", "", "def main():", '    trace("x")', ""].join("\n"),
  // a parameter and a local passed as an argument share their name with the project's `handle` (click's
  // `getattr(self._f, name)` and `ReadConsoleW(.., buffer, ..)`); `wire` passes the real `handle` by reference
  "pkg/_handlers.py": ["def handle(event):", "    return event", ""].join("\n"),
  "pkg/_forward.py": [
    "from ._handlers import handle as _real",
    "",
    "",
    "def forward(stream, handle):",
    "    return getattr(stream, handle)",
    "",
    "",
    "def pump(sink):",
    "    handle = sink.open()",
    "    return sink.write(handle)",
    "",
  ].join("\n"),
  "pkg/_wire.py": ["from ._handlers import handle", "", "", "def wire(app):", "    return app.register(handle)", ""].join("\n"),
  // a local that is called, not passed: it may hold the project's `handle`, so tree-sitter's link stays
  "pkg/_runner.py": ["def run(cb):", "    handle = cb", "    return handle()", ""].join("\n"),
};

// ---- a synthetic SCIP index, shaped like scip-python's ------------------------------------------------------------

const PROJECT = "scip-python python fx 0";
const STDLIB = "scip-python python python-stdlib 3.11";
const sym = (module: string, path: string): string => `${PROJECT} \`${module}\`/${path}`;

/**
 * `[line, startCharacter, endCharacter]` of `token` inside the unique `needle` of `source`: in UTF-16 code units (what
 * scip-python counts), or in UTF-8 bytes when `utf8` (what an indexer declaring that encoding counts — on a non-ASCII
 * line the two differ, and the overlay must still find the call site).
 */
function rangeOf(source: string, needle: string, token: string, utf8 = false): number[] {
  const at = source.indexOf(needle);
  if (at < 0 || source.indexOf(needle, at + 1) >= 0) throw new Error(`needle not unique: ${needle}`);
  const offset = at + needle.indexOf(token);
  const before = source.slice(0, offset);
  const line = before.split("\n").length - 1;
  const lineStart = before.lastIndexOf("\n") + 1;
  const col = utf8 ? Buffer.byteLength(source.slice(lineStart, offset), "utf8") : offset - lineStart;
  return [line, col, col + token.length];
}

type Occ = [path: string, needle: string, token: string, symbol: string, definition?: boolean, utf8?: boolean];

const occurrences: Occ[] = [
  // definitions
  ["pkg/_decoders.py", "class IdentityDecoder:\n    def feed", "feed", sym("pkg._decoders", "IdentityDecoder#feed()."), true],
  ["pkg/_decoders.py", "def flush", "flush", sym("pkg._decoders", "IdentityDecoder#flush()."), true],
  ["pkg/_decoders.py", "    def decode", "decode", sym("pkg._decoders", "GZipDecoder#decode()."), true],
  ["pkg/_auth.py", "def basic_auth", "basic_auth", sym("pkg._auth", "basic_auth()."), true],
  ["pkg/_auth.py", "def plain_bytes", "plain_bytes", sym("pkg._auth", "plain_bytes()."), true],
  ["pkg/_stream.py", "def decompress", "decompress", sym("pkg._stream", "decompress()."), true],
  ["pkg/_untyped.py", "def run_any", "run_any", sym("pkg._untyped", "run_any()."), true],
  ["pkg/_literal.py", "def ascii_text", "ascii_text", sym("pkg._literal", "ascii_text()."), true],
  ["pkg/_urlparse.py", "def urlencode", "urlencode", sym("pkg._urlparse", "urlencode()."), true],
  ["pkg/_content.py", "def encode_urlencoded", "encode_urlencoded", sym("pkg._content", "encode_urlencoded()."), true],
  ["pkg/_request.py", "def build_query", "build_query", sym("pkg._request", "build_query()."), true],
  ["pkg/_transports/base.py", "def __exit__", "__exit__", sym("pkg._transports.base", "BaseTransport#__exit__()."), true],
  ["pkg/_transports/base.py", "def handle_request", "handle_request", sym("pkg._transports.base", "BaseTransport#handle_request()."), true],
  ["pkg/_transports/base.py", "def close", "close", sym("pkg._transports.base", "BaseTransport#close()."), true],
  ["pkg/_transports/default.py", "def handle_request", "handle_request", sym("pkg._transports.default", "HTTPTransport#handle_request()."), true],
  ["pkg/_models.py", "def close", "close", sym("pkg._models", "Response#close()."), true],
  ["pkg/_client.py", "def send", "send", sym("pkg._client", "Client#send()."), true],
  // references
  ["pkg/_decoders.py", "self.feed(", "feed", sym("pkg._decoders", "IdentityDecoder#feed().")],
  ["pkg/_auth.py", "b64encode(user)", "b64encode", `${STDLIB} base64/b64encode().`],
  ["pkg/_auth.py", "b64encode(user).decode()", "decode", `${STDLIB} builtins/bytes#decode().`],
  ["pkg/_auth.py", 'value.decode("ascii")', "decode", `${STDLIB} builtins/bytes#decode().`, false, true],
  ["pkg/_stream.py", "decoder.decode(data)", "decode", sym("pkg._decoders", "GZipDecoder#decode().")],
  ["pkg/_content.py", "return urlencode(data)", "urlencode", `${STDLIB} \`urllib.parse\`/urlencode().`],
  ["pkg/_request.py", "return urlencode(items)", "urlencode", sym("pkg._urlparse", "urlencode().")],
  ["pkg/_abs_user.py", "return urlencode(items)", "urlencode", sym("pkg._urlparse", "urlencode().")],
  ["pkg/_transports/base.py", "self.close()", "close", sym("pkg._transports.base", "BaseTransport#close().")],
  ["pkg/_client.py", "transport.handle_request(request)", "handle_request", sym("pkg._transports.base", "BaseTransport#handle_request().")],
  ["pkg/_client.py", "response.close()", "close", sym("pkg._models", "Response#close().")],
  ["pkg/_hooks.py", "# event hooks", "event", sym("pkg._hooks", "on_event()."), true],
  ["pkg/_hook_user.py", "def fire", "fire", sym("pkg._hook_user", "fire()."), true],
  ["pkg/_hook_user.py", "holder.on_event(1)", "on_event", sym("pkg._hooks", "on_event().")],
  ["pkg/_widgets.py", "def render", "render", sym("pkg._widgets", "Widget#render()."), true],
  ["pkg/_render.py", "def render", "render", sym("pkg._render", "render()."), true],
  ["pkg/_render.py", "def show", "show", sym("pkg._render", "show()."), true],
  ["pkg/_render.py", "widget.render()", "render", sym("pkg._widgets", "Widget#render().")],
  ["pkg/_session.py", "def permanent", "permanent", sym("pkg._session", "SessionMixin#permanent()."), true],
  ["pkg/_session.py", "def get", "get", sym("pkg._session", "SecureSession#get()."), true],
  ["pkg/_session.py", "def peek", "peek", sym("pkg._session", "Bag#peek()."), true],
  ["pkg/_session.py", 'self.get("_permanent"', "get", `${STDLIB} typing/Mapping#get().`],
  ["pkg/_session.py", "def fresh", "fresh", sym("pkg._session", "SessionMixin#fresh()."), true],
  ["pkg/_session.py", 'cls.get(None, "_fresh")', "get", `${STDLIB} typing/Mapping#get().`],
  ["pkg/_session.py", "self.get(key)", "get", `${STDLIB} builtins/dict#get().`],
  ["pkg/_handlers.py", "def handle", "handle", sym("pkg._handlers", "handle()."), true],
  ["pkg/_forward.py", "def forward", "forward", sym("pkg._forward", "forward()."), true],
  ["pkg/_forward.py", "def pump", "pump", sym("pkg._forward", "pump()."), true],
  ["pkg/_forward.py", "getattr(stream, handle)", "getattr", `${STDLIB} builtins/getattr().`],
  ["pkg/_forward.py", "getattr(stream, handle)", "handle", sym("pkg._forward", "forward().(handle)")],
  ["pkg/_forward.py", "sink.write(handle)", "handle", "local 3"],
  ["pkg/_wire.py", "def wire", "wire", sym("pkg._wire", "wire()."), true],
  ["pkg/_wire.py", "app.register(handle)", "handle", sym("pkg._handlers", "handle().")],
  ["pkg/_runner.py", "def run", "run", sym("pkg._runner", "run()."), true],
  ["pkg/_runner.py", "return handle()", "handle", "local 1"],
  // pkg/_untyped.py: the document is there (its definition above) but has no occurrence at `thing.decode(1)` — the
  // indexer could not type `thing`, so tree-sitter's name match is all there is
];

/** Class hierarchy, as scip-python records it: the subclass's SymbolInformation, `is_implementation` of each base. */
const classBases: Array<[file: string, cls: string, base: string]> = [
  ["pkg/_session.py", sym("pkg._session", "SessionMixin#"), `${STDLIB} typing/MutableMapping#`],
  ["pkg/_session.py", sym("pkg._session", "SecureSession#"), sym("pkg._session", "SessionMixin#")],
  ["pkg/_session.py", sym("pkg._session", "Bag#"), `${STDLIB} builtins/dict#`],
];

function writeScip(path: string): void {
  const docs = new Map<string, ReturnType<typeof create<typeof DocumentSchema>>>();
  for (const [file, needle, token, symbol, definition, utf8] of occurrences) {
    let doc = docs.get(file);
    if (!doc) {
      doc = create(DocumentSchema, { relativePath: file, language: "python" });
      docs.set(file, doc);
    }
    const [line, start, end] = rangeOf(files[file]!, needle, token, utf8);
    doc.occurrences.push(
      create(OccurrenceSchema, {
        symbol,
        symbolRoles: definition ? SymbolRole.Definition : 0,
        typedRange: { case: "singleLineRange", value: { line: line!, startCharacter: start!, endCharacter: end! } },
      }),
    );
  }
  for (const [file, cls, base] of classBases) {
    docs.get(file)!.symbols.push(
      create(SymbolInformationSchema, { symbol: cls, relationships: [create(RelationshipSchema, { symbol: base, isImplementation: true })] }),
    );
  }
  writeFileSync(path, toBinary(IndexSchema, create(IndexSchema, { documents: [...docs.values()] })));
}

// ---- running the CLI ----------------------------------------------------------------------------------------------

function isolatedEnv(home: string): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...process.env };
  for (const n of execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8", env: process.env }).split("\n")) {
    if (n.trim()) delete e[n.trim()];
  }
  return {
    ...e,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    GIT_CONFIG_GLOBAL: join(home, "empty-gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CEILING_DIRECTORIES: dirname(work),
  };
}

const egrOn = (db: string, ...args: string[]) => runEgr(built.cli, args, { env: { ...env, ENGRAM_DB: db }, cwd: work });

interface Row {
  id: string;
  name: string;
  file: string;
}

function rows(db: string, cmd: "callers" | "callees", name: string, file?: string): Row[] {
  const r = egrOn(db, cmd, name, "--depth", "1", ...(file ? ["--file", file] : []), "--json");
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as Row[];
}
const callerFiles = (db: string, name: string, file?: string): string[] => [...new Set(rows(db, "callers", name, file).map((x) => x.file))].sort();
const callerIds = (db: string, name: string, file?: string): string[] => rows(db, "callers", name, file).map((x) => x.id).sort();

beforeAll(() => {
  built = buildEgr();
  work = realpathSync.native(mkdtempSync(join(tmpdir(), "egr-collide-")));
  const home = join(work, "home");
  mkdirSync(home);
  proj = join(work, "proj");
  env = isolatedEnv(home);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(proj, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  const scip = join(work, "fx.scip");
  writeScip(scip);

  dbPlain = join(work, "plain.db");
  const a = egrOn(dbPlain, "index", proj);
  if (a.status !== 0) throw new Error(`index failed: ${a.stderr}`);
  dbScip = join(work, "scip.db");
  const b = egrOn(dbScip, "index", proj, "--scip", scip);
  if (b.status !== 0) throw new Error(`index --scip failed: ${b.stderr}`);
  scipOut = b.stdout;
}, 180_000);

afterAll(() => {
  built?.cleanup();
  rmSync(work, { recursive: true, force: true });
});

describe("a built-in method is not a call to the project's function of that name (egr callers)", () => {
  it("no SCIP: a method called on a literal is not a caller; unknown receivers stay listed [collide-builtin-literal]", () => {
    const ids = callerIds(dbPlain, "decode");
    expect(ids).not.toContain("pkg/_literal.py#ascii_text");
    expect(callerFiles(dbPlain, "decode")).not.toContain("pkg/_literal.py");
    // tree-sitter cannot type these, so they stay (marked low confidence, see below)
    expect(ids).toContain("pkg/_auth.py#basic_auth");
    expect(ids).toContain("pkg/_auth.py#plain_bytes");
    // the true caller
    expect(ids).toContain("pkg/_stream.py#decompress");
  });

  it("SCIP: where the index resolved `.decode()` to bytes.decode, the name-matched edge is gone; a project decoder and an untyped receiver stay [collide-builtin-scip]", () => {
    const files = callerFiles(dbScip, "decode");
    expect(files).not.toContain("pkg/_auth.py");
    expect(files).not.toContain("pkg/_literal.py");
    expect(files).toContain("pkg/_stream.py");
    expect(files).toContain("pkg/_untyped.py");
    // `--file` asks about the same definitions here (the one `decode` sits in _decoders.py) and gives the same answer
    expect(callerFiles(dbScip, "decode", "pkg/_decoders.py")).toEqual(files);
    expect(scipOut).toMatch(/name-matched call\(s\) replaced by what the SCIP index resolved/);
  });

  it("no SCIP: a method-name-only match is written with the lowest confidence, a bare unique name above it [collide-low-confidence]", async () => {
    const conn = GraphConnection.open(dbPlain, { readOnly: true });
    try {
      const read = async (from: string): Promise<number> => {
        const r = await conn.query(`MATCH (a:Function {id: $from})-[c:CALLS]->(:Function) RETURN c.confidence AS confidence`, { from });
        return Number(r[0]?.confidence);
      };
      expect(await read("pkg/_auth.py#plain_bytes")).toBe(0.4);
      expect(await read("pkg/_untyped.py#run_any")).toBe(0.4);
      expect(await read("pkg/_main.py#main")).toBe(0.8);
      // `from pkg import util` + `util.squeeze()`: a module the file imports, so import-resolved (0.7), not the method-name-only 0.4
      expect(await read("pkg/_viaimport.py#via_module")).toBe(0.7);
    } finally {
      await conn.close();
    }
  });
});

describe("a name imported from outside the project is not the project's function of that name (egr callers)", () => {
  it("no SCIP: `from urllib.parse import urlencode` and `import json` + `json.dumps()` are not callers; project imports are [collide-outside-import]", () => {
    expect(callerFiles(dbPlain, "urlencode")).toEqual(["pkg/_abs_user.py", "pkg/_request.py"]);
    expect(callerFiles(dbPlain, "dumps")).toEqual(["pkg/_serial.py"]);
  });

  it("SCIP: a reference to a project symbol the overlay could not map to a graph node does not decide the call site [collide-scip-unmapped-kept]", () => {
    expect(callerFiles(dbScip, "on_event")).toEqual(["pkg/_hook_user.py"]);
    expect(callerFiles(dbPlain, "on_event")).toEqual(["pkg/_hook_user.py"]);
  });

  it("SCIP: the same answer [collide-outside-import-scip]", () => {
    expect(callerFiles(dbScip, "urlencode")).toEqual(["pkg/_abs_user.py", "pkg/_request.py"]);
    expect(callerFiles(dbScip, "dumps")).toEqual(["pkg/_serial.py"]);
  });
});

describe("outside-import edge cases and TypeScript (egr callers / callees)", () => {
  it("no SCIP: `json.loads()` in a file whose class defines `loads` is not a call to that method [collide-outside-module-vs-same-file-method]", () => {
    expect(rows(dbPlain, "callees", "parse").map((r) => r.id)).toEqual([]);
    expect(callerIds(dbPlain, "loads")).not.toContain("pkg/_codec.py#Codec.parse");
  });

  it("no SCIP: a bare call to a name the file imports from outside AND defines at the top level goes to the file's definition [collide-outside-shadowed-by-local-def]", () => {
    expect(rows(dbPlain, "callees", "clean").map((r) => r.id)).toEqual(["pkg/_paths.py#normpath"]);
  });

  it("TypeScript: a method called on a string literal is not a caller; `this.render()` goes to its own class [collide-ts-literal-and-this]", () => {
    expect(callerFiles(dbPlain, "repeat")).toEqual([]);
    expect(rows(dbPlain, "callees", "paint").map((r) => r.id)).toEqual(["ts/views.ts#Card.render"]);
  });
});

describe("`self.x()` reaches the caller's own class (egr callees / callers)", () => {
  it("no SCIP: `self.feed()` in IdentityDecoder goes to IdentityDecoder.feed, not to the file's last `feed` [collide-self-own-class]", () => {
    expect(rows(dbPlain, "callees", "flush").map((r) => r.id)).toEqual(["pkg/_decoders.py#IdentityDecoder.feed"]);
  });

  it("guard (already true before this change): `--file` keeps a same-file `self.close()` apart from another file's `close` [collide-self-file-guard]", () => {
    for (const db of [dbPlain, dbScip]) {
      expect(callerFiles(db, "close", "pkg/_models.py")).not.toContain("pkg/_transports/base.py");
      expect(callerFiles(db, "close", "pkg/_transports/base.py")).toEqual(["pkg/_transports/base.py"]);
    }
  });
});

describe("a file's own definition of a name (egr callers)", () => {
  it("guard (already true before this change): `--file` gives the same-file caller to the file's own `trace` only [collide-same-file-guard]", () => {
    for (const db of [dbPlain, dbScip]) {
      expect(callerFiles(db, "trace", "pkg/_main.py")).toEqual(["pkg/_main.py"]);
      expect(callerFiles(db, "trace", "pkg/_utils.py")).toEqual([]);
    }
  });
});

describe("a polymorphic true caller is kept (egr callers)", () => {
  it("SCIP: `transport.handle_request()` typed as the base transport stays a caller, merged and with --file [collide-polymorphic-kept]", () => {
    expect(callerFiles(dbScip, "handle_request")).toEqual(["pkg/_client.py"]);
    expect(callerFiles(dbScip, "handle_request", "pkg/_transports/base.py")).toEqual(["pkg/_client.py"]);
    expect(callerFiles(dbScip, "close", "pkg/_models.py")).toEqual(["pkg/_client.py"]);
  });

  it("SCIP: a call the index resolved to another same-name project function is linked there, not to the file's own one [collide-scip-other-project-function]", () => {
    // tree-sitter alone: the file's own `render` (the wrong one)
    expect(callerIds(dbPlain, "render", "pkg/_render.py")).toEqual(["pkg/_render.py#show"]);
    // with SCIP: only `Widget.render`
    expect(callerIds(dbScip, "render", "pkg/_render.py")).toEqual([]);
    expect(callerIds(dbScip, "render", "pkg/_widgets.py")).toEqual(["pkg/_render.py#show"]);
  });

  it("SCIP: `self.get()` / `cls.get()` resolved to an outside base's method stay callers when a project subclass overrides `get` [collide-self-outside-base-overridden]", () => {
    // tree-sitter alone lists the two whose subclass has a `get` (sanity: the edges exist before the overlay), and not
    // `Bag.peek`: `Bag` extends `dict` and nothing of the project extends `Bag`
    expect(callerIds(dbPlain, "get")).toEqual([
      "pkg/_session.py#SessionMixin.fresh",
      "pkg/_session.py#SessionMixin.permanent",
    ]);
    // with SCIP: `SessionMixin`'s methods can reach `SecureSession.get` at run time, so they stay; `Bag.peek` is `dict.get`
    for (const file of [undefined, "pkg/_session.py"]) {
      expect(callerIds(dbScip, "get", file)).toEqual(["pkg/_session.py#SessionMixin.fresh", "pkg/_session.py#SessionMixin.permanent"]);
    }
  });

  it("no SCIP: a parameter or local passed as an argument is linked by name to the project's `handle` (what --scip corrects) [collide-byref-variable-plain]", () => {
    expect(callerIds(dbPlain, "handle")).toEqual(["pkg/_forward.py#forward", "pkg/_forward.py#pump", "pkg/_runner.py#run", "pkg/_wire.py#wire"]);
  });

  it("SCIP: an argument the index says is a parameter or a local is not a caller; the function passed by reference and a called local stay [collide-byref-variable-scip]", () => {
    for (const file of [undefined, "pkg/_handlers.py"]) expect(callerIds(dbScip, "handle", file)).toEqual(["pkg/_runner.py#run", "pkg/_wire.py#wire"]);
  });

  it("the --json answer is still the bare array of {id, name, file} [collide-json-shape]", () => {
    const r = egrOn(dbScip, "callers", "decode", "--depth", "1", "--json");
    expect(r.status, r.stderr).toBe(0);
    const parsed = JSON.parse(r.stdout) as unknown;
    expect(Array.isArray(parsed)).toBe(true);
    for (const row of parsed as Array<Record<string, unknown>>) expect(Object.keys(row).sort()).toEqual(["file", "id", "name"]);
    // the scip fixture really is what the tests above read
    expect(readFileSync(join(work, "fx.scip")).length).toBeGreaterThan(0);
  });
});

describe("a SCIP overlay is not remembered by a later index without it (egr index / egr callers)", () => {
  // Each case builds its own graph, so it runs alone. The edge read back is `basic_auth -> decode` (`b64encode(user).decode()`):
  // tree-sitter links it by name, the SCIP index says it is `bytes.decode`, so `--scip` removes it.
  const EDGE = "pkg/_auth.py#basic_auth";
  const scipFile = (): string => join(work, "fx.scip");

  function indexed(name: string, ...args: string[]): string {
    const db = join(work, `${name}.db`);
    const r = egrOn(db, "index", proj, ...args);
    expect(r.status, r.stderr).toBe(0);
    return db;
  }

  it("a plain `egr index` after `--scip` writes the name-matched edge back [scip-then-plain-index-restores]", () => {
    const db = indexed("roundtrip-plain", "--scip", scipFile());
    expect(callerIds(db, "decode")).not.toContain(EDGE); // the overlay removed it
    indexed("roundtrip-plain"); // same graph file, no --scip
    expect(callerIds(db, "decode")).toContain(EDGE);
  });

  it("`egr index --incremental` after `--scip` writes the name-matched edge back [scip-then-incremental-restores]", () => {
    const db = indexed("roundtrip-incremental", "--scip", scipFile());
    expect(callerIds(db, "decode")).not.toContain(EDGE);
    indexed("roundtrip-incremental", "--incremental");
    expect(callerIds(db, "decode")).toContain(EDGE);
  });

  it("`egr watch` catching up after `--scip` writes the name-matched edge back [scip-then-watch-restores]", async () => {
    const db = indexed("roundtrip-watch", "--scip", scipFile());
    expect(callerIds(db, "decode")).not.toContain(EDGE);
    const child = spawn(process.execPath, [built.cli, "watch", proj], { cwd: work, env: { ...env, ENGRAM_DB: db }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout!.on("data", (d) => (output += String(d)));
    child.stderr!.on("data", (d) => (output += String(d)));
    try {
      let restored = false;
      const end = Date.now() + 90_000;
      while (!restored && Date.now() < end) {
        await new Promise((r) => setTimeout(r, 500));
        if (child.exitCode !== null) throw new Error(`egr watch exited ${child.exitCode}: ${output}`);
        const r = egrOn(db, "callers", "decode", "--depth", "1", "--json");
        if (r.status === 0) restored = (JSON.parse(r.stdout) as Row[]).some((x) => x.id === EDGE); // a refused open (the writer is busy) is retried
      }
      expect(restored, output).toBe(true);
    } finally {
      child.kill("SIGKILL");
    }
  }, 120_000);

  it("`egr index --scip` again removes it once more [scip-again-removes]", () => {
    const db = indexed("roundtrip-again", "--scip", scipFile());
    indexed("roundtrip-again");
    expect(callerIds(db, "decode")).toContain(EDGE);
    indexed("roundtrip-again", "--scip", scipFile());
    expect(callerIds(db, "decode")).not.toContain(EDGE);
  });
});

describe("an existing graph holds an edge the current rules no longer draw; the next full index removes it (egr index; dev-platform #509)", () => {
  // The edge an earlier egr drew and this one does not: `ascii_text` calling `GZipDecoder.decode` through `b"abc".decode()`.
  // It is written into the graph here by hand (the only way to have "an edge an earlier egr wrote" without an earlier egr).
  const STALE_FROM = "pkg/_literal.py#ascii_text";
  const STALE_TO = "pkg/_decoders.py#GZipDecoder.decode";

  async function plantStaleEdge(db: string): Promise<void> {
    const conn = GraphConnection.open(db);
    try {
      await conn.execute(`MATCH (a:Function {id: $from}), (b:Function {id: $to}) CREATE (a)-[:CALLS {call_count: 1}]->(b)`, { from: STALE_FROM, to: STALE_TO });
    } finally {
      await conn.close();
    }
  }

  it("a plain `egr index` removes the stale edge (it is tree-sitter's and the files no longer make it), and the real edges stay [index-removes-stale-edge]", async () => {
    const db = join(work, "stale.db");
    expect(egrOn(db, "index", proj).status).toBe(0);
    expect(callerIds(db, "decode")).not.toContain(STALE_FROM);
    await plantStaleEdge(db);
    expect(callerIds(db, "decode")).toContain(STALE_FROM); // the planted edge is visible to the CLI
    const r = egrOn(db, "index", proj);
    expect(r.status, r.stderr).toBe(0);
    expect(callerIds(db, "decode")).not.toContain(STALE_FROM); // a full index judges the files that stay (#509): no --clean needed
    expect(callerIds(db, "decode")).toContain("pkg/_stream.py#decompress"); // and the real edges are still there
    expect(r.stdout).toMatch(/pruned in files that remain: 0 node\(s\) and 1 edge\(s\)/);
  });
});
