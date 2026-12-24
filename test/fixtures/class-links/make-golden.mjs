// SPDX-License-Identifier: MIT
// Writes what a build of egr gives for every case of cases.json: node make-golden.mjs <dist directory> > golden-<version>.json
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { extractProject } = await import(pathToFileURL(join(resolve(process.argv[2]), "index.js")).href);
const cases = JSON.parse(readFileSync(new URL("./cases.json", import.meta.url), "utf8"));
const lines = cases.map(({ case: name, files }) => {
  const { fragment } = extractProject(Object.entries(files).map(([path, source]) => ({ path, source })));
  const calls = fragment.edges.filter((e) => e.label === "CALLS").map((e) => `${e.from}->${e.to}`);
  return `  ${JSON.stringify(name)}: ${JSON.stringify(calls.sort())}`;
});
process.stdout.write(`{\n${lines.join(",\n")}\n}\n`);
