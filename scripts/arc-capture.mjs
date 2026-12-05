#!/usr/bin/env node
/**
 * arc-capture — watch ZFS ARC size and available memory, and when the ARC
 * starts filling, capture everything that would otherwise be gone by the time
 * anyone looks.
 *
 * ⚠ RUN IT BY HAND. It is not scheduled, it installs nothing, and it must not
 * be turned into a service, a timer or a cron job by this script or by anyone
 * reading it. It runs in the foreground, prints what it is doing, and stops on
 * Ctrl-C or after `--max-captures`. Deciding to run it unattended is an
 * operator's decision, not a tool's.
 *
 * ⚠ READ-ONLY BY CONSTRUCTION. Every middleware call goes through `read()`,
 * which refuses any method not in `ALLOWED_METHODS`. That list holds five
 * query methods and nothing else, so the script cannot write to the NAS even
 * if it is edited carelessly — a new method has to be added to the allowlist
 * deliberately, and the allowlist is the first thing a reviewer sees.
 *
 *
 * WHY THIS EXISTS
 *
 * A memory alert on a ZFS box is usually an ARC fill-and-dump: the ARC grows
 * to fill free memory, `MemAvailable` falls because it is not ARC-aware, an
 * alert fires, and then the ARC is evicted wholesale and everything looks fine
 * again. The "recovery" is the eviction.
 *
 * The hard part is that the two halves live on different timescales. The fill
 * is tens of minutes and is visible in netdata afterwards; the eviction is a
 * couple of seconds, and by the time a per-minute reporting series has
 * rolled up, it is one data point. Meanwhile the thing that *caused* the fill
 * — whatever read tens of gigabytes off the disks — leaves no trace at all
 * once the application logs holding it have rotated.
 *
 * So the capture is deliberately two-speed:
 *
 *   - a slow watch loop (default 15 s) that sees the ramp coming, and
 *   - a fast loop (default 2 s) that starts the moment a threshold trips, so
 *     the eviction itself is sampled rather than inferred.
 *
 * and the bundle it writes pairs the series with the things that are only
 * answerable *while the event is happening*: which jobs are running, what the
 * middleware is being asked to do, and what the disks and interfaces are
 * carrying. The point is to arrive with the evidence rather than with a
 * question.
 *
 *
 * WHAT IT CANNOT DO, STATED PLAINLY
 *
 *   - It cannot tell you which process read the data. Nothing on a TrueNAS
 *     box exposes per-process read accounting through the middleware, so a
 *     capture can establish that ~40 GB came off the disks and not off the
 *     network, and cannot name the reader. That gap is tracked in
 *     `plans/ROADMAP.md`; this script does not close it.
 *   - It cannot read `arcstats`. There is no middleware method for it and
 *     `filesystem_get` is fenced to `/mnt/`, so procfs is unreachable. What
 *     it has is netdata's `arcsize` graph, which is the size and not the
 *     breakdown (MFU/MRU, ghost lists, hit rate).
 *   - It is not a substitute for being there. If the event does not recur
 *     while it is running, it produces nothing, which is the honest outcome.
 *
 *
 * USAGE
 *
 *   npm run build                 # the script imports dist/client.js
 *   TRUENAS_URL=wss://host:444 TRUENAS_API_KEY=... \
 *     node scripts/arc-capture.mjs --out ./arc-captures
 *
 * Options (all optional):
 *   --out <dir>              where to write bundles (default ./arc-captures)
 *   --poll <seconds>         slow watch interval (default 15)
 *   --fast-poll <seconds>    interval once armed (default 2)
 *   --arc-threshold <GiB>    arm when ARC size exceeds this (default 30)
 *   --avail-floor <GiB>      arm when available memory falls below this (default 24)
 *   --fast-window <seconds>  how long to stay fast after arming (default 300)
 *   --max-captures <n>       stop after n bundles (default 3; 0 = unlimited)
 *   --dry-run                arm immediately and capture once, to prove the
 *                            plumbing works without waiting for an event
 *
 * Environment: `TRUENAS_URL` and `TRUENAS_API_KEY`, the same two variables the
 * server itself takes, plus `TRUENAS_VERIFY_SSL` (default `true`; set `false`
 * for a self-signed certificate). The key is read from the environment and is
 * never written to a bundle.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");

/**
 * The whole of this tool's authority over the NAS.
 *
 * ⚠ `audit.query` is on it because the middleware's own audit log is the only
 * record of what the middleware was asked to do during an event — and it is
 * the reason `AUDIT_FIELDS` below exists: an unrestricted `audit.query`
 * returns `AUTHENTICATION` rows carrying **API keys in plaintext**, so a
 * bundle built from unselected rows would be a credential file. Every audit
 * read here is field-selected, and the selection excludes anything
 * credential-shaped.
 */
const ALLOWED_METHODS = new Set([
  "system.info",
  "reporting.netdata_graphs",
  "reporting.get_data",
  "core.get_jobs",
  "audit.query",
]);

/**
 * The audit fields a capture keeps. A positive list, not a redaction pass:
 * redaction needs to know every dangerous field name a future TrueNAS release
 * might add, and a selection does not.
 */
const AUDIT_FIELDS = ["audit_id", "message_timestamp", "service", "event", "username", "success"];

const GIB = 1024 ** 3;

function parseArgs(argv) {
  const opts = {
    out: "./arc-captures",
    poll: 15,
    fastPoll: 2,
    arcThreshold: 30,
    availFloor: 24,
    fastWindow: 300,
    maxCaptures: 3,
    dryRun: false,
  };
  const numeric = {
    "--poll": "poll",
    "--fast-poll": "fastPoll",
    "--arc-threshold": "arcThreshold",
    "--avail-floor": "availFloor",
    "--fast-window": "fastWindow",
    "--max-captures": "maxCaptures",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--out") {
      opts.out = argv[++i];
    } else if (arg in numeric) {
      const raw = argv[++i];
      const value = Number(raw);
      if (!Number.isFinite(value) || value < 0) {
        throw new Error(`${arg} expects a non-negative number, got ${JSON.stringify(raw)}`);
      }
      opts[numeric[arg]] = value;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument ${JSON.stringify(arg)} — run with --help.`);
    }
  }
  if (opts.out === undefined) throw new Error("--out expects a directory");
  return opts;
}

function nowIso() {
  return new Date().toISOString();
}

function log(...parts) {
  process.stderr.write(`[${nowIso()}] ${parts.join(" ")}\n`);
}

/**
 * Pull the last point out of a `reporting.get_data` series.
 *
 * ⚠ An empty `data` array is NOT zero and must not be returned as one. A
 * reporting query whose identifier matched nothing comes back successfully
 * empty, and a watcher that read that as "the ARC is at 0 GiB" would arm on
 * every poll and capture nothing of interest. `null` here means unknown, and
 * the caller treats unknown as "do not arm".
 */
function lastPoint(series, columnIndex) {
  if (!series || !Array.isArray(series.data) || series.data.length === 0) return null;
  for (let i = series.data.length - 1; i >= 0; i--) {
    const row = series.data[i];
    if (!Array.isArray(row)) continue;
    const value = row[columnIndex];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return null;
}

function columnOf(series, wanted) {
  const legend = Array.isArray(series?.legend) ? series.legend : [];
  const idx = legend.findIndex((name) => String(name).toLowerCase() === wanted);
  // Column 0 of a netdata series is the timestamp, so a legend miss falls back
  // to 1 rather than to 0.
  return idx >= 0 ? idx : 1;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      "arc-capture — hand-run, read-only ARC fill-and-dump capture.\n" +
        "See the header of scripts/arc-capture.mjs for the full option list.\n",
    );
    return 0;
  }

  const url = process.env.TRUENAS_URL ?? process.env.TRUENAS_HOST;
  const apiKey = process.env.TRUENAS_API_KEY;
  if (!url || !apiKey) {
    process.stderr.write(
      "arc-capture: TRUENAS_URL and TRUENAS_API_KEY must both be set.\n" +
        "A READONLY_ADMIN key is enough for the reporting and job reads; the\n" +
        "audit read needs a privileged key and is skipped (recorded as such in\n" +
        "the bundle) when the middleware refuses it.\n",
    );
    return 2;
  }

  const { TrueNASClient } = await import(join(REPO, "dist", "client.js"));
  const { projectJob } = await import(join(REPO, "dist", "tools", "jobs.js"));
  const client = new TrueNASClient({
    baseUrl: url,
    apiKey,
    verifySsl: process.env.TRUENAS_VERIFY_SSL !== "false",
  });

  /** Every middleware call in this tool goes through here. */
  async function read(method, params = []) {
    if (!ALLOWED_METHODS.has(method)) {
      throw new Error(
        `arc-capture is read-only: ${method} is not in ALLOWED_METHODS. ` +
          "Add it deliberately, or do not call it.",
      );
    }
    return client.call(method, params);
  }

  const outDir = resolve(process.cwd(), opts.out);
  mkdirSync(outDir, { recursive: true });

  await client.connect();
  const info = await read("system.info");
  log(`connected — TrueNAS ${info?.version ?? "(version unavailable)"}`);
  log(
    `watching every ${opts.poll}s; arming at ARC > ${opts.arcThreshold} GiB ` +
      `or available < ${opts.availFloor} GiB; ${opts.fastPoll}s sampling for ` +
      `${opts.fastWindow}s once armed`,
  );
  log(`bundles → ${outDir}`);

  // A rolling trail of the slow samples, so a bundle carries the ramp that
  // preceded the trip and not only the moment it tripped. Sized to roughly an
  // hour of lead-in at the chosen interval, which comfortably covers the
  // ~25-minute fill this tool was written for.
  const trailLength = Math.max(60, Math.ceil(3600 / Math.max(opts.poll, 1)));
  const trail = [];

  let captures = 0;
  let stopping = false;
  process.on("SIGINT", () => {
    if (stopping) process.exit(130);
    stopping = true;
    log("SIGINT — finishing the current poll and exiting.");
  });

  const sleep = (seconds) => new Promise((done) => setTimeout(done, seconds * 1000));

  async function sample() {
    const [memory, arc] = await Promise.all([
      read("reporting.get_data", [[{ name: "memory" }], { unit: "HOUR", page: 1, aggregate: false }]),
      read("reporting.get_data", [[{ name: "arcsize" }], { unit: "HOUR", page: 1, aggregate: false }]),
    ]);
    const memSeries = Array.isArray(memory) ? memory[0] : undefined;
    const arcSeries = Array.isArray(arc) ? arc[0] : undefined;
    const availableBytes = lastPoint(memSeries, columnOf(memSeries, "available"));
    const arcBytes = lastPoint(arcSeries, columnOf(arcSeries, "arc_size"));
    return {
      at: nowIso(),
      arc_gib: arcBytes === null ? null : arcBytes / GIB,
      available_gib: availableBytes === null ? null : availableBytes / GIB,
    };
  }

  /**
   * Everything that is only answerable while the event is in progress. Each
   * leg records its own failure rather than aborting the bundle: a refused
   * audit read (a READONLY_ADMIN key is refused this one) should cost the
   * audit section, not the whole capture.
   */
  async function captureBundle(reason, fastSamples) {
    const sections = {};
    const legs = [
      ["graphs", () => read("reporting.netdata_graphs")],
      [
        "series_hour",
        () =>
          read("reporting.get_data", [
            [{ name: "memory" }, { name: "arcsize" }, { name: "cpu" }],
            { unit: "HOUR", page: 1, aggregate: true },
          ]),
      ],
      [
        "interfaces_hour",
        () => read("reporting.get_data", [[{ name: "interface" }], { unit: "HOUR", page: 1, aggregate: true }]),
      ],
      [
        // ⚠ Every job row goes through the server's OWN `projectJob`, imported
        // rather than reimplemented. A raw `core.get_jobs` record carries
        // `arguments` (a `user.create` job's password, verbatim),
        // `credentials` (the authenticating credential record), and tracebacks
        // that can embed either — measured present on 27.0.0-RC.1 in the
        // dry-run that wrote this comment. A bundle is a FILE, so writing raw
        // rows would be strictly worse than returning them over MCP.
        //
        // `select` is deliberately not used instead: `projectJob` also
        // withholds a job `result` that is a bare string, which no field
        // allowlist can protect — `pool.dataset.export_key` returns a dataset
        // encryption key as hex. One list, two consumers, and the consumer
        // that is a file does not get its own copy.
        "jobs",
        async () => {
          const raw = await read("core.get_jobs", [[], { order_by: ["-id"], limit: 40 }]);
          return (Array.isArray(raw) ? raw : [raw]).map((job) => projectJob(job));
        },
      ],
      [
        "audit",
        () =>
          // ⚠ The keys are HYPHENATED (`query-filters` / `query-options`), not
          // underscored. The underscored form is accepted as far as schema
          // dispatch and then rejected with `[EINVAL] data.query_filters:
          // Extra inputs are not permitted`, which reads like a bad filter
          // rather than a misspelled key. Measured on 27.0.0-RC.1.
          read("audit.query", [
            {
              "query-filters": [],
              "query-options": { select: AUDIT_FIELDS, order_by: ["-message_timestamp"], limit: 200 },
            },
          ]),
      ],
    ];
    for (const [name, call] of legs) {
      try {
        sections[name] = await call();
      } catch (err) {
        // The failure is data: "the audit log was unreadable" and "the audit
        // log was empty" are different findings, and a bundle that silently
        // omitted the section could not tell them apart.
        sections[name] = { error: String(err?.message ?? err) };
        log(`  ${name}: unavailable — ${err?.message ?? err}`);
      }
    }

    const bundle = {
      tool: "arc-capture",
      captured_at: nowIso(),
      reason,
      thresholds: {
        arc_gib: opts.arcThreshold,
        available_gib: opts.availFloor,
        poll_seconds: opts.poll,
        fast_poll_seconds: opts.fastPoll,
      },
      // ⚠ `TRUENAS_URL` is deliberately NOT recorded. A bundle is a file that
      // gets attached to an issue or pasted into a thread, and the host it
      // came from is the operator's to disclose.
      truenas_version: info?.version ?? null,
      slow_trail: trail.slice(),
      fast_samples: fastSamples,
      sections,
    };

    const stamp = bundle.captured_at.replace(/[:.]/g, "-");
    const path = join(outDir, `arc-capture-${stamp}.json`);
    writeFileSync(path, `${JSON.stringify(bundle, null, 2)}\n`, { mode: 0o600 });
    log(`captured → ${path}`);
    return path;
  }

  try {
    while (!stopping) {
      const point = await sample();
      trail.push(point);
      if (trail.length > trailLength) trail.shift();

      const arcTrip = point.arc_gib !== null && point.arc_gib > opts.arcThreshold;
      const availTrip = point.available_gib !== null && point.available_gib < opts.availFloor;
      const armed = opts.dryRun || arcTrip || availTrip;

      log(
        `arc=${point.arc_gib === null ? "?" : point.arc_gib.toFixed(2)} GiB  ` +
          `available=${point.available_gib === null ? "?" : point.available_gib.toFixed(2)} GiB` +
          (armed ? "  ← armed" : ""),
      );

      if (!armed) {
        await sleep(opts.poll);
        continue;
      }

      const reason = opts.dryRun
        ? "dry-run"
        : [arcTrip ? `arc>${opts.arcThreshold}GiB` : null, availTrip ? `available<${opts.availFloor}GiB` : null]
            .filter(Boolean)
            .join(" and ");

      // Sample fast through the window. The eviction is the part worth having
      // at this resolution — it is where a 40 GiB ARC becomes an 8 GiB one in
      // about two seconds, and at the slow interval it is a single point.
      const fastSamples = [];
      const until = Date.now() + opts.fastWindow * 1000;
      while (Date.now() < until && !stopping) {
        fastSamples.push(await sample());
        await sleep(opts.fastPoll);
      }

      await captureBundle(reason, fastSamples);
      captures++;
      if (opts.dryRun) break;
      if (opts.maxCaptures !== 0 && captures >= opts.maxCaptures) {
        log(`reached --max-captures ${opts.maxCaptures} — stopping.`);
        break;
      }
      await sleep(opts.poll);
    }
  } finally {
    client.close();
  }

  if (captures === 0) {
    log("no capture was triggered. Nothing happened while this was watching.");
  }
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`arc-capture: ${err?.stack ?? err}\n`);
    process.exit(1);
  },
);
