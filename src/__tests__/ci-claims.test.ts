import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel: string) => readFileSync(resolve(REPO, rel), "utf8");

/**
 * Gates the claims our docs make ABOUT CI.
 *
 * `COMPARISON.md` exists so a reader can audit this project's rigor, and it
 * asserted that CI runs `tsc --noEmit` and `npm audit` on every push. As of
 * 2026-09-25 it ran neither: the workflow was `npm ci`, `npm run build`,
 * `npm test`. Meanwhile `CLAUDE.md` asserted "npm audit reports 0
 * vulnerabilities" while the real count was 16, including 2 critical and a
 * high on `ws` — the WebSocket transport under every TrueNAS call.
 *
 * Both are the same failure: a sentence describing a gate that did not exist.
 * The fix is the workflow steps; this file is what stops the sentence and the
 * workflow drifting apart again. It re-derives from `ci.yml` rather than
 * restating what we believe is in it.
 */
describe("Documented CI behaviour matches ci.yml", () => {
  const ci = read(".github/workflows/ci.yml");

  it.each([
    ["npm test", "the test suite"],
    ["npm run type-check", "tsc --noEmit, claimed by COMPARISON.md"],
    ["npm audit", "the dependency audit, claimed by COMPARISON.md and CLAUDE.md"],
  ])("ci.yml runs %s (%s)", (command) => {
    expect(ci).toContain(command);
  });

  it("the dependency audit is BLOCKING on the runtime tree, not advisory-only", () => {
    // An audit step that cannot fail is decoration. The blocking one must be
    // scoped to what actually ships (--omit=dev): gating on devDependency
    // advisories fails the build for a test-runner CVE that cannot reach
    // production, and a gate that cries wolf gets `continue-on-error` added.
    expect(ci).toMatch(/npm audit --omit=dev --audit-level=(high|moderate|low)/);
  });

  it("the blocking audit has not been quietly relaxed to critical-only", () => {
    // ⚠ Load-bearing. Dropping to `--audit-level=critical` would make the job
    // pass while silently ignoring the entire `high` class — which is where
    // the `ws` advisory that motivated this gate lives. If a genuinely
    // unreachable advisory blocks a release, add a dated `overrides` entry so
    // the exception stays visible, rather than widening the threshold.
    expect(ci).not.toMatch(/npm audit[^\n]*--audit-level=critical/);
  });

  it("CI is scheduled, so an advisory against unchanged code still surfaces", () => {
    // A push-triggered audit cannot see an advisory published after the last
    // commit. Most of this repo's risk arrives that way.
    expect(ci).toMatch(/schedule:\s*\n\s*(#[^\n]*\n\s*)*- cron:/);
  });


  it("the audit step is not neutered with continue-on-error", () => {
    // The step's own comment predicts this bypass. Asserting the command text
    // while leaving `continue-on-error: true` unguarded gates the wrong half:
    // the job would still run, still report, and never block anything.
    expect(ci).not.toMatch(/continue-on-error:\s*true/);
  });

  it("the ws transport pins maxFragments, so an 8.21 default cannot bite silently", () => {
    // ws 8.21 added a client-side maxFragments default of 16,384. Exceeding it
    // throws at the socket, which trips failAllPending and tears the
    // connection — surfacing as intermittent failures across every action
    // category, the hardest signature to attribute correctly.
    expect(read("src/client.ts")).toMatch(/maxFragments:\s*0/);
  });

  it("CLAUDE.md no longer asserts a vulnerability count of its own", () => {
    // The count belongs to the job, which re-derives it. A number here is a
    // recorded fact with nothing checking it — it was wrong by 16 last time.
    expect(read("CLAUDE.md")).not.toMatch(/npm audit.{0,40}\b0 vulnerabilities/i);
  });
});

/**
 * Gates the Renovate config.
 *
 * Renovate opened **zero** PRs on this repo between 2026-08-21 and 2026-09-25
 * because `renovate.json` extended a preset in a PRIVATE repo while this repo
 * is PUBLIC — the hosted app will not read one for the other. It halted "as a
 * precaution", which fails toward the reassuring answer: no PRs is
 * indistinguishable from nothing to update. Five weeks later the tree carried
 * 16 advisories.
 */
describe("Renovate config is self-contained", () => {
  const renovate = JSON.parse(read("renovate.json")) as { extends?: string[] };

  it("extends no preset from another repository", () => {
    // `github>owner/repo` or `local>owner/repo` re-introduces the exact
    // failure: a public repo cannot resolve a private org preset. Built-in
    // presets (`config:recommended`, `:semanticCommits`) are fine — they ship
    // with Renovate and need no repository access.
    const external = (renovate.extends ?? []).filter((p) => /^(github|gitlab|local)>/.test(p));
    expect(
      external,
      "renovate.json extends a preset from another repo; if that repo is private, " +
        "Renovate will silently stop opening PRs here (see issue #14)",
    ).toEqual([]);
  });

  it("still enables vulnerability alerts", () => {
    // Inlining the preset must not lose the one setting that matters most.
    expect((renovate as { vulnerabilityAlerts?: { enabled?: boolean } }).vulnerabilityAlerts?.enabled).toBe(true);
  });
});

/**
 * Gates the release workflow's version assertion.
 *
 * One release used to be able to publish three artifacts carrying two
 * different versions. Only the `docker` job derives its version stamp from
 * the release tag; `npm-tarball` names the tarball from `package.json`, and
 * `binary` falls back to `package.json` because nothing passes it a
 * `BUILD_VERSION`. So v1.4.2 shipped an asset literally named
 * `sr-truenas-mcp-1.4.0.tgz` while the image correctly reported `1.4.2`.
 *
 * ⚠ Note which half was fine: the DEPLOYED artifact is the image, so
 * `system_mcp_version` was telling the truth the whole time. The drift was in
 * the release assets, not in production — the opposite of what the stale
 * manifest suggests at a glance.
 *
 * The assertion lives in the `test` job because all three publishing jobs
 * already declare `needs: test`, so a mismatch blocks every artifact instead
 * of publishing an inconsistent set. This test fails if that step is removed
 * or stops being gated.
 */
describe("release.yml asserts the manifest matches the release tag", () => {
  const release = read(".github/workflows/release.yml");

  it("carries the assertion step", () => {
    expect(release).toContain("Assert package.json version matches the release tag");
  });

  it("compares the tag to package.json and exits non-zero on mismatch", () => {
    // Re-derive the comparison rather than restate it: the step must read the
    // manifest, strip the tag's leading "v", and fail.
    expect(release).toMatch(/require\("\.\/package\.json"\)\.version/);
    expect(release).toMatch(/\$\{TAG#v\}/);
    expect(release).toMatch(/exit 1/);
  });

  it("takes the release tag from env, never interpolated into a run block", () => {
    // A `${{ }}` expansion is substituted into the shell SOURCE before bash
    // parses it, so a crafted tag name would execute as code. `"$TAG"` is only
    // ever a value.
    //
    // ⚠ Scoped to the whole workflow deliberately, not to the assertion step.
    // When this was raised, the step under review was one of FOUR jobs doing
    // it -- `binary` and `npm-tarball` interpolated the tag straight into a
    // `gh release upload`, and `docker` assigned it the same way. A test
    // covering only the new step would have passed with the pattern still
    // present three jobs away in the same file.
    const runBlocks = [...release.matchAll(/^ {8}run: \|\n((?: {10}.*\n|\n)+)/gm)];
    expect(runBlocks.length).toBeGreaterThanOrEqual(4);
    const interpolated = runBlocks
      .flatMap((m) => m[1].split("\n"))
      .filter((line) => line.includes("${{") && !line.includes("env."))
      .map((line) => line.trim());
    // `${{ env.REGISTRY }}` is a workflow-level literal, not external input,
    // so it is excluded; anything carrying event or input data is not.
    expect(interpolated).toEqual([]);
    expect(release).not.toMatch(/TAG="\$\{\{/);
  });

  it("sits in a job every publishing job depends on", () => {
    // If the assertion were in its own ungated job, a mismatch would warn
    // while the artifacts published anyway.
    const jobs = release.slice(release.indexOf("\njobs:"));
    const testJob = jobs.slice(jobs.indexOf("\n  test:"), jobs.indexOf("\n  binary:"));
    expect(testJob).toContain("Assert package.json version matches the release tag");
    for (const job of ["binary", "docker", "npm-tarball"]) {
      const start = jobs.indexOf(`\n  ${job}:`);
      expect(start, `${job} job must exist`).toBeGreaterThan(-1);
      expect(jobs.slice(start, start + 200)).toContain("needs: test");
    }
  });
});

/**
 * Gates the Node major across every place that names one.
 *
 * Node 20 went EOL in April 2026 and four releases shipped on it, because the
 * runtime is named in five files that nothing compared: two workflows, the
 * Dockerfile, the pkg target in `package.json`, and the esbuild target in
 * `scripts/build-bundle.mjs`. Renovate's #48 could move the workflows alone,
 * leaving CI testing a runtime the product does not ship — green the whole
 * way, because no single file was wrong.
 *
 * This re-derives the major from each file rather than asserting a number, so
 * the next bump either moves all of them or fails here by name. It is the same
 * shape as the doc-sync gate: the check is that the sources agree, not that
 * they equal something written down.
 *
 * ⚠ `engines` is deliberately NOT part of this set. It governs the npm
 * package, whose `dist/*.js` is emitted by `tsc` at `target: ES2022`; only the
 * bundle and the binary carry Node 26 syntax. Different artifacts, different
 * floors — folding `engines` in here would force them to move together and
 * narrow the npm package's support range for no reason.
 */
describe("Every artifact names the same Node major", () => {
  // Each entry yields the majors its file names. A source that matches
  // nothing returns [], which the emptiness assertion below reports as a
  // broken parser rather than letting the comparison pass over no data.
  const sources: Array<[string, () => string[]]> = [
    [".github/workflows/ci.yml", () =>
      [...read(".github/workflows/ci.yml").matchAll(/^\s*node-version:\s*(\d+)/gm)].map((m) => m[1])],
    [".github/workflows/release.yml", () =>
      [...read(".github/workflows/release.yml").matchAll(/^\s*node-version:\s*(\d+)/gm)].map((m) => m[1])],
    ["Dockerfile", () =>
      [...read("Dockerfile").matchAll(/^FROM node:(\d+)-alpine/gm)].map((m) => m[1])],
    ["package.json (pkg target)", () =>
      [...read("package.json").matchAll(/--target node(\d+)-/g)].map((m) => m[1])],
    ["scripts/build-bundle.mjs (esbuild target)", () =>
      [...read("scripts/build-bundle.mjs").matchAll(/target:\s*"node(\d+)"/g)].map((m) => m[1])],
  ];

  it.each(sources)("%s names at least one Node major", (_name, majors) => {
    // Guards the regexes themselves. Without this, a rename that breaks every
    // pattern leaves five empty arrays that agree perfectly.
    expect(majors()).not.toEqual([]);
  });

  it("all five sources agree on one major", () => {
    const found = Object.fromEntries(sources.map(([name, get]) => [name, [...new Set(get())]]));
    const distinct = [...new Set(Object.values(found).flat())];
    expect(distinct, `Node majors disagree: ${JSON.stringify(found)}`).toHaveLength(1);
  });

  it("the docs claim the Node major the Dockerfile actually ships", () => {
    const shipped = [...new Set(
      [...read("Dockerfile").matchAll(/^FROM node:(\d+)-alpine/gm)].map((m) => m[1]),
    )];
    expect(shipped).toHaveLength(1);

    // `Node.js 18+` is the npm package's floor (engines), a different claim
    // about a different artifact — so only bare, unsuffixed majors count.
    // ⚠ The `\b` is load-bearing. Without it the engine backtracks to a
    // single digit — `Node.js 18+` matched as major "1", whose next character
    // is "8" rather than "+", so the lookahead let it through. The first
    // version of this test failed exactly that way, which is the argument for
    // writing the gate before trusting the pattern.
    const claims: Array<[string, string]> = [];
    for (const f of ["CLAUDE.md", "COMPARISON.md", "docs/INSTALL.md"]) {
      for (const m of read(f).matchAll(/Node\.js (\d+)\b(?!\s*\+)/g)) {
        claims.push([f, m[1]]);
      }
    }
    expect(claims.length, "no doc states the embedded Node version").toBeGreaterThan(0);
    for (const [file, major] of claims) {
      expect(major, `${file} claims Node.js ${major}, image ships ${shipped[0]}`).toBe(shipped[0]);
    }
  });

  it("the base image is pinned by digest, not a floating tag", () => {
    // A tag can be repointed under us; the actions in these workflows are
    // pinned to commit SHAs for the same reason. The readable tag stays
    // beside the digest so a reader can see which release it claims to be.
    const froms = [...read("Dockerfile").matchAll(/^FROM (\S+)/gm)].map((m) => m[1]);
    expect(froms.length).toBeGreaterThan(0);
    for (const ref of froms) {
      expect(ref, `unpinned base image: ${ref}`).toMatch(/^node:\d+-alpine@sha256:[0-9a-f]{64}$/);
    }
  });
});

/**
 * Gates the claim `scripts/arc-capture.mjs` and `docs/TROUBLESHOOTING.md` both
 * make about that script: that it is read-only *by construction*.
 *
 * A comment saying "this tool only reads" is a recorded fact with nothing
 * checking it, and the script is a hand-run diagnostic — nobody reviews it on
 * the way past, which is exactly when a convenient `pool.snapshot.delete` gets
 * added to make a capture tidier. These tests re-derive the property from the
 * script rather than restating it:
 *
 *   - every method it may call is on a list of reads, enumerated HERE so a new
 *     entry in the script has to be matched by a deliberate edit in a test
 *     file, and
 *   - nothing reaches the client except through the one wrapper that enforces
 *     the list.
 */
describe("arc-capture is read-only by construction", () => {
  const script = read("scripts/arc-capture.mjs");

  /** Methods a diagnostic capture may legitimately need. Reads only. */
  const PERMITTED_READS = new Set([
    "system.info",
    "reporting.netdata_graphs",
    "reporting.get_data",
    "core.get_jobs",
    "audit.query",
  ]);

  it("declares an ALLOWED_METHODS set holding nothing but reads", () => {
    const block = script.match(/const ALLOWED_METHODS = new Set\(\[([\s\S]*?)\]\)/);
    expect(block, "ALLOWED_METHODS not found — was the wrapper removed?").not.toBeNull();
    const methods = [...block![1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    // A domain-specific impossibility: the script cannot work with no methods,
    // so an empty match is a broken test, not a passing one.
    expect(methods.length).toBeGreaterThan(0);
    for (const method of methods) {
      expect(PERMITTED_READS.has(method), `arc-capture may call ${method}, which is not a known read`).toBe(true);
    }
  });

  it("routes every middleware call through the read() wrapper", () => {
    // `client.call(` is permitted on exactly one line: inside read() itself.
    const direct = [...script.matchAll(/client\.call\(/g)];
    expect(direct.length, "a call bypasses read() — the allowlist is no longer the only path").toBe(1);
    const wrapper = script.match(/async function read\(method[\s\S]*?\n  \}/);
    expect(wrapper, "read() wrapper not found").not.toBeNull();
    expect(wrapper![0]).toContain("ALLOWED_METHODS.has(method)");
    expect(wrapper![0]).toContain("client.call(method, params)");
  });

  it("projects job records through the server's own allowlist rather than a copy", () => {
    // A raw core.get_jobs record carries `arguments` and `credentials`. The
    // server withholds them by allowlist; a bundle written to disk must use
    // the same one, not a second list that can drift from it.
    expect(script, "projectJob is not imported from the built server").toMatch(/dist", "tools", "jobs\.js"/);
    // The jobs leg must MAP through it. Importing it and then writing the raw
    // rows would satisfy a looser check and leak exactly the same fields.
    const jobsLeg = script.match(/read\("core\.get_jobs"[\s\S]{0,240}/);
    expect(jobsLeg, "the core.get_jobs call was not found").not.toBeNull();
    expect(jobsLeg![0], "core.get_jobs rows are not projected").toContain("projectJob(job)");
  });

  it("selects audit fields instead of redacting them", () => {
    // An unrestricted audit.query returns AUTHENTICATION rows with API keys in
    // plaintext. A selection is safe against fields a later release adds; a
    // redaction pass is not.
    const fields = script.match(/const AUDIT_FIELDS = \[([\s\S]*?)\]/);
    expect(fields, "AUDIT_FIELDS not found").not.toBeNull();
    const names = [...fields![1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      expect(/key|password|secret|token|credential/i.test(name), `AUDIT_FIELDS asks for ${name}`).toBe(false);
    }
    expect(script).toContain('"query-options": { select: AUDIT_FIELDS');
  });

  it("is documented as hand-run, and nothing in it schedules anything", () => {
    expect(read("docs/TROUBLESHOOTING.md")).toContain("scripts/arc-capture.mjs");
    expect(JSON.parse(read("package.json")).scripts["capture:arc"]).toContain("scripts/arc-capture.mjs");
    for (const forbidden of ["systemctl", "crontab", "systemd", "@reboot"]) {
      expect(script.includes(forbidden), `arc-capture mentions ${forbidden}`).toBe(false);
    }
  });
});
