import { createServer as createHttpServer } from "node:http";

import { nodeRequestListener } from "./node-bridge.js";
import { createServer } from "./server.js";

/** The REST API for local development (`npm run dev`), served by `node-bridge.ts`. Not for production. */
const app = createServer();
const port = Number(process.env.PORT ?? 3000);

const server = createHttpServer(nodeRequestListener((request) => app.fetch(request)));

server.listen(port, () => {
  console.log(`EngramGraph dev server listening on http://localhost:${port}`);
});
