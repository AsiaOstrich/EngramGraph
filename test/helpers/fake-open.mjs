// SPDX-License-Identifier: MIT
// Preloaded (`node --import`) into a built egr by test/open-error-non-ascii-path.test.ts, so that one machine can run
// the real entry points as another system would fail them:
//   EGR_TEST_OPEN_ERROR  the engine refuses to open any database, with this text
//   EGR_TEST_REFUSE_NON_ASCII  the engine refuses a path with a character outside ASCII, as it does on Windows
//   EGR_TEST_PLATFORM    process.platform reads as this value
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

const message = process.env.EGR_TEST_OPEN_ERROR;
if (message) {
  require("ryugraph").Database.prototype.init = async function init() {
    throw new Error(message);
  };
}

if (process.env.EGR_TEST_REFUSE_NON_ASCII) {
  const ryu = require("ryugraph");
  ryu.Database = new Proxy(ryu.Database, {
    construct(target, args) {
      const db = Reflect.construct(target, args);
      if (/[^\x00-\x7f]/.test(args[0])) {
        db.init = async () => {
          throw new Error("No mapping for the Unicode character exists in the target multi-byte code page.");
        };
      }
      return db;
    },
  });
}

const platform = process.env.EGR_TEST_PLATFORM;
if (platform) {
  // Every native module is chosen by the platform it is loaded on: load them all while it still reads true.
  const { dependencies, optionalDependencies } = require("../../package.json");
  for (const name of Object.keys({ ...dependencies, ...optionalDependencies })) {
    if (!name.includes("tree-sitter") && name !== "ryugraph") continue;
    try {
      require(name);
    } catch {
      // Not installed here, or not loadable: egr will find that out in its own way.
    }
  }
  Object.defineProperty(process, "platform", { value: platform });
}
