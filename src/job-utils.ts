import type { TrueNASClient } from "./client.js";

/**
 * Helpers for middlewared `@job` methods, whose immediate return value is a job
 * id (number), not an outcome.
 */

/**
 * The sentence every action that starts an unawaited `@job` appends to its own
 * description, so **discovery** says the id is resolvable — not just the
 * payload returned after the call.
 *
 * ⚠ It lives here, in one place, referenced by all 24 call sites, rather than
 * being written out at each. Twenty-four copies of a sentence are twenty-four
 * things that drift, and the one in `job-utils.ts` would be the one nobody
 * updates. `job-wrapping.test.ts` asserts every such action carries it, by
 * scanning for `describeAsyncJob` rather than from a list — so a 25th async
 * action that forgets it fails rather than being silently undocumented.
 */
export const ASYNC_JOB_HINT =
  "Returns a job_id and does NOT wait for the work to finish. Resolve the outcome with job_get (category: system), which reports state, result and error; job_list recovers the id if it is lost.";

/**
 * Await a short-lived `@job` to completion so a FAILED/ABORTED job surfaces as
 * an error instead of the enqueue being reported as success. Use for jobs that
 * complete quickly (filesystem.setperm/chown/setacl). Non-numeric returns
 * (synchronous methods) pass through unchanged.
 */
export async function awaitJobResult(client: TrueNASClient, raw: unknown): Promise<unknown> {
  if (typeof raw !== "number") return raw;
  const job = await client.waitForJob(raw);
  return job.result ?? { job_id: raw, state: job.state };
}

/**
 * Describe a long-running `@job` that was started but deliberately NOT awaited
 * (replication/cloud sync/backup runs, disk wipe, pool scrub, update apply) —
 * awaiting could block the MCP call for minutes-to-hours. Returns a structured
 * descriptor instead of a bare job-id number so the caller understands the work
 * is asynchronous and that `job_get` resolves it. Non-numeric returns pass
 * through unchanged.
 */
export function describeAsyncJob(raw: unknown): unknown {
  if (typeof raw !== "number") return raw;
  return {
    job_id: raw,
    state: "STARTED",
    note: "Long-running background job started; not awaited, so its outcome is not yet known. Resolve it with the job_get action (category: system) using this job_id; job_list finds the id again if it is lost.",
  };
}
