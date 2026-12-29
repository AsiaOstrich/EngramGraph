// SPDX-License-Identifier: MIT
/**
 * What egr says about a database that could not be opened, beyond the engine's own text.
 *
 * On Windows the engine can fail to open a database when the path it is given has characters outside ASCII (measured
 * with a folder named in Chinese, code page 950: the absolute path is refused with "No mapping for the Unicode character
 * exists in the target multi-byte code page", the path relative to that folder opens). So egr gives it a relative path
 * where that one is ASCII ({@link enginePath}). That is not enough on every machine: the engine makes the path absolute
 * again and converts it to the system's code page, so a folder whose name that code page cannot write (Chinese on an
 * English Windows) is refused all the same. Whenever the full path has such characters, the message keeps what the
 * engine said, names the path, and gives the way around it.
 *
 * A leaf module (no import from this directory) so that `connection.ts` and `lease.ts` can both use it.
 */

import { isAbsolute, relative, resolve } from "node:path";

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

const NON_ASCII = /[^\x00-\x7f]/;

/**
 * The path to give the engine for the database at `dbPath`: on Windows, when the path has a character outside ASCII and
 * the same file has an ASCII path relative to the working directory, that relative path; otherwise `dbPath` as it is.
 * The engine makes the path absolute when it opens the database, which is at the first statement, so the working
 * directory must not change before that; egr never changes it.
 */
export function enginePath(dbPath: string, platform: string = process.platform): string {
  if (platform !== "win32" || !NON_ASCII.test(dbPath)) return dbPath;
  const fromHere = relative(process.cwd(), resolve(dbPath));
  return fromHere === "" || isAbsolute(fromHere) || NON_ASCII.test(fromHere) ? dbPath : fromHere;
}

/** Whether this is Windows and the path the engine is given for this database has a character outside ASCII. */
export function isNonAsciiPathOnWindows(dbPath: string, platform: string = process.platform): boolean {
  return platform === "win32" && NON_ASCII.test(enginePath(dbPath, platform));
}

/** The way around that works on every machine. */
const ENGRAM_DB_FIX =
  `set ENGRAM_DB to a path that has only English (ASCII) characters, for example in PowerShell: ${ASCII_PATH_EXAMPLE} ` +
  `(one path per project; for an MCP server, set it in the server's environment in your assistant's configuration)`;

/** What the reader is told to do about such a path. */
export const NON_ASCII_PATH_FIX = `run egr from the project folder that holds the graph (for an MCP server, start it there), or ${ENGRAM_DB_FIX}`;

/** What the reader is told is the matter with such a path: what is seen, not a cause. */
export function nonAsciiPathDetail(dbPath: string): string {
  return `The graph database path has non-English (non-ASCII) characters, also when written relative to the current folder: ${resolve(dbPath)}. This version of egr may not be able to open such a path on Windows.`;
}

/**
 * The error to throw for a failure to open the database at `dbPath`: the engine's own error, unless this is Windows,
 * the full path has non-ASCII characters and the engine does not name another cause. Then the engine's text comes first,
 * followed by the path and the way around it, and the engine's error is the `cause`. Where the engine was already given
 * an ASCII relative path, running egr from the folder is what was just tried, so only `ENGRAM_DB` is offered.
 */
export function describeOpenError(err: unknown, dbPath: string, platform: string = process.platform): unknown {
  const full = resolve(dbPath);
  if (platform !== "win32" || !NON_ASCII.test(full) || isLockContention(err)) return err;
  const message = err instanceof Error ? err.message : String(err);
  if (OTHER_CAUSES.some((re) => re.test(message))) return err;
  const [detail, fix] = isNonAsciiPathOnWindows(dbPath, platform)
    ? [nonAsciiPathDetail(dbPath), NON_ASCII_PATH_FIX]
    : [`The full path of the graph database has non-English (non-ASCII) characters that this Windows system may not be able to pass to the database engine: ${full}.`, ENGRAM_DB_FIX];
  return new Error(`${message}\n${detail}\nTo get past it, ${fix}.`, { cause: err });
}
