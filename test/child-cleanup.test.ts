// SPDX-License-Identifier: MIT
/** The helper that lets tests delete a directory a child process was using (Windows refuses while it is alive). */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { removeWorkDir, stopAndWait } from "./helpers/child-cleanup.js";

it("the child is gone when stopAndWait returns, so its working directory can be deleted at once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "egr-child-cleanup-"));
  const child = spawn(process.execPath, ["-e", "console.log('up'); setInterval(() => {}, 1000)"], { cwd: dir, stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((up) => child.stdout!.once("data", up));
  await stopAndWait(child);
  expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  removeWorkDir(dir);
  expect(existsSync(dir)).toBe(false);
  await stopAndWait(child); // a child that has already ended does not make it wait for ever
}, 20_000);
