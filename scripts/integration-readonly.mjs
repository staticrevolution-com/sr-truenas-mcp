#!/usr/bin/env node
/**
 * Read-only integration check against a real TrueNAS.
 *
 * Run by `.github/workflows/integration-readonly.yml` on manual dispatch, and
 * runnable by hand. It speaks MCP over stdio to the built server, exactly as a
 * client would, and exercises tier-3 reads only.
 *
 * 🔑 **Three properties, and each one is deliberate.**
 *
 * 1. **It cannot write, and not because it promises not to.** The server is
 *    started with `TRUENAS_READ_ONLY=1`, so tiers 0, 1 and 2 are never
 *    registered — a destructive action is absent from the process rather than
 *    merely unused by this script. The check asserts that absence, so a
 *    regression in the flag fails the job instead of silently handing a CI run
 *    the full write surface. Pair it with a READONLY_ADMIN API key and nothing
 *    about this job can change the system even if the script is wrong.
 *
 * 2. **It prints no response bodies.** This repository is public and so are
 *    its Actions logs. A TrueNAS read returns dataset names, share paths, disk
 *    serials, user names — the operator's infrastructure, in a log anyone can
 *    read. So the output is: action name, pass/fail, and a size or count.
 *    ⚠ If you add an assertion here, assert on a SHAPE, never by printing the
 *    value you are asserting about.
 *
 * 3. **It fails on a silent empty.** A read that returns zero rows where the
 *    population is known non-empty is a defect report, not a pass — a filter
 *    that quietly returns `[]` is exactly the class of bug this repo has
 *    shipped before, and no error handling catches it because the call
 *    succeeded.
 */

import { spawn } from "node:child_process";

const SERVER = "dist/cli.js";

/** Minimal stdio MCP client: enough to initialize and call one tool. */
class Client {
  constructor(env) {
    this.child = spawn("node", [SERVER], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.buf = "";
    this.pending = new Map();
    this.nextId = 1;
    this.stderr = "";
    this.child.stderr.on("data", (d) => (this.stderr += d.toString()));
    this.child.stdout.on("data", (d) => {
      this.buf += d.toString();
      let i;
      while ((i = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        const resolve = this.pending.get(msg.id);
        if (resolve) {
          this.pending.delete(msg.id);
          resolve(msg);
        }
      }
    });
  }

  send(method, params) {
    const id = this.nextId++;
    const wait = new Promise((resolve, reject) => {
      this.pending.set(id, resolve);
      setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 60_000);
    });
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return wait;
  }

  notify(method) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
  }

  async call(args) {
    const res = await this.send("tools/call", { name: "truenas", arguments: args });
    if (res.error) throw new Error(`transport error: ${res.error.message}`);
    const text = (res.result?.content ?? []).map((c) => c.text).join("\n");
    // ⚠ `structuredContent` is forwarded deliberately. It was dropped here,
    // which made every machine-readable marker the server sets invisible to
    // this script — so the only thing left to branch on was the prose, and
    // the caller below duly matched a regex against it.
    return {
      text,
      isError: res.result?.isError === true,
      structuredContent: res.result?.structuredContent,
    };
  }

  close() {
    this.child.kill();
  }
}

/**
 * Tier-3 reads to exercise, with a shape assertion for each.
 *
 * `expectNonEmpty` means "a system with any pool at all must answer this with
 * rows". Where that cannot be assumed of an arbitrary test system, it is false
 * and only the call's success is checked.
 */
const READS = [
  { action: "system_version", category: "system", expectNonEmpty: true },
  { action: "system_info", category: "system", expectNonEmpty: true },
  { action: "pool_list", category: "storage", expectNonEmpty: true },
  { action: "disk_list", category: "disk", expectNonEmpty: true },
  { action: "dataset_list", category: "storage", expectNonEmpty: true },
  { action: "snapshot_list", category: "storage", expectNonEmpty: false },
  { action: "service_list", category: "system", expectNonEmpty: true },
  { action: "user_list", category: "account", expectNonEmpty: true },
  { action: "group_list", category: "account", expectNonEmpty: true },
  { action: "alert_list", category: "alert", expectNonEmpty: false },
  { action: "smb_share_list", category: "sharing", expectNonEmpty: false },
  { action: "nfs_share_list", category: "sharing", expectNonEmpty: false },
  { action: "reporting_graphs", category: "reporting", expectNonEmpty: true },
  { action: "job_list", category: "system", expectNonEmpty: false },
  { action: "app_list", category: "app", expectNonEmpty: false },
  { action: "vm_list", category: "vm", expectNonEmpty: false },
  { action: "bootenv_list", category: "update", expectNonEmpty: true },
  { action: "network_interface_list", category: "network", expectNonEmpty: true },
];

/** Actions that MUST be absent, proving the read-only fence is up. */
const MUST_BE_ABSENT = ["dataset_delete", "pool_export", "disk_wipe", "snapshot_delete"];

/**
 * Is this response an error, judged by its top-level shape?
 *
 * Deliberately narrow: `{ "error": ... }` at the top level, or a plain-text
 * body starting `Error:`. Anything else — including an `error` field nested
 * inside a row — is data.
 */
function errorShaped(text) {
  if (/^Error:/.test(text.trim())) return true;
  try {
    const parsed = JSON.parse(text);
    return (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof parsed.error === "string"
    );
  } catch {
    // Not JSON. A refusal or a warning is text, and the gate assertions above
    // cover those; a bare non-JSON body here is not treated as an error.
    return false;
  }
}

const results = [];
let failures = 0;

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name.padEnd(28)} ${detail}`);
}

async function main() {
  const url = process.env.TRUENAS_URL;
  const key = process.env.TRUENAS_API_KEY;
  if (!url || !key) {
    console.error("TRUENAS_URL and TRUENAS_API_KEY are required.");
    process.exit(2);
  }

  const client = new Client({
    TRUENAS_READ_ONLY: "1",
    // Preflight ON: if the box is unreachable, fail at startup with a clear
    // message rather than 18 confusing per-action failures.
    TRUENAS_SKIP_PREFLIGHT: "0",
    TRUENAS_LOG_LEVEL: "error",
  });

  const init = await client.send("initialize", {
    protocolVersion: "2025-06-18",
    // No elicitation: this is an unattended runner, and advertising a
    // capability no human can answer is how a CI job hangs.
    capabilities: {},
    clientInfo: { name: "sr-truenas-mcp-integration", version: "1" },
  });
  if (init.error) throw new Error(`initialize failed: ${JSON.stringify(init.error)}`);
  client.notify("notifications/initialized");

  // The fence, asserted before anything else runs.
  const listing = await client.call({});
  record(
    "read-only mode active",
    /READ-ONLY MODE is active/.test(listing.text),
    "the category listing announces it",
  );

  for (const name of MUST_BE_ABSENT) {
    const res = await client.call({ category: "storage", action: name, params: {} });
    // 🔑 Keyed on the refusal CODE, not on the message text, for the same
    // reason the response-cap check is: a regex reads prose the server is free
    // to reword, so it is a check that can silently stop firing — and this one
    // guards the read-only FENCE, which is the last assertion anybody wants
    // quietly passing. `read_only_withheld` is distinct from `unknown_action`
    // by design, so this also proves the fence refuses as *withheld* rather
    // than letting the action look unsupported.
    const withheld = res.structuredContent?.code === "read_only_withheld";
    record(
      `${name} withheld`,
      withheld,
      withheld
        ? "refused as withheld"
        : `REACHABLE OR MISREPORTED — fence is down, or code was ${res.structuredContent?.code ?? "absent"}`,
    );
  }

  for (const { action, category, expectNonEmpty } of READS) {
    try {
      const res = await client.call({ category, action, params: {} });
      const bytes = Buffer.byteLength(res.text, "utf8");

      // ⚠ THE WITHHOLD CHECK MUST PRECEDE THE ERROR CHECK, and that ordering
      // is the whole content of this block.
      //
      // A response the server withheld for being over its size cap is a
      // correct answer, not a failure — and `dataset_list` on a real system
      // is megabytes, so this is the expected path there rather than an edge
      // case. Recorded distinctly so the run says which it was.
      //
      // It now also carries `isError: true` (correctly — the caller got no
      // data), so an error check placed first swallows it: measured against
      // the live box on 2026-12-12, `dataset_list` at 3,272,333 bytes and
      // `snapshot_list` at 2,293,129 bytes both flipped from a labelled PASS
      // to `FAIL error: RESPONSE WITHHELD`, taking the run from 23/23 to
      // 21/23 and exit 1. Nothing about the NAS or the key had changed.
      //
      // 🔑 Keyed on `structuredContent.code`, NOT on the message text. The
      // regex this replaces would have kept working, and that is the problem:
      // it reads prose the server is free to reword, so it is a check that
      // can silently stop firing. Reading the marker makes this block a gate
      // on the marker itself — if the code regresses, these two go red.
      const withheld =
        res.structuredContent && res.structuredContent.code === "response_withheld"
          ? res.structuredContent
          : undefined;
      if (withheld) {
        record(
          action,
          true,
          `withheld by the response cap (${withheld.bytes} bytes against a ${withheld.limit}-byte cap)`,
        );
        continue;
      }

      // ⚠ Error detection is on the TOP-LEVEL shape, not on the substring
      // `"error":` anywhere in the body. Measured: `job_list` legitimately
      // returns an `error` field PER JOB — it is where a failed job's message
      // lives — so a substring check reported a healthy read as a failure. A
      // check that fires on correct output is worse than no check, because
      // the first thing anyone does with it is stop reading it.
      if (res.isError || errorShaped(res.text)) {
        // First line only, 200 characters at most: a middleware error can
        // quote the request arguments that caused it.
        record(action, false, `error: ${res.text.split("\n")[0].slice(0, 200)}`);
        continue;
      }
      if (expectNonEmpty) {
        // A successful call returning nothing is a defect report here. Both
        // shapes count as empty: `[]`, and a JSON object whose only rows key
        // is an empty array.
        const empty = /^\s*\[\s*\]\s*$/.test(res.text) || /"count":\s*0\b/.test(res.text);
        record(action, !empty, empty ? "EMPTY on a system known to have rows" : `ok, ${bytes} bytes`);
      } else {
        record(action, true, `ok, ${bytes} bytes`);
      }
    } catch (err) {
      record(action, false, `threw: ${String(err.message).slice(0, 200)}`);
    }
  }

  client.close();

  const summary = [
    "",
    `${results.length - failures}/${results.length} checks passed.`,
    "",
    "⚠ No response bodies are printed: this repository and its Actions logs are",
    "public, and a TrueNAS read returns dataset names, share paths, disk serials",
    "and user names.",
  ].join("\n");
  console.log(summary);

  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFileSync } = await import("node:fs");
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      [
        "### Read-only integration check",
        "",
        "| Check | Result | Detail |",
        "|---|---|---|",
        ...results.map((r) => `| \`${r.name}\` | ${r.ok ? "✅" : "❌"} | ${r.detail} |`),
        "",
        `**${results.length - failures}/${results.length} passed.**`,
        "",
        "Response bodies are deliberately not shown — these logs are public.",
      ].join("\n") + "\n",
    );
  }

  process.exit(failures > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(`integration check failed to run: ${err.message}`);
  process.exit(1);
});
