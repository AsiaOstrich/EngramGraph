// SPDX-License-Identifier: MIT
/**
 * The tests hold excerpts of other projects' source. Their licenses ask that the copyright line and the license text go
 * with every copy, and this repository is a copy too. An excerpt added without its notice fails here.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const notices = readFileSync(join(here, "real-world-smoke.NOTICES.md"), "utf8");
const apache = readFileSync(join(here, "..", "THIRD_PARTY_NOTICES.md"), "utf8");

/** `// Source: github.com/<owner>/<repo>` is how an excerpt names where it came from. */
const cited = readdirSync(here)
  .filter((f) => f.endsWith(".test.ts"))
  .flatMap((f) => [...readFileSync(join(here, f), "utf8").matchAll(/^\/\/ Source: github\.com\/([\w.-]+\/[\w.-]+?),/gm)].map((m) => m[1]!));

describe("third-party excerpts in the tests carry their notices", () => {
  it("finds the excerpts", () => {
    expect(new Set(cited).size).toBeGreaterThanOrEqual(9);
  });

  it.each([...new Set(cited)])("%s", (repo) => {
    const row = notices.split(/\r?\n/).find((l) => l.startsWith(`| https://github.com/${repo} |`));
    expect(row, `no row for ${repo}`).toBeDefined();
    if (row!.includes("Apache-2.0")) {
      expect(notices).toMatch(new RegExp(`^## Apache License 2\\.0:.*\\b${repo.split("/")[1]}\\b`, "m"));
      expect(apache).toContain("END OF TERMS AND CONDITIONS");
      return;
    }
    const section = notices.split(/^## /m).find((s) => s.startsWith(`${repo}\n`) || s.startsWith(`${repo}\r\n`));
    expect(section, `no license text for ${repo}`).toBeDefined();
    expect(section).toMatch(/Copyright (\(c\) )?\d{4}/);
    expect(section).toMatch(/Permission is hereby granted|Redistribution and use in source and binary forms/);
  });
});
