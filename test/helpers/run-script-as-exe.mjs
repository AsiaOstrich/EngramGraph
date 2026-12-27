// SPDX-License-Identifier: MIT
// Preloaded (`node --import`) into a script under test that starts a stand-in executable the test wrote as a Node
// script:
//   EGR_TEST_NODE_SCRIPT  that file's path; `spawnSync` of exactly it runs `node <file> <args>`
// Windows does not run a `#!` script as a program, so there the stand-in would never start. Everything else is started
// as before.
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

const script = process.env.EGR_TEST_NODE_SCRIPT;
if (script) {
  const real = childProcess.spawnSync;
  childProcess.spawnSync = (command, args, options) =>
    command === script ? real(process.execPath, [script, ...args], options) : real(command, args, options);
  syncBuiltinESMExports();
}
