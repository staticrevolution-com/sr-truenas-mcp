import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

/**
 * THIS REPO IS PUBLIC. No real hardware identifier belongs in it.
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
 * It cannot tell a real serial from an invented one — nothing can. It
 * enforces a CONVENTION instead: every serial written in this repo must be
 * obviously fake, so that a real one is visibly out of place rather than
 * plausibly deliberate. That is the only form this check can take that a
 * future reader can actually apply.
 *
 * WIDENED, BECAUSE THE FIRST VERSION OF THIS GATE WAS TOO NARROW AND I
 * WROTE IT. It matched `Serial:` case-sensitively, having been derived from
 * the one form in front of me at the time — the composite
 * identifier string `sda | ... | Serial: <value>`. The other form the same
 * value takes in this codebase is a lowercase JavaScript property,
 * `serial: "<value>"`, and a real disk serial was sitting in that form, in
 * the file next door, while this gate reported the whole tracked tree clean.
 *
 * The first draft of THIS paragraph quoted both real values to illustrate
 * the point, and the widened gate immediately failed on its own file. Kept as
 * a note because it is the cheapest possible demonstration that the no-self-
 * exemption rule below is load-bearing: with an exemption, that would have
 * shipped.
 *
 * That is the recorded failure mode of a rule earning its scope from the case
 * that generated it — committed inside the gate written to prevent exactly
 * this class, one task later. It also failed in the reassuring direction: the
 * positive control used the FAKE values I had just written, which are the
 * values I already knew about. A control built only from what you know cannot
 * find what you do not.
 */

const ALLOWED = /^(FAKE|<)/;

/**
 * Assembled from pieces deliberately. Written as a literal, this pattern
 * would contain the very text it searches for, so the scan would flag its own
 * source — and the obvious repair, exempting this file, is the one repair that
 * must not be made: the gate's own file would become the one place a real
 * serial could hide. No exemption exists anywhere in this check.
 */
const SERIAL = new RegExp(
  // Leading char class, not a literal, so the pattern does not match its own
  // source — the gate's own file must not need an exemption (see below).
  // Covers: `Serial: X` in prose/composite strings, `serial: "X"` as a JS
  // property, and `"serial": "X"` as JSON.
  "[Ss]" + "erial\"?\\s*:\\s*[\"']?([^\\s\"'`|,)\\]}]+)",
  "g",
);

/**
 * Values confirmed LIVE against the box on 2026-12-12 and since removed.
 *
 * Stored as SHA-256, not as the values. A denylist of real identifiers in a
 * public repo would carry the very things it exists to remove — the gate would
 * become the leak. Hashing keeps the check working without storing them.
 *
 * Labelled honestly: this is a DENYLIST OF TWO KNOWN VALUES, not a general
 * rule. It catches reintroduction of these specific ones and nothing else. A
 * numeric pool guid cannot carry a `FAKE` prefix, so there is no convention to
 * enforce for it, and pretending otherwise would be the kind of gate that
 * reads stronger than it is.
 */
const KNOWN_REAL_SHA256 = new Set([
  "405d95f67655b76d3060d7ca543e1734bfaa27013c2706ec51ba11179829d2a7",
  "8b45d3e38c4cc21b4769a2a7698484dd896b673020d0ccc9ea9963a433ac6bbe",
]);

/** Every identifier-shaped literal in a file, for the denylist check. */
const TOKENS = /[A-Za-z0-9][A-Za-z0-9_-]{7,}/g;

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

/** Tracked text files, absolute. Scoped to tracked so a scratch file cannot fail a run. */
function trackedTextFiles(): string[] {
  const root = new URL("../..", import.meta.url).pathname;
  return execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter((f) => /\.(ts|js|mjs|json|md|ya?ml)$/.test(f))
    .map((f) => join(root, f));
}

/**
 * Serial-SHAPED: at least one letter AND at least one digit.
 *
 * Needed once the pattern went case-insensitive. `serial` then also matches
 * inside ordinary code — `row.serial : null` from a ternary, and
 * `${String(facts.disk_serial)}` from a template — and a gate that fires on
 * `null` every run is a gate someone deletes. Every real serial and every
 * FAKE fixture here mixes letters and digits, so this costs no coverage.
 */
const serialShaped = (v: string): boolean => /[A-Za-z]/.test(v) && /[0-9]/.test(v);

/**
 * Read a tracked file, reporting a missing one as missing.
 *
 * `git ls-files` lists what is TRACKED, which is not the same as what is on
 * disk: a tracked file deleted or renamed in the working tree is still
 * listed. Reading it threw ENOENT out of the middle of the scan, and the
 * failure surfaced as this gate's own message — that no value confirmed live
 * against the box is present, by hash — which points nowhere near a missing
 * file. The scan is a secret gate, so it must not pass over a file it could
 * not read either; it says which file, and that this is not a finding.
 */
function readTracked(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EISDIR") {
      throw new Error(
        `${file} is tracked by git but could not be read (${code}). This is a ` +
          `working-tree problem, not a hardware-identifier finding: the file ` +
          `was deleted, renamed or replaced without git being told. Restore ` +
          `it or stage the removal, then re-run.`,
      );
    }
    throw err;
  }
}

function offenders(files: string[]): Array<{ file: string; value: string }> {
  const found: Array<{ file: string; value: string }> = [];
  for (const file of files) {
    const body = readTracked(file);
    for (const m of body.matchAll(SERIAL)) {
      if (!ALLOWED.test(m[1]) && serialShaped(m[1])) found.push({ file, value: m[1] });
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
      .flatMap((f) => [...readTracked(f).matchAll(SERIAL)])
      .map((m) => m[1]);
    expect(serials.length).toBeGreaterThan(0);
    expect(serials.some((s) => s.startsWith("FAKE"))).toBe(true);
  });

  it("no value confirmed live against the box is present, by hash", () => {
    const sha = (v: string) => createHash("sha256").update(v).digest("hex");
    const found: string[] = [];
    for (const file of trackedTextFiles()) {
      for (const m of readTracked(file).matchAll(TOKENS)) {
        if (KNOWN_REAL_SHA256.has(sha(m[0]))) found.push(file);
      }
    }
    expect(found).toEqual([]);
  });

  it("the hash denylist actually discriminates", () => {
    // POSITIVE CONTROL for the check above. Comparing hashes of nothing
    // returns no hits, which reads identically to a pass.
    const sha = (v: string) => createHash("sha256").update(v).digest("hex");
    expect(KNOWN_REAL_SHA256.size).toBe(2);
    // Not written here, in either form. Assembling a real identifier from
    // pieces to test a check that removes real identifiers would reintroduce
    // it. The hashes above are the only record, which is the point of them.
    expect(KNOWN_REAL_SHA256.has(sha("FAKESERIAL00001"))).toBe(false);
    expect(KNOWN_REAL_SHA256.has(sha("1111111111111111111"))).toBe(false);
  });

  it("the pattern catches the PROPERTY form, which the first version missed", () => {
    // The regression that matters. `serial: "X"` lowercase, with a quote
    // after the colon, matched nothing before this gate was widened.
    const forms = [
      `  ${"serial"}: "WXYZ0987",`,
      `  "${"serial"}": "WXYZ0987",`,
      `sda | Type: HDD | ${"Serial"}: WXYZ0987`,
    ];
    for (const f of forms) {
      const hits = [...f.matchAll(SERIAL)].map((m) => m[1]).filter((v) => !ALLOWED.test(v));
      expect(hits, `form not matched: ${f}`).toEqual(["WXYZ0987"]);
    }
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
