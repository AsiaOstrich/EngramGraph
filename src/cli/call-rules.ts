/**
 * What to say about a graph whose calls were linked under older rules than this egr's (`CALL_RULES`): it still answers,
 * but `callers` can name another function than a graph indexed now would, and nothing in the answer shows it.
 */
import { olderCallRules, type ParseManifest } from "../code-graph/parse-manifest.js";

/**
 * `arg` as one word of a command line that a shell reads back as the same argument: as it is when it holds nothing a shell treats
 * specially, else in quotes (single quotes, except on Windows where `cmd` and PowerShell take double quotes).
 */
export function shellQuote(arg: string): string {
  const win = process.platform === "win32";
  if ((win ? /^[\w@%+=:,./\\-]+$/ : /^[\w@%+=:,./-]+$/).test(arg)) return arg;
  if (win) return `"${arg.replace(/"/g, '\\"')}"`;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** What is wrong and the commands that put it right, or null when no root of the graph is concerned. */
export function olderCallRulesNotice(manifest: ParseManifest | null): { roots: string[]; detail: string; fix: string } | null {
  const roots = olderCallRules(manifest);
  if (roots.length === 0) return null;
  // The patterns the root was indexed with, or indexing again would bring in what was left out.
  const command = (root: string): string => ["egr index", shellQuote(root), ...(manifest?.runs[root]?.exclude ?? []).map((g) => `--exclude ${shellQuote(g)}`)].join(" ");
  return {
    roots,
    detail: `this graph was indexed by an older egr, which could link a call to a function of the same name that the call cannot mean (a method of another class, a function private to another file, a function in another language); ${roots.length} indexed director${roots.length === 1 ? "y has" : "ies have"} to be indexed again`,
    fix: roots.map(command).join("; "),
  };
}
