// SPDX-License-Identifier: MIT
/**
 * `egr serve` must answer a request it cannot take and go on serving.
 *
 * The Node-to-Fetch bridge builds a `Request` from what arrived. `new Request` refuses some of what Node's
 * HTTP server accepts (the TRACE method, a Host header that is not a host), and that rejection used to be
 * unhandled: one such request ended the server process.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, request } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nodeRequestListener } from "../src/api/node-bridge.js";
import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";

let egr: BuiltEgr;
let dir: string;
let server: ChildProcess;
let port: number;
let stderr = "";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createNetServer();
    s.on("error", reject);
    s.listen(0, () => {
      const { port: p } = s.address() as AddressInfo;
      s.close(() => resolve(p));
    });
  });
}

/** One request; resolves with the status, or with why there was none. */
function send(method: string, path: string, headers: Record<string, string> = {}): Promise<number | string> {
  return new Promise((resolve) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers, timeout: 10_000 }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", (err) => resolve(err.message));
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.end();
  });
}

/** Start `egr serve` on `port`; rejects with what it said when it ends before it listens. */
async function start(): Promise<void> {
  port = await freePort();
  stderr = "";
  server = spawn(process.execPath, [egr.cli, "serve", "--port", String(port)], {
    cwd: dir,
    env: { ...process.env, ENGRAM_DB: join(dir, "graph.db") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stderr!.on("data", (d: Buffer) => (stderr += d.toString()));
  await new Promise<void>((resolve, reject) => {
    server.on("close", (code) => reject(new Error(`serve ended before it listened (${code}): ${stderr}`)));
    server.stdout!.on("data", (d: Buffer) => {
      if (d.toString().includes("REST on")) resolve();
    });
  });
}

beforeAll(async () => {
  egr = buildEgr();
  dir = mkdtempSync(join(tmpdir(), "egr-serve-bad-request-"));
  // Another process can take the free port before the server does; then ask for another one.
  for (let attempt = 1; ; attempt++) {
    try {
      await start();
      return;
    } catch (err) {
      if (attempt === 3 || !String(err).includes("EADDRINUSE")) throw err;
    }
  }
}, 120_000);

afterAll(async () => {
  if (server && server.exitCode === null && server.signalCode === null) {
    const gone = new Promise((resolve) => server.once("exit", resolve));
    server.kill("SIGTERM");
    await gone;
  }
  egr?.cleanup();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("egr serve on a request the bridge cannot turn into a Fetch request", () => {
  it.each([
    ["the TRACE method", "TRACE", {}],
    ["a Host header that is not a host", "GET", { host: "a b" }],
  ])("answers %s with 400 and keeps serving", async (_name, method, headers) => {
    expect(await send(method, "/health", headers)).toBe(400);
    expect(await send("GET", "/health")).toBe(200);
    expect(server.exitCode).toBeNull();
  });
});

describe("the request bridge `egr serve` uses", () => {
  it("passes a request body to the handler, and answers 500 when the handler fails", async () => {
    const bridge = createHttpServer(
      nodeRequestListener(async (r) => {
        const body = await r.text();
        if (body !== "hello") throw new Error(`no: ${body}`);
        return new Response("taken", { status: 201, headers: { "x-seen": "yes" } });
      }),
    );
    await new Promise<void>((resolve) => bridge.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(bridge.address() as AddressInfo).port}/`;
    try {
      const ok = await fetch(url, { method: "POST", body: "hello" });
      expect([ok.status, ok.headers.get("x-seen"), await ok.text()]).toEqual([201, "yes", "taken"]);
      const failed = await fetch(url, { method: "POST", body: "other" });
      expect([failed.status, await failed.json()]).toEqual([500, { error: "no: other" }]);
    } finally {
      bridge.closeAllConnections();
      await new Promise((resolve) => bridge.close(resolve));
    }
  });
});
