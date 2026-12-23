// SPDX-License-Identifier: MIT
/**
 * Node `http` to Fetch bridge, used by `egr serve` and `npm run dev`.
 *
 * It adapts `app.fetch` onto the built-in server without an extra dependency. Every request is answered:
 * Node's server accepts some that `new Request` refuses (the TRACE method, a Host header that is not a
 * host), and a rejection here is nobody else's to catch, so it would end the process.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";

export type FetchHandler = (request: Request) => Response | Promise<Response>;

function toRequest(req: IncomingMessage): Request {
  const url = `http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`;
  const method = req.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD";
  const init: RequestInit & { duplex?: "half" } = {
    method,
    headers: req.headers as Record<string, string>,
    body: hasBody ? (Readable.toWeb(req) as ReadableStream) : undefined,
  };
  // Node's fetch requires `duplex: "half"` for streamed request bodies.
  if (hasBody) init.duplex = "half";
  return new Request(url, init);
}

/** Answer with `status` and a JSON error, or cut the connection when an answer is already under way. */
function refuse(res: ServerResponse, status: number, err: unknown): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
}

async function answer(handler: FetchHandler, req: IncomingMessage, res: ServerResponse): Promise<void> {
  let request: Request;
  try {
    request = toRequest(req);
  } catch (err) {
    refuse(res, 400, err);
    return;
  }
  try {
    const response = await handler(request);
    res.statusCode = response.status;
    response.headers.forEach((value, key) => res.setHeader(key, value));
    res.end(await response.text());
  } catch (err) {
    refuse(res, 500, err);
  }
}

export function nodeRequestListener(handler: FetchHandler): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => void answer(handler, req, res);
}
