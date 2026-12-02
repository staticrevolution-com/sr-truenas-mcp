import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel: string) => readFileSync(resolve(REPO, rel), "utf8");

/**
 * Gates the TrueNAS version-support claim.
 *
 * Until 2026-12-02 the docs named SCALE 25.10 in three places while nothing
 * had ever been run against it — the project has only ever touched one host,
 * on 26.0.0-BETA.1 and later 27.0.0-RC.1. A compatibility claim is the most
 * expensive kind of recorded fact to get wrong: it is read as a promise, it
 * is the first thing an evaluating admin checks, and it generates support
 * questions from releases nobody here can reproduce on.
 *
 * ⚠ This gate does NOT restate the tested set. It **re-derives** it from the
 * one sentence in README.md that makes the claim, then asserts that no
 * user-facing document names a TrueNAS release outside it. So widening the
 * README sentence widens what the docs may mention — which is correct, since
 * the sentence is what a reader is being asked to trust — and naming a new
 * release anywhere WITHOUT widening that sentence fails here.
 *
 * Deliberately excluded: `plans/`, the dated `FIELD-REPORT-*.md` files and
 * CHANGELOG.md. Those are a historical record of what was observed on a given
 * day, not a claim about what is supported, and freezing their version numbers
 * to the current tested set would make the record lie.
 */

/** Documents a prospective user reads to decide whether this will work for them. */
const USER_FACING = [
  "README.md",
  "COMPARISON.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "docs/INSTALL.md",
  "docs/CONFIGURATION.md",
  "docs/TROUBLESHOOTING.md",
  "docs/ARCHITECTURE.md",
];

/**
 * A TrueNAS SCALE release number: `26.0`, `27.0`, `25.10`, with an optional
 * patch/beta tail. Anchored to a `2x.` prefix so it cannot match this
 * project's own semver (`1.6.1`), a TLS version (`1.2`), or a date
 * (`2026-12-02` has no dot).
 */
const RELEASE = /\b(2[0-9]\.[0-9]{1,2})(?![0-9])/g;

/**
 * The sentence that IS the claim. Both halves are asserted: the versions it
 * names, and that it says how narrow the evidence is — a bare list of
 * versions reads as a support matrix, which is the thing being avoided.
 */
const CLAIM = /Tested against \*\*TrueNAS SCALE ([^*]+?), on one system\*\*/;

describe("The TrueNAS version-support claim", () => {
  const readme = read("README.md");

  it("README.md states the tested versions, and states that the evidence is one system", () => {
    const m = readme.match(CLAIM);
    expect(
      m,
      "README.md must carry the canonical sentence 'Tested against **TrueNAS SCALE <versions>, on one system**'",
    ).not.toBeNull();
  });

  const tested = new Set<string>();
  for (const v of (readme.match(CLAIM)?.[1] ?? "").matchAll(RELEASE)) tested.add(v[1]);

  it("the claim names at least one release (an empty claim would pass every check below)", () => {
    // Without this, deleting the version numbers from the sentence would make
    // the allowlist empty and the gate below unsatisfiable-but-green in the
    // one case that matters: a doc naming no version at all.
    expect(tested.size).toBeGreaterThan(0);
  });

  it.each(USER_FACING)("%s names no TrueNAS release outside the tested set", (rel) => {
    const lines = read(rel).split("\n");
    const offenders: string[] = [];
    lines.forEach((line, i) => {
      for (const m of line.matchAll(RELEASE)) {
        if (!tested.has(m[1])) offenders.push(`${rel}:${i + 1} names ${m[1]} — ${line.trim()}`);
      }
    });
    expect(
      offenders,
      `These lines name a TrueNAS release the README's tested-versions sentence does not cover. ` +
        `Either the release was actually tested — then widen that sentence — or the mention is a ` +
        `support claim with no evidence behind it.\n${offenders.join("\n")}`,
    ).toEqual([]);
  });

  it("docs/INSTALL.md repeats the claim verbatim rather than paraphrasing it", () => {
    // The prerequisites list is where an admin decides whether to continue, so
    // it has to carry the claim — and a paraphrase there is how the two drift.
    const canonical = readme.match(CLAIM)?.[0];
    expect(read("docs/INSTALL.md")).toContain(canonical!);
  });
});

/**
 * Gates the ARC/memory reachability claim in `plans/ROADMAP.md`.
 *
 * ⚠ That entry was wrong for months in the direction that costs work: it
 * described ARC and memory metrics as a hole needing a new handler and an SSH
 * design, when `reporting_graphs` / `reporting_get_data` already reach
 * `arcsize` and `memory` as tier-3 reads. A roadmap entry that overstates a
 * gap does not merely sit there — it gets planned against, and the plan is for
 * work that is already done.
 *
 * This cannot re-measure TrueNAS from a unit test. What it CAN do is assert
 * that the three reporting actions the correction depends on are registered
 * and open — so if one is ever removed or reclassified, the claim stops being
 * true and this fails, instead of the entry silently becoming wrong again.
 */
describe("the ROADMAP's ARC correction rests on actions that still exist", () => {
  it("the reporting actions it cites are registered and tier 3", async () => {
    const { ACTION_TIERS, SafetyTier } = await import("../safety.js");
    for (const action of ["reporting_graphs", "reporting_get_data", "reporting_config"]) {
      expect(ACTION_TIERS[action], `${action} is not in the tier map`).toBe(SafetyTier.Open);
    }
  });

  it("the entry names what is NOT reachable, not just what is", () => {
    const roadmap = read("plans/ROADMAP.md");
    // The correction is only useful if it still says where the real gap is.
    expect(roadmap).toContain("class breakdown");
    expect(roadmap).toContain("kernel log");
    expect(roadmap).toContain("arcsize");
  });
});
