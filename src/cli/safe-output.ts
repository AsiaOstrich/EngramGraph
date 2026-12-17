// SPDX-License-Identifier: MIT
/**
 * What the CLI prints is never allowed to drive the terminal it is printed on (CWE-150).
 *
 * `egr` prints names and text that come from the project it indexed: file paths, function names, the source of a function,
 * the title of a document. A repository somebody else wrote can name a file `evil<ESC>[2J<ESC>]0;PWNED<BEL>.ts`, and printed
 * as it is, that name clears the screen, sets the window title, and on some terminals writes to the clipboard. Measured on
 * 0.17.0: `egr callers` printed one clear-screen sequence and `egr explore` nine, for one such file.
 *
 * The fix is at the one place everything passes: the two streams. Like `ignoreClosedOutput` (closed-output.ts), it is installed
 * once for the process, so a command added tomorrow is covered without remembering to call anything, and stdout, stderr and
 * the lines of `egr watch` all go through it.
 *
 * A control character is replaced by the way a person writes it (`\x1b`), not dropped: whoever reads the output has to be able
 * to see that the name is not what it looks like. Newline and tab stay, they are layout. `--json` output is unchanged by
 * this: JSON escapes control characters itself (`\u001b`), so none is left for this to replace, and a parsed name is the
 * original string. It is not installed for `egr mcp` and `egr serve`, which speak a protocol, not text for a person.
 *
 * Nothing in `src/` prints colour codes, so there is no escape sequence of our own to let through.
 */

/** C0 except newline and tab, DEL, and C1 (U+0080-U+009F). */
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** `text` with every control character a terminal would act on written out as `\xNN`. */
export function escapeControlChars(text: string): string {
  return text.replace(CONTROL, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

/** Marks a stream whose `write` has been wrapped, so installing twice does not escape twice. */
const WRAPPED = Symbol.for("engramgraph.safe-output");

type Write = (chunk: unknown, ...rest: unknown[]) => boolean;

/**
 * Make `write` of each stream escape control characters in what it is given. A string is escaped as it is; a buffer is read
 * as UTF-8 and written on only when it had something to escape (the CLI writes text, never binary).
 */
export function escapeTerminalOutput(streams: readonly NodeJS.WriteStream[] = [process.stdout, process.stderr]): void {
  for (const stream of streams) {
    const marked = stream as NodeJS.WriteStream & { [WRAPPED]?: true };
    if (marked[WRAPPED]) continue;
    marked[WRAPPED] = true;
    const original = stream.write.bind(stream) as Write;
    stream.write = ((chunk: unknown, ...rest: unknown[]): boolean => {
      if (typeof chunk === "string") return original(escapeControlChars(chunk), ...rest);
      if (chunk instanceof Uint8Array) {
        const text = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("utf8");
        const escaped = escapeControlChars(text);
        return original(escaped === text ? chunk : escaped, ...rest);
      }
      return original(chunk, ...rest);
    }) as typeof stream.write;
  }
}
