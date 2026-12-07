#!/usr/bin/env node
// implements XSPEC-416 R1
/**
 * Assemble one @asiaostrich/engramgraph-algo-<platform> package directory.
 *
 *   node scripts/algo-package.mjs <platform-key> <path/to/libalgo.ryu_extension> <out-dir> [source-run-url]
 *
 * NOTE (dev-platform #501, decision 932): engramgraph no longer depends on these packages --
 * the extension ships inside @asiaostrich/ryugraph >= 25.9.1-asiaostrich.4. This script and
 * .github/workflows/algo-packages.yml stay only until the four published packages are
 * deprecated and the workflow is retired; nothing needs them rebuilt.
 *
 * The package names live here now (they used to be read from algo-extension.ts, which no
 * longer has a per-platform package table); the extension version is still read from that
 * file, the one engramgraph itself uses. test/algo-package-script.test.ts asserts the
 * version parser returns what that module exports and that the keys here are its platforms.
 */
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export const ALGO_PLATFORM_PACKAGES = {
  "win32-x64": "@asiaostrich/engramgraph-algo-win32-x64",
  "linux-x64": "@asiaostrich/engramgraph-algo-linux-x64",
  "linux-arm64": "@asiaostrich/engramgraph-algo-linux-arm64",
  "darwin-arm64": "@asiaostrich/engramgraph-algo-darwin-arm64",
  "darwin-x64": "@asiaostrich/engramgraph-algo-darwin-x64",
};

export function readAlgoConstants(root = ROOT) {
  const src = readFileSync(join(root, "src/structural-memory/algo-extension.ts"), "utf8");
  const version = /export const ALGO_EXTENSION_VERSION = "([^"]+)";/.exec(src)?.[1];
  if (!version) throw new Error("could not read ALGO_EXTENSION_VERSION from algo-extension.ts");
  return { version, packages: { ...ALGO_PLATFORM_PACKAGES } };
}

export function packageJsonFor(platformKey, constants, sourceRun) {
  const name = constants.packages[platformKey];
  if (!name) throw new Error(`unknown platform ${platformKey}; expected one of ${Object.keys(constants.packages).join(", ")}`);
  const [os, cpu] = platformKey.split("-");
  return {
    name,
    version: constants.version,
    description: `Prebuilt ryugraph ALGO extension ${constants.version} for engramgraph on ${platformKey}, so god-nodes, communities and related work without network access.`,
    license: "MIT",
    os: [os],
    cpu: [cpu],
    files: ["libalgo.ryu_extension", "algo-extension.json", "LICENSE", "README.md"],
    repository: { type: "git", url: "git+https://github.com/AsiaOstrich/EngramGraph.git"},
    ...(sourceRun ? { engramgraphAlgo: { sourceRun } } : {}),
  };
}

async function main() {
  const [platformKey, extensionFile, outDir, sourceRun] = process.argv.slice(2);
  if (!platformKey || !extensionFile || !outDir) {
    console.error("usage: node scripts/algo-package.mjs <platform-key> <libalgo.ryu_extension> <out-dir> [source-run-url]");
    process.exit(2);
  }
  const constants = readAlgoConstants();
  const pkg = packageJsonFor(platformKey, constants, sourceRun);
  mkdirSync(outDir, { recursive: true });
  copyFileSync(extensionFile, join(outDir, "libalgo.ryu_extension"));
  // The ryugraph the extension was built from — in CI that is a separate install, not this repo's node_modules.
  const ryugraphDir = process.env.ALGO_RYUGRAPH_DIR ?? join(ROOT, "node_modules/ryugraph");
  copyFileSync(join(ryugraphDir, "LICENSE"), join(outDir, "LICENSE"));
  writeFileSync(join(outDir, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  writeFileSync(
    join(outDir, "algo-extension.json"),
    `${JSON.stringify({ extensionVersion: constants.version, platform: platformKey, sourceRun: sourceRun ?? null }, null, 2)}\n`,
  );
  writeFileSync(
    join(outDir, "README.md"),
    `# ${pkg.name}\n\n${pkg.description}\n\nInstalled automatically as an optional dependency of \`engramgraph\` on ${platformKey}; you do not need to install it yourself.\n\nThe extension is built from ryugraph's source (MIT, © Kùzu Inc. — see LICENSE). Version ${constants.version} matches ryugraph's extension version, not engramgraph's.\n`,
  );
  console.log(`assembled ${pkg.name}@${pkg.version} in ${outDir}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await main();
}
