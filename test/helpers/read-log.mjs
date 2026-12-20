// SPDX-License-Identifier: MIT
// implements XSPEC-551 (R3)
/**
 * Preload (`node --import`) that writes the path of every file the program under test reads with `readFileSync`, one per
 * line, into the file named by `EGR_READ_LOG`. "A change that reaches no type reads no other file" is a statement about
 * which files are read, so the test counts the reads themselves and not a number the program prints about itself.
 *
 * Same technique as `git-call-log.mjs`: wrap in place, then re-sync the builtin's ES-module exports.
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const logFile = process.env.EGR_READ_LOG;

if (logFile) {
  const original = fs.readFileSync;
  fs.readFileSync = function (path, ...rest) {
    if (typeof path === "string") fs.appendFileSync(logFile, path + "\n");
    return original.call(this, path, ...rest);
  };
  syncBuiltinESMExports();
}
