#!/usr/bin/env node
// SPDX-License-Identifier: MIT
//
// egr-mcp: an alias. It starts the MCP stdio server of the `engramgraph` package and does nothing else.
// Prefer:  npx -y -p engramgraph egr-mcp
import * as engramgraph from "engramgraph";

if (typeof engramgraph.startMcpStdio !== "function") {
  // stderr only: stdout is the MCP transport.
  process.stderr.write(
    "egr-mcp: the installed engramgraph does not export startMcpStdio (it needs 0.17.0 or newer). " +
      "Run: npx -y -p engramgraph egr-mcp\n",
  );
  process.exit(1);
}

engramgraph.startMcpStdio().catch((err) => {
  process.stderr.write(`[egr-mcp] fatal: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
