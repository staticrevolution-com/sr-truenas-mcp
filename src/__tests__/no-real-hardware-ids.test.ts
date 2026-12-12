import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

/**
 * ⚠ THIS REPO IS PUBLIC. No real hardware identifier belongs in it.
 *
 * Why this gate exists, stated plainly because it is the useful part: on
 * 2026-12-12 I wrote a test asserting that disk serials stay out of CI log
 * output — and committed two REAL serials from the production NAS into the
 * fixtures of that very test. PR #92 published
 * `src/__tests__/reporting-missing-graphs.test.ts` and a comment in
 * `src/reporting.ts` carrying them to the default branch of a public
 * repository. A reviewer caught it; no scanner did.
 *
 * The reason no scanner did is worth recording: the pre-commit hook and the
 * mirror scan both look for CREDENTIAL shapes — token prefixes, private-key
 * blocks, password assignments. A disk serial is none of those. It is not a
 * secret, so every secret gate correctly ignored it, and "correctly ignored"
 * is indistinguishable from "checked and cleared" in a green run.
 *
 * So this is the gate for the class the credential gates do not cover:
 * identifying hardware belonging to the operator's actual machines.
 *
 * ⚠ It cannot tell a real serial from an invented one — nothing can. It
 * enforces a CONVENTION instead: every serial written in this repo must be
 * obviously fake, so that a real one is visibly out of place rather than
 * plausibly deliberate. That is the only form this check can take that a
 * future reader can actually apply.
 */

const ALLOWED = /^(FAKE|<)/;

/**
 * ⚠ Assembled from pieces deliberately. Written as a literal, this pattern
 * would contain the very text it searches for, so the scan would flag its own
 * source — and the obvious repair, exempting this file, is the one repair that
 * must not be made: the gate's own file would become the one place a real
 * serial could hide. No exemption exists anywhere in this check.
 */
const SERIAL = new RegExp("Serial" + ":\\s*([^\\s\"'`|,)\\]}]+)", "g");

function textFilesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...textFilesUnder(full));
    } else if (/\.(ts|js|mjs|json|md)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

function offenders(files: string[]): Array<{ file: string; value: string }> {
  const found: Array<{ file: string; value: string }> = [];
  for (const file of files) {
    const body = readFileSync(file, "utf8");
    for (const m of body.matchAll(SERIAL)) {
      if (!ALLOWED.test(m[1])) found.push({ file, value: m[1] });
    }
  }
  return found;
}

const srcRoot = new URL("../../src", import.meta.url).pathname;

describe("no real hardware identifiers in a public repo", () => {
  it("every serial value under src/ is an obvious placeholder", () => {
    const bad = offenders(textFilesUnder(srcRoot));
    expect(
      bad,
      `Serial values under src/ must start with FAKE (or be a <placeholder>). Found: ${bad
        .map((b) => `${b.file.replace(srcRoot, "src")} -> ${b.value}`)
        .join(", ")}`,
    ).toEqual([]);
  });

  it("the scan actually reaches the fixtures it is meant to police", () => {
    // POSITIVE CONTROL. An empty offender list is also what a scan over zero
    // files returns, and that reads as a pass. Assert the corpus is populated
    // and that it contains the FAKE serials the fixtures deliberately use —
    // otherwise this gate could go green by never looking at anything, which
    // is the exact failure mode it was written in response to.
    const files = textFilesUnder(srcRoot);
    expect(files.length).toBeGreaterThan(20);
    const serials = files
      .flatMap((f) => [...readFileSync(f, "utf8").matchAll(SERIAL)])
      .map((m) => m[1]);
    expect(serials.length).toBeGreaterThan(0);
    expect(serials.some((s) => s.startsWith("FAKE"))).toBe(true);
  });

  it("the pattern would catch a real-looking serial", () => {
    // MUTATION CONTROL, in-test: prove the regex discriminates rather than
    // trusting that it does because the suite is green.
    // Assembled, for the same reason the pattern is: a real-looking serial
    // written as a literal here would be a real-looking serial committed here.
    const sample = `const x = "sda | Type: HDD | Model: AB1234CD-5E | ${"Serial"}: WXYZ0987";`;
    const hits = [...sample.matchAll(SERIAL)].map((m) => m[1]).filter((v) => !ALLOWED.test(v));
    expect(hits).toEqual(["WXYZ0987"]);
  });

  it("covers the rest of the tracked tree too, not only src/", () => {
    // The harm is identical wherever the value lands, and docs are where
    // people paste real output. Scoped to tracked files so a scratch file
    // cannot fail someone's run.
    const tracked = execFileSync("git", ["ls-files", "-z"], {
      cwd: new URL("../..", import.meta.url).pathname,
      encoding: "utf8",
    })
      .split("\0")
      .filter((f) => /\.(ts|js|mjs|json|md|ya?ml)$/.test(f))
      .map((f) => join(new URL("../..", import.meta.url).pathname, f));
    const bad = offenders(tracked);
    expect(
      bad,
      `Serial values in tracked files must start with FAKE. Found: ${bad
        .map((b) => `${b.file} -> ${b.value}`)
        .join(", ")}`,
    ).toEqual([]);
  });
});
