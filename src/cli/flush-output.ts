// SPDX-License-Identifier: MIT
/**
 * End the process only after what was written to stdout and stderr has been handed to the reader.
 *
 * `process.exit()` ends the process at once. A write to a pipe (a script, `| jq`, a CI step, an agent's shell tool) is
 * asynchronous on macOS and Windows: the first ~64 KiB go out, the rest stays queued in the process — and is dropped when the
 * process exits, with exit status 0. A write to a file or a terminal is synchronous on POSIX, so the same command looked complete
 * there; the defect showed only when someone piped a large answer (`egr callers x --json | cat` printed 65,536 of 72,379 bytes).
 *
 * `egr` ends with `process.exit` on purpose (it does not await `conn.close()`: ryugraph + tree-sitter teardown), so the fix is not to
 * stop calling it but to wait for the streams first. A write callback fires after every earlier write on that stream has been
 * flushed (streams keep their writes in order), so an empty write is a marker for "everything before this is out". This waits for
 * the reader to take the data — no timer: a slow reader makes the command wait, a reader that is gone (EPIPE, see
 * closed-output.ts) makes the callback fire with an error at once, and either way the command ends.
 */

function drained(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise<void>((resolve) => {
    if (stream.destroyed || !stream.writable) return resolve();
    try {
      stream.write("", () => resolve()); // the error, if any (EPIPE), means the reader is gone: nothing left to wait for
    } catch {
      resolve();
    }
  });
}

/** Resolve once everything already written to stdout and stderr has been flushed (or the reader is gone). */
export async function flushStdio(streams: readonly NodeJS.WriteStream[] = [process.stdout, process.stderr]): Promise<void> {
  await Promise.all(streams.map(drained));
}

/** `process.exit(code)`, after {@link flushStdio}. Use this for every exit that follows output the reader needs. */
export async function exitAfterFlush(code: number): Promise<never> {
  await flushStdio();
  return process.exit(code);
}
