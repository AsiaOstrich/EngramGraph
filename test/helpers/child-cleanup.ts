// SPDX-License-Identifier: MIT
/** Cleaning up after a child process in a way that also works on Windows. */
import type { ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";

/** Kill the child and wait until it is gone. `kill` only asks, and Windows keeps the files of a live process. */
export async function stopAndWait(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise<void>((done) => child.once("exit", () => done()));
  child.kill("SIGKILL");
  await gone;
}

/** Delete a work directory; tries again for some seconds, because a process the child started can outlive it. */
export function removeWorkDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
