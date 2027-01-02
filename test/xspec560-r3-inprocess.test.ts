// SPDX-License-Identifier: MIT
// implements XSPEC-560 (R3)
/** The rules of R3 in process (the entry tests of `xspec560-r3-noise-rank.test.ts` run a built CLI, which coverage does not see). */
import { describe, expect, it } from "vitest";

import { noiseOf } from "../src/code-graph/explore.js";
import { isMinifiedPath, isSingleCharName, noiseKind } from "../src/code-graph/noise.js";

describe("XSPEC-560 R3: which files and names the two new rules are about", () => {
  it("R3: a minified file is told by its own name, not by a folder", () => {
    for (const p of ["a.min.js", "js/bootstrap.bundle.min.js", "css\\site.MIN.css", "x/y.min.js.map"]) expect(isMinifiedPath(p), p).toBe(true);
    for (const p of ["min.js", "admin.js", "a.minimal.js", "v.min.d/a.js", "src/min/a.js", "a.min"]) expect(isMinifiedPath(p), p).toBe(false);
  });

  it("R3: one character is one code point", () => {
    for (const n of ["$", "a", "_", "算", "𝒜"]) expect(isSingleCharName(n), n).toBe(true);
    for (const n of ["$$", "ab", ""]) expect(isSingleCharName(n), n).toBe(false);
  });

  it("R3: the rules that were there are still named first, and a ranking with no question forgives nothing", () => {
    expect(noiseKind("get", "a.min.js")).toBe("generic-name");
    expect(noiseKind("t", "scripts/x.min.js")).toBe("build-tooling");
    expect(noiseKind("t", "a.min.js")).toBe("minified-file");
    expect(noiseKind("t", "a.js")).toBe("single-char-name");
    expect(noiseKind("t", null)).toBe("single-char-name");
    expect(noiseKind("page", "a.js")).toBeUndefined();
  });

  it("R3: `a` and `I` as words of a sentence do not name a function; written as code they do", () => {
    expect(noiseOf("a", "x.js", ["load"], "how is a page loaded")).toBe("single-char-name");
    expect(noiseOf("I", "x.js", ["load"], "what do I load")).toBe("single-char-name");
    expect(noiseOf("a", "x.js", ["load"], "who calls `a` on load")).toBeUndefined();
    expect(noiseOf("a", "x.js", ["load"], "who calls a() on load")).toBeUndefined();
    expect(noiseOf("$", "x.js", ["load"], 'who calls "$" on load')).toBeUndefined();
  });

  it("R3: a file is named by its whole name, not by the tail or the start of another one", () => {
    const why = (topic: string): string | undefined => noiseOf("shared", "js/vendor.min.js", ["vendor"], topic);
    for (const topic of ["vendor.min.js", "js/vendor.min.js.", "in vendor.min, what", "VENDOR.MIN.JS"]) expect(why(topic), topic).toBeUndefined();
    for (const topic of ["myvendor.min.js", "old.vendor.min.js", "vendor.min.jsx", "vendor.min.js.map", "vendor", "vendor min js"]) expect(why(topic), topic).toBe("minified-file");
    // A file with one dot is not named by its bare word.
    expect(noiseOf("t", "src/util.js", ["util"], "util loading")).toBe("single-char-name");
    expect(noiseOf("t", "src/util.js", ["util"], "util.js loading")).toBeUndefined();
  });
});
