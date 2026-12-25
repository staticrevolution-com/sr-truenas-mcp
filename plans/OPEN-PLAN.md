# Open plan — sr-truenas-mcp

Work in progress or intended next. Markers: `[ ]` open, `[~]` in progress,
`[x]` done, `[-]` dropped. One entry per line. Each marker is set from current
state — merged pull requests and what is on `master` — never from a plan file's
own status header.

- [ ] Observe the declined-approval path against a real TrueNAS. The `approval_declined` and `approval_declined_remembered` codes rest on unit tests and reasoning rather than observation, and there is no harmless probe — every confirm-gated action prompts whoever is on the other end of it. Worth doing because #87 shipped correct and inert where elicitation was unavailable, so nothing was ever recorded for its check to find.
- [ ] Expose the authenticated credential's own roles, so a read-only deployment can prove its premise rather than assert it. The read-only check in #76 verifies the server's fence (it runs with `TRUENAS_READ_ONLY=1`), never that the API key is a `READONLY_ADMIN` one — the two are meant to fail in opposite directions and only one is exercised. `auth.me` returns the roles; no action exposes it.
- [ ] #27 `filesystem_put` has no content validation, and it is the action people patch live configuration with.
- [ ] #29 `registry.ts` silently drops unknown parameters when validation succeeds — the root cause of two shipped defects.
- [ ] #30 Nine CRUD families still lack an `update` verb.
- [ ] #28 `npm run build:binary` hangs locally. The title overstates the release impact: v1.4.1, v1.4.2 and v1.4.3 all shipped the binary, its checksum and the SBOM; only v1.4.0 is missing them.
- [ ] Re-derive [`docs/TOOL-SURFACE-EVALUATION.md`](../docs/TOOL-SURFACE-EVALUATION.md)'s recommendation against what gateway RBAC can enforce today; its all-or-nothing premise predates per-argument constraints.
- [ ] The two deferred follow-ups from the 2026-06-12 field report: the TrueNAS 26.0 compatibility sweep, and a job-method audit across every handler.

## Done and dropped

- [x] Release v1.9.0 — the dataset fence plus the refusal-shape series (#99, #101, #102, #103), bundled because the series is one behavioural change and splitting it would ship two upgrade notes for it. Released on `4bca787`. The release is what makes the fence usable at all: CI builds the image on every push and never pushes it, so only a published release puts the fence in a pullable image or a downloadable binary.
- [x] An optional dataset fence, so a narrowly scoped instance can be handed to an automated caller. Merged as `c981861` (#104), with six review defects fixed in the same branch. Reviewing the design turned up a hole the rules as written had missed: the 12 MCP resources hold their own middleware calls and bypass `execute()` entirely, and the dataset resource is an unfiltered query over the whole box — so a fenced process now registers none.
- [x] A withheld over-cap response reported itself as a success, with no `isError`, which asserts the call delivered what was asked for. Merged in #99 (`fd68cb1`). Established while measuring it: the cap dates from 1.7.0 and is not new in 1.8.0 — what 1.8.0 changed is #90 taking a `snapshot_list` row from about 346 to about 910 bytes, so the rows fitting the cap fell from roughly 750 to roughly 280, breaking a paged caller sitting between those figures.
- [x] Decide which other no-data returns should carry `isError`. Eight paths in two families, landed as #102 (`read_only_withheld`, `unknown_category`, `unknown_action`, `wrong_category`, `validation_failed`) and #103 (`approval_declined`, `approval_declined_remembered`, `detail_with_execution_intent`). The discriminator throughout was whether re-calling as instructed yields the data: the confirm-gate warning and `REASON REQUIRED` say yes, so they stay successes.
- [x] A declined elicitation was enforced in prose only — a re-sent call carrying `confirm: true` never reaches the elicitation block, so the decline is never consulted. Shipped in #95 (`ffad3fc`): the decline is recorded against the same fingerprint the confirm token derives, for the same 10-minute TTL, and changed state is a new question that re-asks.
- [x] Snapshot properties were unreachable through this server. Fixed in #90 (`5d035fd`), with the `dataset@snapshot` path half as #91.
- [x] `job_get`'s `result` could return a ZFS dataset encryption key — a scalar has no field name, so the response filter could not redact it. Withheld by a shape rule rather than a method list; merged in #63 (`e8a7e1b`). One residual is recorded beside the rule in `src/tools/jobs.ts` and deliberately not fixed: a string nested under a field name the filter does not recognise still passes through.
- [x] #58 No action could query a job, so every long-running job's outcome was unreachable. `job_get` and `job_list` added as one general tier-3 pair, with a field allowlist. Merged in #62 (`010af41`).
- [x] The action listing capped every parameter description with no indication. Kept the cheap listing and added an opt-in `detail: true` mode returning the full text. Merged in #61 (`90aaad4`).
- [x] The 24 asynchronous-job call sites described a job id as a receipt rather than naming `job_get`. Merged in #66.
- [x] The safety-stack gap review, landed as seven stacked pull requests plus the ARC correction: read-only mode (#72), live in-use refusals (#73), state-bound confirmation (#74), MCP elicitation with fallback (#75), the manual read-only hardware check (#76), the ARC roadmap correction (#77), value scrubbing and the response cap (#78), the reframe to an MCP server (#79) and the hand-run ARC capture tool (#83).
- [x] `dataset_delete`'s `recursive` trap — description and behaviour fixed together in #59, released in v1.5.0.
- [x] Node 20 to 26 across CI, the image and the binary, with a check so the five files naming a runtime cannot disagree.
- [x] Check the documentation counts, versions and category table against the code, rather than hand-maintaining them.
- [x] Release v1.8.0 — #80, #81, #82, #86 and #87, bundled because each fixes a path that returned something looking like an answer.
- [x] Release v1.7.0, the safety release — #72 to #79 and #83.
- [x] Release v1.6.1 — the audit-advisory lockfile fix (#65) with the `job_get` wording change (#66), tagged on `e35640d`, the merge of the version-bump pull request. `release.yml` asserts `package.json` matches the tag, so bumping after tagging fails the release.
- [x] Release v1.6.0 — #61, #62 and #63, tagged on `304ac5c`, the first release whose npm tarball is correctly named.
- [x] Release v1.5.0.
- [x] [`PLAN-v1.0.0.md`](./PLAN-v1.0.0.md) — the pre-1.0.0 hardening journey: the REST to WebSocket migration, safety tiers, response filtering and validation.
- [x] The 2026-09-13 live defects — four fixed in 1.3.0 and 1.4.0, and `snapshot_task_run` confirmed working on TrueNAS 27.0 rather than fixed here.
- [x] The 2026-08-21 reporting defects — all three released, two in 1.2.0 and one in 1.2.1; the remaining two gaps closed as not implementable or redundant.
