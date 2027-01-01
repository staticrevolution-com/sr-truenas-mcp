import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildRegistry } from "../tools/index.js";
import { SENSITIVE_KEYS, SUFFIX_PATTERNS, NEVER_REDACT } from "../filters.js";
import { ACTION_TIERS, SafetyTier } from "../safety.js";
import { isReadAction } from "../access.js";
import { execFileSync } from "node:child_process";

/**
 * Doc-sync drift gate (B7) — fails CI if CLAUDE.md numerical claims don't
 * match the source. Catches the "edited filters.ts but forgot to bump
 * '57 exact keys' in CLAUDE.md" class of bug at PR time, not after release.
 *
 * Same counting logic as `scripts/audit-counts.mjs`. If you change one,
 * update the other (kept duplicated rather than abstracted because the
 * logic is small and the script needs to be runnable as a standalone CLI
 * via `npm run audit:counts`).
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../..");
const SRC = resolve(REPO, "src");

function read(p: string): string {
  return readFileSync(p, "utf8");
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const s = statSync(p);
    if (s.isDirectory()) walk(p, out);
    else if (p.endsWith(".ts") && !p.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

function countSetEntries(text: string, varName: string): number {
  // Line comments are stripped BEFORE the body is extracted, not after. The
  // extraction is non-greedy up to the terminator, so a stray `]` anywhere in
  // the body -- a character class in a pattern, or merely the word in a comment
  // -- truncates it and the count silently DROPS. Measured: adding ONE pattern
  // whose comment mentioned a character class took this from 9 to 7, i.e. it
  // reported two patterns having been REMOVED by an edit that added one. A
  // doc count updated to match that would have left the gate green and the
  // docs wrong, which is the one outcome this gate exists to prevent.
  const stripped = text.replace(/\/\/[^\n]*/g, "");
  const re = new RegExp(`export const ${varName}[^=]*=\\s*new Set<string>\\(\\[([\\s\\S]*?)\\]\\)`);
  const m = stripped.match(re);
  if (!m) throw new Error(`Could not find ${varName} Set declaration`);
  const matches = m[1].match(/"[^"]+"/g);
  return matches ? matches.length : 0;
}

function countSuffixPatterns(text: string): number {
  // Line comments are stripped BEFORE the body is extracted, not after. The
  // extraction is non-greedy up to the terminator, so a stray `]` anywhere in
  // the body -- a character class in a pattern, or merely the word in a comment
  // -- truncates it and the count silently DROPS. Measured: adding ONE pattern
  // whose comment mentioned a character class took this from 9 to 7, i.e. it
  // reported two patterns having been REMOVED by an edit that added one. A
  // doc count updated to match that would have left the gate green and the
  // docs wrong, which is the one outcome this gate exists to prevent.
  const stripped = text.replace(/\/\/[^\n]*/g, "");
  const m = stripped.match(/export const SUFFIX_PATTERNS:[^=]*=\s*\[([\s\S]*?)\];/);
  if (!m) throw new Error("Could not find SUFFIX_PATTERNS declaration");
  const matches = m[1].match(/\/[^/\n]+\/[a-z]*/g);
  return matches ? matches.length : 0;
}

function tierCounts(safetyText: string): Record<string, number> {
  const tally: Record<string, number> = { Blocked: 0, ConfirmWithReason: 0, Confirm: 0, Open: 0 };
  for (const line of safetyText.split("\n")) {
    const m = line.match(/SafetyTier\.(Blocked|ConfirmWithReason|Confirm|Open),?\s*$/);
    if (m) tally[m[1]]++;
  }
  return tally;
}

function countActionTierEntries(safetyText: string): number {
  const m = safetyText.match(/export const ACTION_TIERS[^=]*=\s*\{([\s\S]*?)\n\};/);
  if (!m) throw new Error("Could not find ACTION_TIERS declaration");
  const matches = m[1].match(/^\s+[a-z_][a-z0-9_]*:\s*SafetyTier\./gim);
  return matches ? matches.length : 0;
}

function countCallSites(files: string[], pattern: RegExp): number {
  let n = 0;
  for (const f of files) {
    for (const line of read(f).split("\n")) {
      if (line.includes("import")) continue;
      if (pattern.test(line)) n++;
    }
  }
  return n;
}

function countConfirmGuards(files: string[]): number {
  let n = 0;
  for (const f of files) {
    const matches = read(f).match(/if\s*\(\s*!confirm\s*\)/g);
    if (matches) n += matches.length;
  }
  return n;
}

function extractNumber(claudeMd: string, label: string, pattern: RegExp): number {
  const m = claudeMd.match(pattern);
  if (!m || !m[1]) throw new Error(`Could not extract '${label}' from CLAUDE.md (pattern: ${pattern})`);
  return parseInt(m[1], 10);
}

const claudeMd = read(resolve(REPO, "CLAUDE.md"));
const filtersText = read(resolve(SRC, "filters.ts"));
const safetyText = read(resolve(SRC, "safety.ts"));
const toolFiles = walk(resolve(SRC, "tools"));

describe("Doc-sync drift gate (B7)", () => {
  describe("Filter coverage in src/filters.ts", () => {
    it("CLAUDE.md exact-keys claim matches SENSITIVE_KEYS Set size", () => {
      const actual = countSetEntries(filtersText, "SENSITIVE_KEYS");
      const claimed = extractNumber(claudeMd, "exact-keys", /(\d+) exact keys/);
      expect(claimed).toBe(actual);
    });

    // ⚠ CLAUDE.md was the only file this count was checked in, and COMPARISON.md
    // states it twice in different wording — so both sat stale through a change
    // that the CLAUDE.md gate caught immediately. A claim stated in three places
    // and checked in one is two claims with no gate.
    // ⚠ Widened twice, for the same reason both times. First: CLAUDE.md was the
    // only file checked and COMPARISON.md states it twice, so both sat stale
    // through a change the CLAUDE.md gate caught at once. Then README.md was
    // found stale at 57 regardless — it says "exact key matches", a wording no
    // pattern here matched, and it was never read in the first place. CLAUDE.md's
    // own "57 exact + N suffix" phrasing had drifted unchecked beside a sentence
    // this gate did read. The match is now `(\d+) exact` alone, in all three
    // files: a claim stated in six places and checked in two is four claims with
    // no gate at all.
    it("every stated exact-key count matches SENSITIVE_KEYS, in every file", () => {
      const actual = countSetEntries(filtersText, "SENSITIVE_KEYS");
      const comparisonMd = read(resolve(REPO, "COMPARISON.md"));
      const readmeMd = read(resolve(REPO, "README.md"));
      const stated = [
        ...claudeMd.matchAll(/(\d+) exact\b/g),
        ...comparisonMd.matchAll(/(\d+) exact\b/g),
        ...readmeMd.matchAll(/(\d+) exact\b/g),
      ].map((m) => Number(m[1]));

      // A pattern that matches nothing would pass this silently.
      expect(stated.length).toBeGreaterThanOrEqual(6);
      for (const n of stated) expect(n).toBe(actual);
    });

    it("CLAUDE.md suffix-patterns claim matches SUFFIX_PATTERNS array length", () => {
      const actual = countSuffixPatterns(filtersText);
      const claimed = extractNumber(claudeMd, "suffix-patterns", /(\d+) suffix patterns/);
      expect(claimed).toBe(actual);
    });

    /**
     * A gate on the two gates above.
     *
     * Every count check here compares a number in a doc against a number parsed
     * out of SOURCE TEXT. If the parser is wrong, both sides can agree and both
     * be wrong -- the docs get "corrected" to match a broken reading and the
     * suite stays green. That is not hypothetical: the suffix parser extracted
     * the array with a non-greedy capture up to the first `]`, so one added
     * pattern whose comment mentioned a character class dropped the count from
     * 9 to 7. Re-deriving from the imported value is the only reading that
     * cannot be fooled by the file's own punctuation.
     */
    it("the text-derived counts agree with the arrays and sets themselves", () => {
      expect(countSuffixPatterns(filtersText)).toBe(SUFFIX_PATTERNS.length);
      expect(countSetEntries(filtersText, "SENSITIVE_KEYS")).toBe(SENSITIVE_KEYS.size);
      expect(countSetEntries(filtersText, "NEVER_REDACT")).toBe(NEVER_REDACT.size);
    });

    it("CLAUDE.md allowlist claim matches NEVER_REDACT Set size", () => {
      const actual = countSetEntries(filtersText, "NEVER_REDACT");
      const claimed = extractNumber(claudeMd, "allowlist", /(\d+)-entry NEVER_REDACT/);
      expect(claimed).toBe(actual);
    });
  });

  describe("Safety tiers in src/safety.ts", () => {
    const tiers = tierCounts(safetyText);

    it("CLAUDE.md tier-0 (Blocked) count matches source", () => {
      const claimed = extractNumber(
        claudeMd,
        "tier-0",
        /\| 0 — Blocked \| Never registered \| (\d+) \|/,
      );
      expect(claimed).toBe(tiers.Blocked);
    });

    it("CLAUDE.md tier-1 (Confirm+Reason) count matches source", () => {
      const claimed = extractNumber(
        claudeMd,
        "tier-1",
        /\| 1 — Confirm\+Reason \|[^|]*\| (\d+) \|/,
      );
      expect(claimed).toBe(tiers.ConfirmWithReason);
    });

    it("CLAUDE.md tier-2 (Confirm) count matches source", () => {
      const claimed = extractNumber(
        claudeMd,
        "tier-2",
        /\| 2 — Confirm \|[^|]*\| (\d+) \|/,
      );
      expect(claimed).toBe(tiers.Confirm);
    });

    it("CLAUDE.md tier-3 (Open) count matches source", () => {
      const claimed = extractNumber(
        claudeMd,
        "tier-3",
        /\| 3 — Open \| None \| (\d+) \|/,
      );
      expect(claimed).toBe(tiers.Open);
    });

    it("CLAUDE.md '270 active actions' claim matches registered tool count", () => {
      const total = countActionTierEntries(safetyText);
      const registered = total - tiers.Blocked;
      const claimed = extractNumber(claudeMd, "active-actions", /(\d+) active actions/);
      expect(claimed).toBe(registered);
    });
  });

  describe("Validation surface in src/tools/", () => {
    // Both patterns anchor on the VALIDATOR NAME, not on the words that
    // happened to follow the figure. They did not: one matched `N call sites
    // across` and the other `N call sites:`, so both counts moved the moment
    // either sentence was rephrased, and the first pattern then matched the
    // OTHER validator's line and compared the wrong two numbers.
    it("CLAUDE.md validateTrueNASPath call-site count matches source", () => {
      const actual = countCallSites(toolFiles, /validateTrueNASPath\(/);
      const claimed = extractNumber(
        claudeMd,
        "path-validation",
        /\*\*`validateTrueNASPath\(path\)`\*\*[^\n]*?(\d+) call sites/,
      );
      expect(claimed).toBe(actual);
    });

    it("CLAUDE.md validateDatasetName call-site count matches source", () => {
      const actual = countCallSites(toolFiles, /validateDatasetName\(/);
      const claimed = extractNumber(
        claudeMd,
        "dataset-validation",
        /\*\*`validateDatasetName\(name\)`\*\*[^\n]*?(\d+) call sites/,
      );
      expect(claimed).toBe(actual);
    });

    it("CLAUDE.md in-handler !confirm count matches source", () => {
      const actual = countConfirmGuards(toolFiles);
      const claimed = extractNumber(
        claudeMd,
        "in-handler-confirm",
        /(\d+) handlers also have in-handler/,
      );
      expect(claimed).toBe(actual);
    });
  });
});

/**
 * The test-count claim, which decayed three times before it was gated.
 *
 * `CLAUDE.md` said "272 tests" against a suite of 378. `README.md` and
 * `COMPARISON.md` both said "211 tests across 12 test files" — a figure from
 * v1.1.0, stale by 167 tests and 11 files, sitting in the two documents a
 * reader consults to judge whether this project is rigorous. Three PRs in a
 * row corrected an adjacent claim and left these, because each was the
 * next-door subject every time.
 *
 * A per-test total cannot be derived in-repo, which is why it kept
 * decaying. Counting `it(` and `test(` calls gives 329; the suite reports 378,
 * because five `it.each(...)` calls expand to 49 tests. Expanding them
 * statically means evaluating array literals — one of them is a variable
 * declared above the call — so the "obvious" gate would be a parser that is
 * wrong by 49 and confidently green.
 *
 * So the docs now state only what IS derivable — the number of test files —
 * and the per-test number is gone rather than re-pinned to 378. A count no
 * gate can re-derive is a claim with a timer on it; the fourth hand-edited
 * figure would have been the same defect with a fresher number.
 */
describe("Test-suite claims in the docs", () => {
  const TESTS_DIR = resolve(SRC, "__tests__");
  const testFiles = readdirSync(TESTS_DIR).filter((f) => f.endsWith(".test.ts"));

  // Population check: if the glob ever yields nothing, every assertion below
  // would compare 0 against 0 or pass over an empty set.
  it("finds the test files it is counting", () => {
    expect(testFiles.length).toBeGreaterThan(0);
  });

  const fileClaims: Array<[string, string]> = [
    ["README.md", read(resolve(REPO, "README.md"))],
    ["COMPARISON.md", read(resolve(REPO, "COMPARISON.md"))],
  ];

  // The **bold** is the scope marker, and it is load-bearing. COMPARISON.md
  // is a comparison: its table also states "6 test files" for a THIRD-PARTY
  // project, which this gate must not hold to our count. An unbolded figure is
  // someone else's; ours is bolded, which is how that file already wrote it.
  // A first version without this matched 6 and 23 alike and would have forced
  // another project's number to equal ours.
  const CLAIM = /\*\*(\d+) test files\*\*/g;

  it("the scope marker discriminates ours from a third party's", () => {
    // Two controls, because a pattern that matches nothing and a pattern that
    // matches everything both look like a passing gate from the outside.
    expect([..."ships **23 test files**".matchAll(CLAIM)].map((m) => m[1])).toEqual(["23"]);
    expect([..."27 (Go test), 6 test files".matchAll(CLAIM)]).toEqual([]);
  });

  it.each(fileClaims)("%s's test-file count matches src/__tests__", (name, text) => {
    const matches = [...text.matchAll(CLAIM)].map((m) => Number(m[1]));
    expect(matches, `${name} states no test-file count`).not.toEqual([]);
    for (const claimed of matches) {
      expect(claimed, `${name} claims ${claimed} test files, found ${testFiles.length}`)
        .toBe(testFiles.length);
    }
  });

  it("no doc re-pins a per-test count, because nothing can re-derive one", () => {
    // Scope: the living docs only. CHANGELOG.md and the PLAN-* files state
    // counts as of a dated release and are correct AS history — gating them
    // would force rewriting the record every time the suite grows.
    const living = ["README.md", "COMPARISON.md", "CLAUDE.md", "CONTRIBUTING.md"];
    const pattern = /\b\d+ tests\b/g;

    // Positive control, inline: a negative assertion that never matches
    // anything passes whether or not the pattern works. This proves it does.
    expect("the suite has 378 tests today".match(pattern)).not.toBeNull();

    for (const name of living) {
      const text = read(resolve(REPO, name));
      expect(text.length, `${name} read as empty`).toBeGreaterThan(0);
      const hits = [...text.matchAll(pattern)].map((m) => m[0]);
      expect(hits, `${name} states a per-test count (${hits.join(", ")}) that no gate can check — state test files instead, or drop the number`)
        .toEqual([]);
    }
  });
});

/**
 * The ungated documents, 2026-11-17.
 *
 * `CLAUDE.md`'s numbers were gated (above) and were right. Every document
 * that was NOT gated had drifted, and the gap between the two is the whole
 * argument for this block:
 *
 *   - `README.md` claimed tier 2 = 81 and tier 3 = 169 against 95 and 161;
 *     listed 8 tier-0 actions while naming 7 and omitting `system_config_upload`;
 *     and carried a category table with an invented "Replication" category, no
 *     `service_config` row at all, and pool `import`/`destroy` actions that do
 *     not exist.
 *   - `COMPARISON.md` and `docs/` said 270 actions; the dispatcher registers 276.
 *   - `SECURITY.md` listed `1.0.x` as the actively supported line, four minors
 *     later. That one is not cosmetic: a reader on 1.0.0 would conclude they
 *     were covered.
 *   - `src/index.ts` reported `version: "1.1.2"` in the MCP handshake, which is
 *     what every connecting client is told the server is.
 *
 * These gates derive from the registry the dispatcher actually builds, not
 * from a second list of what we believe it contains. A table of category names
 * checked against another table of category names would just be two things to
 * decay.
 */
describe("Previously ungated doc claims", () => {
  const registry = buildRegistry({
    call: async () => null,
  } as unknown as Parameters<typeof buildRegistry>[0]);

  const pkg = JSON.parse(read(resolve(REPO, "package.json"))) as { version: string };
  const readme = read(resolve(REPO, "README.md"));
  const comparison = read(resolve(REPO, "COMPARISON.md"));
  const security = read(resolve(REPO, "SECURITY.md"));
  const indexTs = read(resolve(SRC, "index.ts"));
  const toolSurface = read(resolve(REPO, "docs/TOOL-SURFACE-EVALUATION.md"));

  const perCategory = new Map<string, number>();
  for (const tool of registry.tools.values()) {
    perCategory.set(tool.category, (perCategory.get(tool.category) ?? 0) + 1);
  }

  it("the registry is populated, so the comparisons below are not over an empty set", () => {
    expect(registry.tools.size).toBeGreaterThan(100);
    expect(perCategory.size).toBeGreaterThan(5);
  });

  describe("README safety tiers", () => {
    const tiers = tierCounts(safetyText);
    const claims: Array<[string, RegExp, number]> = [
      ["tier 0", /\*\*Tier 0 — never register\.\*\* (\d+) actions/, tiers.Blocked],
      ["tier 1", /\*\*Tier 1 — confirm \+ reason\.\*\* (\d+) actions/, tiers.ConfirmWithReason],
      ["tier 2", /\*\*Tier 2 — confirm\.\*\* (\d+) actions/, tiers.Confirm],
      ["tier 3", /\*\*Tier 3 — open\.\*\* (\d+) actions/, tiers.Open],
    ];

    it.each(claims)("README's %s count matches src/safety.ts", (_name, re, actual) => {
      const m = readme.match(re);
      expect(m, `README no longer states this tier count in the expected shape`).not.toBeNull();
      expect(Number(m![1])).toBe(actual);
    });

    it("README names every tier-0 action, not just most of them", () => {
      // The original sentence read "reboot, shutdown, the raw-API escape
      // hatch, cron and init/shutdown script creation" — 8 claimed, 7
      // described, and the two *_update actions invisible. A count alone
      // cannot catch that, so this asserts the names.
      const blocked = [...safetyText.matchAll(/^\s*(\w+): SafetyTier\.Blocked,/gm)].map((m) => m[1]);
      expect(blocked.length).toBe(tiers.Blocked);
      const section = readme.slice(
        readme.indexOf("**Tier 0 — never register.**"),
        readme.indexOf("**Tier 1 — confirm + reason.**"),
      );
      expect(section.length).toBeGreaterThan(50);
      for (const name of blocked) {
        expect(section, `README's tier-0 paragraph does not name ${name}`).toContain(name);
      }
    });
  });

  describe("README category table", () => {
    // Rows look like: | `storage` (34) | ... |
    const rows = [...readme.matchAll(/^\| `([a-z_]+)` \((\d+)\) \|/gm)].map(
      (m) => [m[1], Number(m[2])] as const,
    );

    it("the table parses, so the assertions below have rows to check", () => {
      expect(rows.length).toBeGreaterThan(5);
    });

    it("names exactly the categories the dispatcher registers", () => {
      expect([...rows.map(([c]) => c)].sort()).toEqual([...perCategory.keys()].sort());
    });

    it.each(rows)("the `%s` row's count matches the registry", (cat, claimed) => {
      expect(claimed).toBe(perCategory.get(cat));
    });

    it("the row counts sum to the registered total", () => {
      // Catches a row that is individually right while the table as a whole
      // has gained or lost one.
      expect(rows.reduce((a, [, n]) => a + n, 0)).toBe(registry.tools.size);
    });
  });

  describe("Action and category totals outside CLAUDE.md", () => {
    // TOOL-SURFACE-EVALUATION.md is a deliberately unedited dated document, but
    // its header states the CURRENT figure and says that figure is asserted
    // against `src/`. It said 276 against a registry of 279, so the sentence
    // claiming it was gated was the only thing holding it up. It is gated here.
    it.each([
      ["README.md", readme],
      ["COMPARISON.md", comparison],
      ["docs/TOOL-SURFACE-EVALUATION.md", toolSurface],
    ])("%s's bolded action count matches the registry", (_name, text) => {
      const m = [...text.matchAll(/\*\*(\d+) actions\*\*/g)].map((x) => Number(x[1]));
      const plain = [...text.matchAll(/^(\d+) actions across (\d+) categories/gm)].map((x) => [
        Number(x[1]),
        Number(x[2]),
      ]);
      expect(m.length + plain.length, "no action count found").toBeGreaterThan(0);
      for (const n of m) expect(n).toBe(registry.tools.size);
      for (const [actions, cats] of plain) {
        expect(actions).toBe(registry.tools.size);
        expect(cats).toBe(perCategory.size);
      }
    });

    it("COMPARISON's bolded category count matches the registry", () => {
      const m = comparison.match(/\*\*(\d+) categories\*\*/);
      expect(m, "COMPARISON states no bolded category count").not.toBeNull();
      expect(Number(m![1])).toBe(perCategory.size);
    });
  });

  describe("Version claims", () => {
    it("src/index.ts reports package.json's version in the MCP handshake", () => {
      const m = indexTs.match(/version:\s*"([^"]+)"/);
      expect(m, "src/index.ts no longer declares a version literal").not.toBeNull();
      expect(m![1]).toBe(pkg.version);
    });

    it("src/index.ts's server description states the registered action count", () => {
      const m = indexTs.match(/(\d+) safety-tiered actions/);
      expect(m, "src/index.ts no longer states an action count").not.toBeNull();
      expect(Number(m![1])).toBe(registry.tools.size);
    });

    it.each([
      ["README.md", readme, /\| \*\*Status\*\* \| v([0-9.]+) \|/],
      ["COMPARISON.md", comparison, /\| \*\*Status\*\* \| Released — v([0-9.]+) \|/],
    ])("%s's status row names the current version", (_name, text, re) => {
      const m = text.match(re);
      expect(m, "status row not found in the expected shape").not.toBeNull();
      expect(m![1]).toBe(pkg.version);
    });

    it("SECURITY.md's actively supported line is the current minor", () => {
      // A stale supported-versions table tells a reader on an old release
      // that they are covered. Derive the line from package.json.
      const minor = pkg.version.split(".").slice(0, 2).join(".");
      // Matches the row's SHAPE, not a particular word for "supported": the
      // invariant is that the bolded line names the current minor.
      const m = security.match(/\| \*\*(\d+\.\d+)\.x\*\* \| Yes[^|]*\|/);
      expect(m, "SECURITY.md has no bolded active line in the expected shape").not.toBeNull();
      expect(m![1]).toBe(minor);
    });

    it("the newest CHANGELOG version heading is the current version", () => {
      // The inverse — a release with no CHANGELOG section — is asserted by
      // release.yml, where the tag exists. This catches a section with no
      // release, which is how [1.3.1] sat untagged between v1.3.0 and v1.4.0.
      const headings = [...read(resolve(REPO, "CHANGELOG.md")).matchAll(/^## \[(\d+\.\d+\.\d+)\]/gm)]
        .map((m) => m[1]);
      expect(headings.length).toBeGreaterThan(1);
      expect(headings[0]).toBe(pkg.version);
    });
  });

  it("no document links into a sibling repo checkout", () => {
    // A relative link into a sibling repository resolved in a local clone and
    // 404'd for every reader of this public repo — and the target repo is
    // private, so there is no public URL to fix it to.
    const docs = [
      ["README.md", readme],
      ["CLAUDE.md", claudeMd],
      ["COMPARISON.md", comparison],
      ["SECURITY.md", security],
      ...readdirSync(resolve(REPO, "docs"))
        .filter((f) => f.endsWith(".md"))
        .map((f) => [`docs/${f}`, read(resolve(REPO, "docs", f))] as [string, string]),
    ] as Array<[string, string]>;
    expect(docs.length).toBeGreaterThan(4);
    // Positive control: the pattern must match the form that was there.
    expect("see [x](../sr-sibling-repo/docs/CONFIGURATION.md)").toMatch(/\]\(\.\.\/sr-[a-z-]+\//);
    for (const [name, text] of docs) {
      expect(text.length, `${name} read as empty`).toBeGreaterThan(0);
      const hits = [...text.matchAll(/\]\(\.\.\/sr-[a-z-]+\/[^)]*\)/g)].map((m) => m[0]);
      expect(hits, `${name} links into a sibling repo checkout: ${hits.join(", ")}`).toEqual([]);
    }
  });
});

/**
 * Two claims the test-count gate could not see.
 *
 * The gate added with that block matched `/\b\d+ tests\b/`, and README's
 * comparison table states ours as a bare figure in a `Tests / CI` row —
 * `| **Tests / CI** | 226 / yes | 0 / no | 27 / yes |`. No word "tests", so
 * the gate read clean over a number stale by 150. The lesson is the same one
 * the bold-marker scoping taught: a pattern written for the phrasing you
 * remember misses the phrasing you used somewhere else.
 *
 * Scoping matters here for the same reason — the other two cells are OTHER
 * projects' counts, measured once and correct as dated facts. Only our cell
 * is checked, and it is identified structurally (the first data cell), not by
 * hoping a regex tells the columns apart.
 */
describe("The comparison table's own-project test cell", () => {
  const readme = read(resolve(REPO, "README.md"));
  const testFiles = readdirSync(resolve(SRC, "__tests__")).filter((f) => f.endsWith(".test.ts"));

  const row = readme.split("\n").find((l) => /^\| \*\*Tests \/ CI\*\* \|/.test(l));

  it("finds the row it is checking", () => {
    expect(row, "README has no `Tests / CI` comparison row").toBeDefined();
    expect(testFiles.length).toBeGreaterThan(0);
  });

  it("states no figure in our cell that is not the test-file count", () => {
    const cells = row!.split("|").map((c) => c.trim());
    // cells[0] is empty (leading pipe), [1] is the row label, [2] is ours.
    const ours = cells[2];
    expect(ours, "our cell is empty").toBeTruthy();
    const numbers = [...ours.matchAll(/\d+/g)].map((m) => Number(m[0]));
    expect(numbers.length, `our cell states no figure at all: ${ours}`).toBeGreaterThan(0);
    for (const n of numbers) {
      expect(
        n,
        `our Tests/CI cell says ${n}; the only checkable figure is the test-file count (${testFiles.length}). A per-test total cannot be re-derived here — see the block above.`,
      ).toBe(testFiles.length);
    }
    // The other projects' cells are dated measurements of someone else's
    // repo, re-read on 2026-12-31. Nothing here can re-derive them, so they
    // are pinned verbatim: an edit to either fails this test, which is the
    // prompt to go and measure the repository again rather than to adjust
    // the literal. Pinning the whole cell rather than a substring is
    // deliberate \u2014 `toContain("0")` passed on "0 / no" and would also have
    // passed on "10 test files", which is the drift it was meant to catch.
    expect(cells[3]).toBe("1 test file / on a release tag");
    expect(cells[4]).toBe("Yes / yes");
  });
});

/**
 * The plans layout, per the house convention: two index files that are the
 * source of truth for status, and detail plans linked from them.
 */
describe("plans/ layout", () => {
  const PLANS = resolve(REPO, "plans");
  const entryRe = /^- \[([ x~-])\] (.+)$/gm;

  const indexes = ["OPEN-PLAN.md", "ROADMAP.md"];

  it.each(indexes)("plans/%s exists and its entries parse", (name) => {
    const text = read(resolve(PLANS, name));
    const entries = [...text.matchAll(entryRe)];
    expect(entries.length, `${name} has no \`- [m] text\` entries`).toBeGreaterThan(0);
  });

  it("every detail plan is linked from exactly one index entry", () => {
    const details = readdirSync(PLANS).filter((f) => f.endsWith(".md") && !indexes.includes(f));
    expect(details.length, "no detail plans found").toBeGreaterThan(0);
    const entryText = indexes
      .flatMap((n) => [...read(resolve(PLANS, n)).matchAll(entryRe)].map((m) => m[2]))
      .join("\n");
    for (const f of details) {
      const refs = entryText.split("\n").filter((line) => line.includes(f));
      expect(refs.length, `plans/${f} is linked from ${refs.length} index entries, want 1`).toBe(1);
    }
  });

  it("no plan file is left at the repo root", () => {
    const stray = readdirSync(REPO).filter((f) => /^PLAN.*\.md$/.test(f));
    expect(stray).toEqual([]);
  });
});

/**
 * `docs/DECISIONS.md` repeats counts that change — the registered action and
 * category totals, the four tier counts, and the number of handlers that keep
 * their own confirmation check. A decision page whose figures have drifted is
 * worse than one with no figures, because the reasoning still reads as
 * current. Each claim below is re-derived from the source rather than restated.
 */
describe("docs/DECISIONS.md counts match the source", () => {
  const page = read(resolve(REPO, "docs/DECISIONS.md"));
  const safetyText = read(resolve(SRC, "safety.ts"));
  const toolFiles = walk(resolve(SRC, "tools"));

  /** Pulls one capture out of the page, failing by name if it is not there. */
  function claim(label: string, pattern: RegExp): number {
    const m = page.match(pattern);
    expect(m, `docs/DECISIONS.md no longer states a ${label} — update this gate`).not.toBeNull();
    return Number(m![1]);
  }

  it("states the claims this gate reads", () => {
    // POSITIVE CONTROL: every assertion below reads a number out of the page,
    // so a page that stopped stating them would pass vacuously.
    expect(page.length).toBeGreaterThan(1000);
    expect(page).toMatch(/reaches \d+\s*\n?actions across \d+ categories/);
  });

  it("the registered-action count matches the tier map", () => {
    const tiers = tierCounts(safetyText);
    const registered = countActionTierEntries(safetyText) - tiers.Blocked;
    expect(claim("registered-action count", /reaches (\d+)\s*\n?actions across/)).toBe(registered);
  });

  it("the category count matches the registry", () => {
    const registry = buildRegistry({ call: async () => ({}) } as never);
    const categories = new Set([...registry.tools.values()].map((t) => t.category));
    expect(categories.size, "the registry reported no categories").toBeGreaterThan(0);
    expect(claim("category count", /actions across (\d+) categories/)).toBe(categories.size);
  });

  it("the four tier counts and the total match the tier map", () => {
    const tiers = tierCounts(safetyText);
    const sentence = page.match(
      /(\d+) blocked, (\d+) requiring confirmation and a reason, (\d+) requiring\s*\n?confirmation, (\d+) open, (\d+) entries in total/,
    );
    expect(sentence, "docs/DECISIONS.md no longer states the tier counts").not.toBeNull();
    const [blocked, reason, confirm, open, total] = sentence!.slice(1, 6).map(Number);
    expect(blocked).toBe(tiers.Blocked);
    expect(reason).toBe(tiers.ConfirmWithReason);
    expect(confirm).toBe(tiers.Confirm);
    expect(open).toBe(tiers.Open);
    expect(total).toBe(countActionTierEntries(safetyText));
  });

  it("the tier-3 write count matches the access table", () => {
    const open = Object.entries(ACTION_TIERS)
      .filter(([, tier]) => tier === SafetyTier.Open)
      .map(([action]) => action);
    expect(open.length, "no tier-3 actions found").toBeGreaterThan(0);
    const writes = open.filter((a) => !isReadAction(a)).length;
    expect(claim("tier-3 write count", /and (\d+) tier-3 actions change something/)).toBe(writes);
  });

  /**
   * The same figure, stated again in the README's tier table and in
   * CLAUDE.md. It was added there because the README had described tier 3 as
   * reads and queries only while this page already said otherwise, so the two
   * contradicted each other where a reader could see both. Three statements of
   * one number is three things to drift, which is why all three are read from
   * the same source here rather than checked against each other \u2014 two
   * documents agreeing is not corroboration when one was copied from the
   * other.
   */
  it("the tier-3 write count is the same in the README and CLAUDE.md", () => {
    const open = Object.entries(ACTION_TIERS)
      .filter(([, tier]) => tier === SafetyTier.Open)
      .map(([action]) => action);
    const writes = open.filter((a) => !isReadAction(a)).length;
    expect(writes, "no tier-3 action changes anything").toBeGreaterThan(0);

    const pattern = /plus (\d+) that\s*\n?\s*change something but are cheap to undo/;
    for (const file of ["README.md", "CLAUDE.md"]) {
      const m = read(resolve(REPO, file)).match(pattern);
      expect(m, `${file} no longer states the tier-3 write count`).not.toBeNull();
      expect(Number(m![1]), `${file} states the wrong tier-3 write count`).toBe(writes);
    }
  });

  /**
   * Checks the page's in-handler count against three things: that the audit
   * script printed a count at all, that the count is a positive integer, and
   * that the script and this file's own `countConfirmGuards` agree. The third
   * is what keeps the script itself gated — a script that silently began
   * reporting the wrong number would otherwise be believed here and on the
   * page together, which is two records agreeing because they share a source.
   */
  it("the in-handler confirmation count matches what the audit script reports", () => {
    const out = execFileSync(process.execPath, [resolve(REPO, "scripts/audit-counts.mjs")], {
      encoding: "utf8",
    });
    const m = out.match(/In-handler !confirm guards:\s*(\d+)/);
    expect(m, "the audit script printed no in-handler count").not.toBeNull();
    const reported = Number(m![1]);
    // An empty or unparsed result must not pass as agreement with the page.
    expect(Number.isInteger(reported), "the audit script's count is not a number").toBe(true);
    expect(reported, "the audit script reported zero in-handler guards").toBeGreaterThan(0);
    // And the script itself is gated, against this file's own derivation.
    expect(reported).toBe(countConfirmGuards(toolFiles));
    expect(claim("in-handler confirmation count", /(\d+) handlers do/)).toBe(reported);
  });
});

/**
 * Two claims that went wrong in the same way: a document named something in
 * the source, and nothing checked that the source still said it.
 *
 * `README.md` and `docs/ARCHITECTURE.md` both named a test file,
 * `safety-completeness.test.ts`, that has never existed in this repository —
 * the README citing it as the gate that catches an unclassified action.
 * ARCHITECTURE also listed `handlers.test.ts`, likewise absent. A reader
 * checking the strongest safety claim in the README would have found no such
 * file, which is worse than the claim being merely unverified.
 *
 * And the two validator call-site counts sat in README and CLAUDE.md as
 * **23** and **3** against a real **25** and **8** while CI was green, because
 * the existing gate read CLAUDE.md's phrasing only. Both counts are now read
 * out of every living document that states one AS A DIGIT, in either the
 * `N call sites` or the `N sites` form. That scope is exact and the earlier
 * wording here was not: it claimed every document, and `docs/ARCHITECTURE.md`
 * then passed this gate twice over while saying `23 sites` and `three sites`
 * \u2014 once because the pattern wanted the word `call`, and once because a
 * spelled-out numeral is not a digit. Both holes are closed below, the second
 * by refusing the spelled-out form outright rather than by trying to parse
 * it.
 *
 * Scope: the living documents. `plans/` and `CHANGELOG.md` name files and
 * figures as of a dated release and are correct as history; gating them would
 * force rewriting the record.
 */
describe("Documents name things that exist", () => {
  const LIVING = ["README.md", "CLAUDE.md", "COMPARISON.md", "CONTRIBUTING.md", "SECURITY.md"];
  const livingDocs: Array<[string, string]> = [
    ...LIVING.map((n) => [n, read(resolve(REPO, n))] as [string, string]),
    ...readdirSync(resolve(REPO, "docs"))
      .filter((f) => f.endsWith(".md"))
      .map((f) => [`docs/${f}`, read(resolve(REPO, "docs", f))] as [string, string]),
  ];

  const present = new Set(
    readdirSync(resolve(SRC, "__tests__")).filter((f) => f.endsWith(".test.ts")),
  );

  it("reads the documents and the suite it is comparing", () => {
    // POSITIVE CONTROL. A pattern that matches nothing, and a document set
    // that is empty, both look identical to a passing gate from outside.
    expect(livingDocs.length).toBeGreaterThan(6);
    for (const [name, text] of livingDocs) {
      expect(text.length, `${name} read as empty`).toBeGreaterThan(0);
    }
    expect(present.size).toBeGreaterThan(20);
    expect([..."see `safety-completeness.test.ts`".matchAll(/([a-z0-9-]+\.test\.ts)/g)]
      .map((m) => m[1])).toEqual(["safety-completeness.test.ts"]);
    // And the file that was cited really is the one that is missing.
    expect(present.has("safety-completeness.test.ts")).toBe(false);
    expect(present.has("safety.test.ts")).toBe(true);
  });

  it.each(livingDocs)("%s names no test file that is absent from the suite", (name, text) => {
    const named = [...text.matchAll(/([a-z0-9-]+\.test\.ts)/g)].map((m) => m[1]);
    const missing = [...new Set(named)].filter((f) => !present.has(f));
    expect(missing, `${name} names ${missing.join(", ")}, which ${
      missing.length === 1 ? "is not" : "are not"
    } in src/__tests__`).toEqual([]);
  });

  /**
   * Read over the WHOLE DOCUMENT, attributing each figure to the validator
   * named nearest before it. Two narrower versions were measured, and both
   * called a document clean while it stated a wrong count:
   *
   * - A window around the name (`validateDatasetName[^.]{0,120}?(N) call
   *   sites`) matched nothing in CLAUDE.md, whose sentence puts a full stop
   *   between the name and the figure.
   * - Line by line matched nothing in `docs/ARCHITECTURE.md`, which names the
   *   validator in one paragraph and states the count in the next. That file
   *   said `23 sites` against a real 25 and this gate reported it clean.
   *   Widening the pattern to accept `N sites` did NOT fix that, which is the
   *   part worth keeping: the pattern was never the problem, the attribution
   *   was, and a pattern fix that leaves it alone reads exactly like a fix.
   *
   * Nearest-preceding over the document still handles the case line-scoping
   * was introduced for: CLAUDE.md's dataset entry closes by mentioning
   * `validateTrueNASPath` for defense in depth, and that mention falls AFTER
   * the figure, so it cannot capture it.
   */
  /**
   * How far before a figure the validator's name may sit and still be read as
   * the owner of it. Derived, not picked: across the living documents the real
   * claims sit at 102, 140, 180 and 428 characters, and the one unrelated
   * match \u2014 `53 sites` in a field report, counting grep hits in middleware
   * source \u2014 sits at 2483. 800 leaves roughly 2x headroom above the furthest
   * real claim and 3x clearance below the false one.
   *
   * \u26a0 A window that silently drops a real claim is the exact failure this
   * gate has already had twice, so the population check below names the two
   * documents that must still contribute. Widen this only with a measurement.
   */
  const ATTRIBUTION_WINDOW = 800;

  const VALIDATORS: Array<[string, RegExp]> = [
    ["validateTrueNASPath", /validateTrueNASPath\(/],
    ["validateDatasetName", /validateDatasetName\(/],
  ];

  /**
   * Every `(validator, stated)` pair any living document attaches to a
   * validator, attributed to the validator named nearest before the figure and
   * within `ATTRIBUTION_WINDOW` of it. Attributing to any validator mentioned
   * nearby is wrong here and was measured wrong: CLAUDE.md's dataset-name entry
   * closes by mentioning `validateTrueNASPath` for defense in depth, and that
   * mention falls AFTER the figure, so nearest-BEFORE is what keeps it from
   * capturing the 8 as a claim about the path validator's 25.
   *
   * \u26a0 This comment said "on its line" for one commit after the code stopped
   * being line-scoped, and sat twenty lines under another comment saying the
   * opposite. A stale comment beside a gate is worse than one anywhere else: it
   * is read as a description of what is checked, by the next person deciding
   * whether their claim is covered.
   */
  function statedCounts(text: string): Array<[string, number]> {
    const out: Array<[string, number]> = [];
    for (const m of text.matchAll(/(\d+)\s+(?:call\s+)?sites\b/gi)) {
      let owner: string | null = null;
      let at = -1;
      for (const [name] of VALIDATORS) {
        const i = text.lastIndexOf(name, m.index!);
        if (i !== -1 && i > at) {
          at = i;
          owner = name;
        }
      }
      if (owner && m.index! - at <= ATTRIBUTION_WINDOW) out.push([owner, Number(m[1])]);
    }
    return out;
  }

  /**
   * A count written as a WORD is invisible to every numeric pattern here, and
   * `docs/ARCHITECTURE.md` carried `three sites` against a real 8 for as long
   * as this gate has existed. Rather than teach the gate to read English
   * numerals \u2014 which is a second parser to keep in step with the first \u2014 the
   * form itself is refused: write the digit, and the gate above checks it.
   */
  const SPELLED = /\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(?:call\s+)?sites\b/gi;

  it.each(livingDocs)("%s states no validator count as a word", (name, text) => {
    const found = [...text.matchAll(SPELLED)]
      .filter((m) =>
        VALIDATORS.some(([v]) => {
          const i = text.lastIndexOf(v, m.index!);
          return i !== -1 && m.index! - i <= ATTRIBUTION_WINDOW;
        }),
      )
      .map((m) => m[0]);
    expect(
      found,
      `${name} writes a call-site count as a word (${found.join(", ")}). No pattern in this file can read that, so the figure would go unchecked. Write it as a digit, e.g. "8 call sites"`,
    ).toEqual([]);
  });

  it("the corpus states validator call-site counts at all", () => {
    // POPULATION CHECK. Without it, a pattern that stopped matching would
    // report every document clean, which is the failure this replaced.
    const all = livingDocs.flatMap(([, text]) => statedCounts(text));
    expect(all.length, "no living document states a validator call-site count").toBeGreaterThan(1);
    const named = new Set(all.map(([n]) => n));
    for (const [name] of VALIDATORS) {
      expect(named, `nothing states a count for ${name}`).toContain(name);
    }
    // And it reads CLAUDE.md, which is the document the first version of this
    // gate silently skipped. README states its two as bare parentheticals on
    // lines that name no validator; those are covered positionally below, and
    // the assertion there is what keeps them from disappearing.
    for (const doc of ["CLAUDE.md", "docs/ARCHITECTURE.md"]) {
      expect(
        statedCounts(read(resolve(REPO, doc))).length,
        `${doc} states no validator call-site count this gate can see. Either the counts were removed, or ATTRIBUTION_WINDOW is now too narrow to reach them \u2014 both are the failure this check exists for`,
      ).toBeGreaterThan(1);
    }
  });

  it.each(livingDocs)("%s's validator call-site counts match src/tools", (name, text) => {
    const actual = new Map(VALIDATORS.map(([n, re]) => [n, countCallSites(toolFiles, re)]));
    for (const [, n] of actual) expect(n, "a validator has no call sites at all").toBeGreaterThan(0);
    for (const [validator, stated] of statedCounts(text)) {
      expect(stated, `${name} says ${stated} call sites for ${validator}`).toBe(actual.get(validator));
    }
    // README states them as bare parentheticals, on lines that name neither
    // validator, so they are checked positionally against the pair.
    if (name === "README.md") {
      const bare = [...text.matchAll(/\((\d+) call sites[^)]*\)/g)].map((m) => Number(m[1]));
      expect(bare, "README states no validator call-site counts").toEqual([
        actual.get("validateTrueNASPath"),
        actual.get("validateDatasetName"),
      ]);
    }
  });
});
