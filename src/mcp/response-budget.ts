// implements DEC-146
/**
 * A hard size limit on the answer of an MCP tool that returns a list (DEC-146 D1, D2).
 *
 * An assistant that asks `call_chain` about a function everything calls used to receive an answer as long as the graph
 * made it (measured: 13 of the 14 most-called functions of a 5-repo graph gave more than 25,000 tokens at depth 3). The
 * client then cut it or saved it to a file, and EGR neither knew nor said: a cut answer read exactly like a complete one.
 * Here the SERVER decides what stays, in a fixed order, and the answer says what it did:
 *
 *  1. entries are taken in the order of the tool (for `call_chain` the nearer ones first, see below); an entry with the
 *     same key as one before it in the same list (for `call_chain`: the same id at the same line) is counted once;
 *  2. entries stay whole for as long as that leaves room for ALL the rest as locators: a locator is a short string
 *     (`file:line`, or `file`, or the id when there is no file), so a locator for every entry is cheap, and whatever the
 *     locators do not need goes back to whole entries (the largest number of whole entries such that the rest are all
 *     locators and the answer still fits);
 *  3. when the locators of everything do not fit either, whole entries take at most {@link FULL_SHARE_WHEN_LOCATORS_DO_NOT_ALL_FIT}
 *     of the limit, the entries after them become locators for as long as the next one fits, and the rest are not shown
 *     and only counted;
 *  4. when everything fits whole, nothing is reduced and nothing is kept back.
 *
 * `budget: { truncated, kept, locatorsOnly, dropped }` is on EVERY answer of these tools, with `truncated: false` when
 * nothing was cut (not an entry, and not a field of the frame: the lean frame says `true` even when every entry is in it),
 * so "complete" is a statement and not the absence of a field (XSPEC-457 R4 has the same rule for an
 * empty answer: one answer must not look like another).
 *
 * `truncated: true` with `dropped: 0` and `locatorsOnly: 0` is the answer whose entries are all there and whose frame is not:
 * a title or the detail of `indexHealth` was left out. A reader who sees `dropped: 0` must not take that for "nothing is
 * missing", so `budget.frameCut: true` is added exactly then (a frame that is smaller but holds every field of the whole
 * one is not a cut, and nothing is added). `frameCut` is not in `budget` otherwise.
 *
 * ## What the limit measures
 *
 * `maxTokens` is `characters / 4`, an approximation (no tokenizer is a dependency), of THE WHOLE TEXT the caller receives:
 * the same {@link renderJson} that prints the answer measures it, so the frame, the indentation and the `budget` field
 * itself are inside the limit. Nothing about the size is read from a number the server keeps about itself.
 *
 * ## The fields around the lists
 *
 * When everything fits whole, the answer has the whole frame of the tool (every field it has). When something has to be
 * cut, the frame may use at most {@link FRAME_SHARE_WHEN_CUT} of the limit: the frames of the tool are tried richest first
 * and the first one that small is used, down to the lean one (what identifies the question and the index-health flags).
 * Without that share the frame ate the answer: `call_chain` lists every definition of the name it was asked about, and for
 * names that tens of functions share (measured on one multi-repo graph) that list took 64% to 91% of the limit, so one
 * answer held none of 286 callers whole and one as a locator. A frame that is not the whole one is a cut, so `truncated` is then `true` whatever the lists hold.
 *
 * Below {@link MIN_MAX_TOKENS} the limit is raised to it, not refused (the same as `explore`'s `maxChars`; an answer that
 * says `budget` needs about 30 tokens by itself). When not even the lean frame fits, the answer is `{ budget }` alone, with
 * `kept: 0` and the count in `dropped`: that is an answer, not an error.
 */

/** Characters per token: the approximation the tool descriptions state. */
export const CHARS_PER_TOKEN = 4;
/** Below this the limit is raised to it. 100 tokens = 400 characters, the same floor as `explore`'s `maxChars`. */
export const MIN_MAX_TOKENS = 100;
/** Above this the limit is lowered to it (a limit this large is no limit; it keeps the arithmetic small). */
export const MAX_MAX_TOKENS = 1_000_000;

/** The one function that turns an answer into the text the caller reads; the limit is measured with it. */
export const renderJson = (data: unknown): string => JSON.stringify(data, null, 2);

/**
 * Where an entry that is not shown whole can be found, as one short string: `"<file>:<line>"` when the graph holds both,
 * `"<file>"` when it holds a file only (a module), the id when it holds neither (a decision, a spec, a related node).
 */
export type Locator = string;

/** The locator of something that has a file and maybe a line, else of something that has only an id. */
export function locatorOf(where: { id: string; file?: string | null; line?: number | null }): Locator {
  if (where.file == null || where.file === "") return where.id;
  return where.line == null ? where.file : `${where.file}:${where.line}`;
}

/**
 * When the locators of ALL the entries do not fit either, the whole entries may use at most this share of the limit, and
 * what is left goes to locators. Reason: a limit that cannot even name every place is a limit on a very long list; spending
 * all of it on whole entries would name nothing past the first few, while a locator costs a tenth of a whole entry or less,
 * so a quarter of the limit names several times as many entries as the whole entries it replaces. (When all the locators do
 * fit, this share is not used: whole entries take everything the locators leave.)
 */
export const FULL_SHARE_WHEN_LOCATORS_DO_NOT_ALL_FIT = 0.75;

/** What the fields around the lists may use of the limit when the answer has to be cut (see "The fields around the lists"). */
export const FRAME_SHARE_WHEN_CUT = 0.25;

export interface Budget {
  /** True when anything was reduced to a locator or not shown. */
  truncated: boolean;
  /** Entries shown whole. */
  kept: number;
  /** Entries shown as a locator only. */
  locatorsOnly: number;
  /** Entries not shown at all; they are only counted here. */
  dropped: number;
  /**
   * Present, and `true`, only when fields of the frame around the lists were left out (a smaller frame was used, or none at all):
   * `dropped: 0` then says nothing about those fields. Absent when the frame is the whole one.
   */
  frameCut?: true;
}

export interface BudgetEntry {
  /** What makes two entries "the same": entries of one list with the same key are counted once (the first stays). */
  key: string;
  full: unknown;
  locator: Locator;
  /**
   * Which entries come first across ALL the lists: the smaller goes first, ties by the order of the lists and then by the order
   * inside the list (`call_chain`: the distance in calls, so the callers that call it directly come before the ones two calls
   * away, in either list). Within one list the entries must already be in non-decreasing `rank`. Default 0.
   */
  rank?: number;
}

export interface BudgetList {
  /** The field of the answer that holds this list, in the answer without a limit. Its locators go in `<field>Locators`. */
  field: string;
  entries: BudgetEntry[];
}

/** What one list of the answer holds: the entries shown whole and the entries shown as a locator. */
export interface ListParts {
  full: unknown[];
  locators: Locator[];
}

/** `{ <field>: [...whole], <field>Locators: [...] }`; the locators field is only there when it has an entry. */
export function listFields(field: string, parts: ListParts): Record<string, unknown> {
  return { [field]: parts.full, ...(parts.locators.length > 0 ? { [`${field}Locators`]: parts.locators } : {}) };
}

/** A string of at most `max` characters (an identifier typed by a caller can be as long as it likes; the lean frame cannot). */
export const clip = (s: string, max: number): string => (s.length <= max ? s : `${s.slice(0, Math.max(0, max - 3))}...`);

export interface BudgetPlan {
  /** The lists of the answer; entries are consumed by `rank`, then in the order of the lists, then in the order of the list. */
  lists: BudgetList[];
  /**
   * The answer made of `parts` (one per list, by `field`) and `budget`, in frame `level`: 0 is the whole frame of the tool,
   * and each next one is smaller, down to `levels - 1`, the lean one. The key order of level 0 with no limit is the key
   * order the tool always had.
   */
  assemble(level: number, parts: Record<string, ListParts>, budget: Budget): Record<string, unknown>;
  /** How many frames `assemble` knows. */
  levels: number;
  /**
   * The last frame is a fallback and not the lean one: it is tried only when the lean frame (the one before it) does not fit
   * the limit itself, and it is never chosen for being the first below a quarter of the limit. Without it, the answer would be
   * `{ budget }` alone at that point.
   */
  fallback?: boolean;
  /** The limit the caller asked for; undefined means no limit (nothing is cut, `budget.truncated` is false). */
  maxTokens: number | undefined;
  /**
   * Whether frame `level` has left out a field of the whole frame (level 0). Default: every level above 0 has. A frame that is
   * smaller in size but holds the same fields is not a cut of the frame, and the answer must not say it is.
   */
  frameCutAt?: (level: number) => boolean;
}

/**
 * What the seven tools that answer with a list say about `maxTokens` and `budget` in their descriptions (DEC-146). Short on
 * purpose: a client that loads every tool definition pays for these characters in every conversation; the detail is in
 * docs/MCP.md. It says that the limit is approximate (a caller that passes 20 and expects 20 would be wrong by a lot, one that
 * counts with its own tokenizer by a few percent), that it is a floor-bounded hard limit, and how to read `budget`.
 */
export const MAX_TOKENS_NOTE =
  `\`maxTokens\` (optional): a hard limit on the whole answer, about characters / 4 (an estimate), at least ${MIN_MAX_TOKENS}. Give it for a popular function. ` +
  "What does not fit is cut to a short string in `...Locators` or only counted; `budget.truncated: false` means the list is complete; `budget.frameCut: true`: fields around the list were left out.";

/** The limit a caller asked for, as the number of characters the whole text may have. */
export function limitChars(maxTokens: number): number {
  const asked = Number.isFinite(maxTokens) ? Math.trunc(maxTokens) : MAX_MAX_TOKENS;
  return Math.min(Math.max(asked, MIN_MAX_TOKENS), MAX_MAX_TOKENS) * CHARS_PER_TOKEN;
}

/** Entries of one list at the same place count once: the first stays, the later ones are not counted at all. */
function dedupe(entries: BudgetEntry[]): BudgetEntry[] {
  const seen = new Set<string>();
  return entries.filter((e) => {
    if (seen.has(e.key)) return false;
    seen.add(e.key);
    return true;
  });
}

/**
 * The answer, cut to the limit when there is one. See the module comment for the order in which entries are kept,
 * reduced and dropped.
 */
export function applyBudget(plan: BudgetPlan): Record<string, unknown> {
  if (plan.maxTokens === undefined) {
    const parts: Record<string, ListParts> = {};
    let total = 0;
    for (const l of plan.lists) {
      parts[l.field] = { full: l.entries.map((e) => e.full), locators: [] };
      total += l.entries.length;
    }
    return plan.assemble(0, parts, { truncated: false, kept: total, locatorsOnly: 0, dropped: 0 });
  }

  const limit = limitChars(plan.maxTokens);
  const frameCutAt = plan.frameCutAt ?? ((level: number) => level > 0);
  const lists = plan.lists.map((l) => ({ field: l.field, entries: dedupe(l.entries) }));
  const total = lists.reduce((n, l) => n + l.entries.length, 0);

  // The order the entries are consumed in, across the lists: by rank, then list, then place in the list.
  const consumed = lists
    .flatMap((l, li) => l.entries.map((e, ei) => ({ li, ei, rank: e.rank ?? 0 })))
    .sort((a, b) => a.rank - b.rank || a.li - b.li || a.ei - b.ei);
  const position = lists.map((l) => new Array<number>(l.entries.length).fill(0));
  consumed.forEach((c, at) => {
    position[c.li]![c.ei] = at;
  });

  // `k` entries whole, then `m` entries as locators, then the rest only counted.
  const build = (level: number, k: number, m: number): Record<string, unknown> => {
    const parts: Record<string, ListParts> = {};
    lists.forEach((l, li) => {
      const part: ListParts = { full: [], locators: [] };
      l.entries.forEach((e, ei) => {
        const at = position[li]![ei]!;
        if (at < k) part.full.push(e.full);
        else if (at < k + m) part.locators.push(e.locator);
      });
      parts[l.field] = part;
    });
    // a frame that lost a field is itself a cut: fields of the whole frame are not in the answer, so it never says `false`
    const frameCut = frameCutAt(level);
    return plan.assemble(level, parts, { truncated: k < total || frameCut, kept: k, locatorsOnly: m, dropped: total - k - m, ...(frameCut ? { frameCut: true as const } : {}) });
  };
  const sizeOf = (level: number, k: number, m: number): number => renderJson(build(level, k, m)).length;

  // Everything whole, in the whole frame: nothing is reduced, nothing is kept back.
  if (sizeOf(0, total, 0) <= limit) return build(0, total, 0);

  // Something has to be cut: the richest frame that leaves the lists their share, else the lean one.
  const lean = plan.levels - 1 - (plan.fallback ? 1 : 0);
  let level = 0;
  while (level < lean && sizeOf(level, 0, 0) > limit * FRAME_SHARE_WHEN_CUT) level++;
  // the lean frame itself does not fit: the fallback frame (what must survive any limit), if the tool has one
  if (plan.fallback && sizeOf(level, 0, 0) > limit) level = plan.levels - 1;
  // not even the lean frame fits: the answer is `{ budget }` alone, and it says the frame was cut too
  if (sizeOf(level, 0, 0) > limit) return { budget: { truncated: true, kept: 0, locatorsOnly: 0, dropped: total, frameCut: true } };

  // The sizes below only grow with the count, so a bisection finds the last count that fits (0 is checked by the caller).
  const largest = (hi: number, fits: (n: number) => boolean): number => {
    let lo = 0;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (fits(mid)) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };

  // 1. everything whole, in the smaller frame.
  if (sizeOf(level, total, 0) <= limit) return build(level, total, 0);

  // 2. the locators of everything fit: the most whole entries such that all the rest are locators and the answer fits.
  if (sizeOf(level, 0, total) <= limit) {
    let k = largest(total, (n) => sizeOf(level, n, total - n) <= limit);
    while (k > 0 && sizeOf(level, k, total - k) > limit) k--; // a locator longer than its entry would break the order of sizes
    return build(level, k, total - k);
  }

  // 3. the locators of everything do not fit: whole entries take at most FULL_SHARE of the limit, locators the rest.
  const k = largest(total, (n) => sizeOf(level, n, 0) <= limit * FULL_SHARE_WHEN_LOCATORS_DO_NOT_ALL_FIT);
  const m = largest(total - k, (n) => sizeOf(level, k, n) <= limit);
  return build(level, k, m);
}

/**
 * `base` with each list field replaced by what `parts` holds for it, every other key and the order of the keys as they
 * were: a locators field comes right after the list it belongs to.
 */
function rebuild(base: Record<string, unknown>, parts: Record<string, ListParts>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(base)) {
    const part = parts[key];
    if (part) Object.assign(out, listFields(key, part));
    else out[key] = value;
  }
  return out;
}

/**
 * The answer of a tool, with `budget` and, when `maxTokens` is given, cut to it. `base` is the answer the tool gave before
 * this limit existed (its lists in place, in the key order it always had), `lean` the frame that is used when `base` cannot
 * leave room for the lists (same list fields, nothing but what identifies the question and the index-health flags), `shorter`
 * the frames between the two, richest first.
 */
export interface BudgetAnswerOptions {
  base: Record<string, unknown>;
  shorter?: Array<Record<string, unknown>>;
  lean: Record<string, unknown>;
  /**
   * The frame for a limit so small that not even `lean` fits: only what must not be lost (the health warning, which languages
   * are missing). Tried after `lean` does not fit, never in place of it, so a limit that fits `lean` gives what it always gave.
   */
  smallest?: Record<string, unknown>;
  lists: BudgetList[];
  maxTokens: number | undefined;
}

/** `value` as text with the keys of every object in sorted order: two frames that hold the same fields give the same text. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function budgetAnswer(opts: BudgetAnswerOptions): Record<string, unknown> {
  const frames = [opts.base, ...(opts.shorter ?? []), opts.lean, ...(opts.smallest ? [opts.smallest] : [])];
  // A frame is a cut when what it holds besides the lists differs from the whole frame: a field is missing, or has a shorter form.
  const noLists = Object.fromEntries(opts.lists.map((l) => [l.field, { full: [], locators: [] } as ListParts]));
  const wholeFrame = canonical(rebuild(frames[0]!, noLists));
  const cut = frames.map((f) => canonical(rebuild(f, noLists)) !== wholeFrame);
  return applyBudget({
    lists: opts.lists,
    maxTokens: opts.maxTokens,
    levels: frames.length,
    fallback: opts.smallest !== undefined,
    frameCutAt: (level) => cut[level] ?? true,
    assemble: (level, parts, budget) => ({ ...rebuild(frames[level]!, parts), budget }),
  });
}
