// SPDX-License-Identifier: MIT
/**
 * What egr says about a database that could not be opened, beyond the engine's own text.
 *
 * On Windows the engine can fail to open a database whose path has characters outside ASCII (seen with a folder named
 * in Chinese: the same files in a folder with an ASCII name open). Why is not established, so nothing here says why:
 * the message keeps what the engine said, names the path, and gives the way around it.
 *
 * A leaf module (no import from this directory) so that `connection.ts` and `lease.ts` can both use it.
 */

import { resolve } from "node:path";

/** The engine's refusal when another process holds the file (any platform). */
export function isLockContention(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /could not set lock|lock on file|being used by another process/i.test(message);
}

/**
 * Failures to open that the engine explains as something else than the path, in its own words (`ryu-source`:
 * database_header.cpp, wal_record.cpp, wal_replayer.cpp, shadow_file.cpp, database.cpp, buffer_manager.cpp), and the
 * Windows error numbers for access denied and for a file in use, which are part of its "Cannot open file" text.
 * "Cannot create an empty database under READ ONLY mode" is not one: egr checks that the file exists before it opens
 * to read, so the engine saying that means it did not find a file that is there.
 */
const OTHER_CAUSES: readonly RegExp[] = [
  /not a valid Ryu database file/,
  /database file with a different version/,
  /Corrupted wal file|WAL file is corrupted|database is corrupted|has been corrupted/,
  /Checksum verification failed/,
  /shadow (file|pages)/,
  /Database path cannot be a directory/,
  /Buffer manager exception/,
  / - Error (5|32|33):/,
];

/** The one line that moves the graph to a path egr can open, in PowerShell. */
export const ASCII_PATH_EXAMPLE = '$env:ENGRAM_DB = "C:\\egr\\my-project\\graph.db"';

/** Whether this is Windows and the resolved database path has a character outside ASCII. */
export function isNonAsciiPathOnWindows(dbPath: string, platform: string = process.platform): boolean {
  return platform === "win32" && /[^\x00-\x7f]/.test(resolve(dbPath));
}

/** What the reader is told to do about such a path. */
export const NON_ASCII_PATH_FIX =
  `set ENGRAM_DB to a path that has only English (ASCII) characters and run the command again, for example in PowerShell: ${ASCII_PATH_EXAMPLE} ` +
  `(one path per project; for an MCP server, set it in the server's environment in your assistant's configuration)`;

/** What the reader is told is the matter with such a path: what is seen, not a cause. */
export function nonAsciiPathDetail(dbPath: string): string {
  return `The graph database path has non-English (non-ASCII) characters: ${resolve(dbPath)}. This version of egr may not be able to open such a path on Windows.`;
}

/**
 * The error to throw for a failure to open the database at `dbPath`: the engine's own error, unless this is Windows,
 * the path has non-ASCII characters and the engine does not name another cause. Then the engine's text comes first,
 * followed by the path and the way around it, and the engine's error is the `cause`.
 */
export function describeOpenError(err: unknown, dbPath: string, platform: string = process.platform): unknown {
  if (!isNonAsciiPathOnWindows(dbPath, platform) || isLockContention(err)) return err;
  const message = err instanceof Error ? err.message : String(err);
  if (OTHER_CAUSES.some((re) => re.test(message))) return err;
  return new Error(`${message}\n${nonAsciiPathDetail(dbPath)}\nTo get past it, ${NON_ASCII_PATH_FIX}.`, { cause: err });
}
