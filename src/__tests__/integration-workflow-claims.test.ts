import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel: string) => readFileSync(resolve(REPO, rel), "utf8");

/**
 * Gates the real-hardware integration job's own properties.
 *
 * ⚠ This job is the one piece of CI that holds a production credential and
 * talks to a live system, and it runs where nobody is watching. Every claim
 * made about it — manual only, read-only, skips cleanly, logs no response
 * bodies — is a claim about a YAML file that no test would otherwise read, in
 * a repository whose Actions logs are public. So each one is asserted here,
 * because the cost of it quietly becoming untrue is the operator's dataset
 * names in a public log, or a merge gate that writes to a NAS.
 */
describe("the read-only integration job stays read-only and manual", () => {
  const wf = read(".github/workflows/integration-readonly.yml");
  const script = read("scripts/integration-readonly.mjs");

  it("is manual dispatch only — no push, pull_request or schedule trigger", () => {
    // A pull_request trigger would expose the credential to a fork's code; a
    // schedule would run it unwatched; either would make it a merge gate, and
    // a merge blocked because a NAS was rebooting is a gate people route
    // around.
    expect(wf).toContain("workflow_dispatch:");
    expect(wf).not.toMatch(/^\s{2}push:/m);
    expect(wf).not.toMatch(/^\s{2}pull_request:/m);
    expect(wf).not.toMatch(/^\s{2}schedule:/m);
  });

  it("starts the server in read-only mode, and asserts the fence rather than assuming it", () => {
    expect(script).toContain('TRUENAS_READ_ONLY: "1"');
    expect(script).toContain("MUST_BE_ABSENT");
    for (const action of ["dataset_delete", "pool_export", "disk_wipe", "snapshot_delete"]) {
      expect(script).toContain(action);
    }
    // The assertion must be that the action is WITHHELD, not that calling it
    // happened to fail for some other reason.
    expect(script).toContain("READ-ONLY MODE");
    expect(script).toContain("fence is down");
  });

  it("names the READONLY_ADMIN pairing, so the credential is the second control", () => {
    // Read-only mode constrains the server, not the key it holds. Two
    // controls that fail in opposite directions; either alone leaves half the
    // hole open.
    expect(wf).toContain("READONLY_ADMIN");
    expect(wf).toContain("TRUENAS_API_KEY_READONLY");
  });

  it("skips cleanly — and PASSES — when the credential is absent", () => {
    // A red run for a missing optional secret trains people to ignore red
    // runs, which costs more than the check is worth.
    expect(wf).toContain("configured=false");
    expect(wf).toContain("nothing to check and this is a pass, not a failure");
    // The secret cannot be read in a job-level `if:`, so presence has to be
    // resolved in a step that sets an output.
    expect(wf).toContain("steps.gate.outputs.configured == 'true'");
  });

  it("every step after the gate is conditional on it", () => {
    const steps = wf.split(/\n      - /).slice(1);
    expect(steps.length).toBeGreaterThan(3);
    for (const step of steps) {
      const isGate = step.includes("id: gate");
      if (isGate) continue;
      expect(
        step.includes("steps.gate.outputs.configured == 'true'"),
        `a step is missing the gate condition: ${step.split("\n")[0]}`,
      ).toBe(true);
    }
  });

  it("logs no response bodies, and says why in the file", () => {
    // ⚠ The repository and its Actions logs are public; a TrueNAS read
    // returns dataset names, share paths, disk serials and user names.
    expect(script).toContain("No response bodies are printed");
    expect(wf).toContain("No response bodies are logged");
    // The error path is the one place a body could leak, so it is bounded.
    expect(script).toContain("slice(0, 200)");
  });

  it("requires a self-hosted runner and says why a hosted one cannot work", () => {
    expect(wf).toContain("runner_label");
    expect(wf).toContain("GitHub's\n          hosted runners cannot");
  });

  it("does not advertise elicitation, so it cannot hang waiting for a human", () => {
    expect(script).toContain("capabilities: {}");
    expect(script).toContain("unattended runner");
  });

  it("treats a successful-but-empty read as a defect, not a pass", () => {
    // No error handling catches this class: the call succeeded.
    expect(script).toContain("expectNonEmpty");
    expect(script).toContain("EMPTY on a system known to have rows");
  });

  it("judges errors by top-level shape, not by a substring anywhere in the body", () => {
    // Measured: `job_list` returns an `error` field PER JOB, so a substring
    // check reported a healthy read as a failure. A check that fires on
    // correct output gets ignored, and then so does the rest of the job.
    expect(script).toContain("function errorShaped");
    expect(script).toContain("typeof parsed.error === \"string\"");
  });

  it("accepts a capped response as a correct answer", () => {
    // `dataset_list` is megabytes on a real system, so with the response cap
    // in place this is the expected path there, not an edge case.
    expect(script).toContain("RESPONSE WITHHELD");
    expect(script).toContain("withheld by the response cap");
  });

  it("is not referenced by ci.yml, so it can never become a merge gate", () => {
    const ci = read(".github/workflows/ci.yml");
    expect(ci).not.toContain("integration-readonly");
  });
});
