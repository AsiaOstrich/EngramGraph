// SPDX-License-Identifier: MIT
// Preloaded (`node --import`) into a built egr by test/windows-path-forms.test.ts, so that one machine can run the real
// entry points as they run below a Windows 8.3 short name (`C:\Users\RUNNER~1\...`):
//   EGR_TEST_SHORT_ALIAS  an absolute directory (a link to the real one) that plays the short name
// Below it, `fs.realpathSync` hands the path back as written, as it does with a short name on Windows, while
// `fs.realpathSync.native` (the system's answer) and every other process, git included, give the real one.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { resolve, sep } from "node:path";

const alias = process.env.EGR_TEST_SHORT_ALIAS;
if (alias) {
  const real = fs.realpathSync;
  const keepsAlias = function realpathSync(p, options) {
    const abs = resolve(String(p));
    if (abs !== alias && !abs.startsWith(alias + sep)) return real(p, options);
    real(p, options); // a path that does not exist still throws
    return abs;
  };
  keepsAlias.native = real.native;
  fs.realpathSync = keepsAlias;
  syncBuiltinESMExports();
}
