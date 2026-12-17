// SPDX-License-Identifier: MIT
/**
 * Watch a directory tree, and say so when part of it stops being watched.
 *
 * `egr watch` (see `watch.ts`) is only worth running if "no event" means "no change". This module owns that promise:
 * either every directory the index walks is being watched, or `onBlind` is called (or {@link watchTree} throws, at the
 * start). There is no third state in which the tree is watched in part and nobody is told.
 *
 * ## Two ways to watch, by platform
 *
 * - **macOS and Windows:** one recursive `fs.watch`. The system watches the tree with a single handle, so there is
 *   nothing to run out of as the tree grows. When that handle fails, Node closes it and emits `error`.
 * - **Everywhere else (Linux):** one plain `fs.watch` per directory, set up here. Node does offer `recursive` on Linux,
 *   but it is emulated in JavaScript, and it has two properties that make it unusable for this:
 *   1. **It hides the failure at the start.** Its start-up catches every error except `ENOENT` and drops it. Measured
 *      with Node 22 in a container whose limit on watches was 20: `fs.watch(dir, { recursive: true })` did not throw, no
 *      `error` was emitted, and an edit was seen in 9 of 30 directories.
 *   2. **It takes one watch per file and directory, in every directory**, `node_modules` and `.git` included. A watch on a
 *      directory already reports its files, so here only directories are watched, and only those the index walks.
 *
 * The per-directory way is also what CodeGraph does on Linux (`src/sync/watcher.ts`, MIT, read at 6b9839fe); no code was
 * taken from it. Where it goes on with part of the tree after the limit is reached, this stops (DEC-151 D1).
 */

import { lstatSync, readdirSync, watch as fsWatch, type FSWatcher } from "node:fs";
import { basename, join } from "node:path";

export interface TreeWatchOptions {
  dir: string;
  /** Whether the index walks into this directory (path relative to `dir`, `/` between segments). Asked per directory. */
  enters: (relDir: string) => boolean;
  /** Something changed at this path, relative to `dir`. */
  onChange: (relPath: string) => void;
  /** Part of the tree, or all of it, is no longer watched. Called at most once; every watch has been closed. */
  onBlind: (err: Error) => void;
  /** One recursive watch (the system does it) or one per directory. Default: by platform. */
  recursive?: boolean;
}

export interface TreeWatch {
  close(): void;
}

/** Whether the system itself can watch a whole tree with one handle. */
export function hasNativeRecursiveWatch(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin" || platform === "win32";
}

/** Start watching. Throws when the tree cannot be watched in full. */
export function watchTree(opts: TreeWatchOptions): TreeWatch {
  return (opts.recursive ?? hasNativeRecursiveWatch()) ? watchRecursively(opts) : watchEachDirectory(opts);
}

function watchRecursively(opts: TreeWatchOptions): TreeWatch {
  let closed = false;
  const w = fsWatch(opts.dir, { recursive: true }, (_event, filename) => {
    // A platform that cannot name the file gives no way to tell a source edit from the graph's own write; ignoring it
    // is what keeps the watcher from indexing its own output forever. (macOS and Windows name it.)
    if (!closed && filename !== null && filename !== "") opts.onChange(String(filename));
  });
  const close = (): void => {
    closed = true;
    w.close();
  };
  // Node has already closed the native handle when this event arrives: nothing more will be reported, ever.
  w.on("error", (err) => {
    if (closed) return;
    close();
    opts.onBlind(err);
  });
  return { close };
}

/** The directory went away between being listed and being watched: not a failure, there is nothing left to watch. */
function isGone(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function watchEachDirectory(opts: TreeWatchOptions): TreeWatch {
  /** Relative directory (`""` is the root) to its watch. */
  const watches = new Map<string, FSWatcher>();
  let closed = false;

  const close = (): void => {
    closed = true;
    for (const w of watches.values()) w.close();
    watches.clear();
  };

  const blind = (err: unknown): void => {
    if (closed) return;
    close();
    opts.onBlind(err instanceof Error ? err : new Error(String(err)));
  };

  /** Stop watching `rel` and everything under it. */
  const drop = (rel: string): void => {
    for (const [key, w] of watches) {
      if (key !== rel && !key.startsWith(`${rel}/`)) continue;
      w.close();
      watches.delete(key);
    }
  };

  /**
   * Watch `rel` and every directory under it that the index walks. Throws when a watch is refused. The watch is set up
   * BEFORE the directory is listed, so a file created in between is reported by one or the other. With `announce` (a
   * directory that appeared while watching) every file found is reported, because it may be older than the watch.
   */
  const add = (rel: string, announce: boolean): void => {
    const abs = rel === "" ? opts.dir : join(opts.dir, rel);
    let entries;
    try {
      const w = fsWatch(abs, (event, filename) => {
        if (filename !== null && filename !== "") onDirEvent(rel, event, String(filename));
      });
      w.on("error", blind);
      watches.set(rel, w);
      entries = readdirSync(abs, { withFileTypes: true });
    } catch (err) {
      if (rel !== "" && isGone(err)) return drop(rel);
      throw err;
    }
    for (const e of entries) {
      const child = rel === "" ? e.name : `${rel}/${e.name}`;
      if (!e.isDirectory()) {
        if (announce) opts.onChange(child);
      } else if (opts.enters(child)) add(child, announce);
    }
  };

  const onDirEvent = (rel: string, event: string, name: string): void => {
    if (closed) return;
    const child = rel === "" ? name : `${rel}/${name}`;
    opts.onChange(child);
    // `rename` is the event for a name that appeared, went away or was replaced. Whatever was watched under that name may
    // be another directory now (a deleted and re-created one has the same path), so it is always set up again.
    if (event !== "rename") return;
    try {
      // A directory's own deletion is reported to its own watch under its own name. For the root nobody else reports it,
      // and the watch on a deleted directory never fires again, even when the directory comes back.
      if (rel === "" && name === basename(opts.dir)) {
        drop("");
        for (const key of [...watches.keys()]) drop(key);
        return add("", true); // throws when it is gone: there is nothing to watch
      }
      drop(child);
      if (lstatSync(join(opts.dir, child), { throwIfNoEntry: false })?.isDirectory() && opts.enters(child)) add(child, true);
    } catch (err) {
      blind(err);
    }
  };

  try {
    add("", false);
  } catch (err) {
    close();
    throw err;
  }
  return { close };
}
