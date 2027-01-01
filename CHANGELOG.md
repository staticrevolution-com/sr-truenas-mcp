# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.1.1] — 2026-12-31

### Fixed

- **Dataset names containing a space, or `..` inside a name, are
  accepted.** Both are valid to ZFS and to TrueNAS, but some actions
  refused them, so names such as `tank/My Media` and
  `tank/backup..2026` worked in some actions and not in others.
- **A name ZFS would reject is refused before the call, on every action
  that takes a dataset name.** The check previously ran on a minority of
  them.
- **Filesystem paths containing `..` inside a name are accepted**, for
  the same reason: only a whole `..` component traverses.
  `/mnt/tank/../etc` is still refused.
- **The over-size response message now gives advice that applies.** It
  told callers to narrow the request with a `limit`, an `offset` or a
  filter; most actions accept none of those, so it now points at the
  action's own parameters and names the alternatives.

## [2.1.0] — 2026-12-31

### Added

- `system_whoami` — report the roles held by the credential this server is
  authenticating with, including whether they give full or read-only
  administration. A deployment can confirm what its key is allowed to do instead
  of assuming it. A field that cannot be read is returned as `null`, never as
  `false`.

### Fixed

- A start now spends one login instead of two. The start-up check authenticated, and then
  the first call authenticated again; TrueNAS counts logins against a rate limit keyed per
  method and per source, so halving the logins per start doubles how many starts fit inside
  it. `TRUENAS_SKIP_PREFLIGHT=1` now saves a login only for a process that never calls
  anything: the check hands its connection to the server, so a process that serves a call
  spends one login either way.
- A rate-limit refusal is now reported as itself, naming the limit. The pre-flight check
  gave up after 5 seconds, which is sooner than TrueNAS's own penalty delay of up to 10
  seconds, so a refusal the server was holding back arrived as a timeout and read as an
  unreachable host. It now waits up to 12 seconds, deliberately outlasting that penalty.

### Changed

- Response filtering now covers 58 exact keys and 10 suffix patterns, beside the unchanged
  15-entry allowlist (was 57 and 9).

### Security

- **The SSH host private keys were returned unredacted.** The middleware returns each
  configured SSH host key as the base64-encoded key *file*, so the value carries no
  `-----BEGIN … PRIVATE KEY-----` armour and the value-level scrubber could not match
  it; the field names (`host_dsa_key`, `host_ecdsa_key`, `host_ed25519_key`,
  `host_rsa_key`) matched no name rule either, so these fields had no cover of any kind.
  Both layers now cover them: a `^host_\w+_key$` name rule, and a value rule for a
  base64-encoded private key file in its bare, OPENSSH, RSA, EC and DSA forms. The value
  rule catches a key under any field name, and does not fire on base64 certificates or
  public keys.
- `provisioning_uri` is now redacted by name. A one-time-password enrolment URI
  carries its shared secret in the query string.
- `ws` updated to 8.23.4, which fixes four denial-of-service advisories:
  GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr, GHSA-8862-65x6-997w and
  GHSA-25qv-j4h4-x525. Every earlier release shipped an affected version. This
  server uses `ws` only as a client, so the frames involved can come only from
  the TrueNAS it is configured for, or from something able to intercept that
  connection. The effect is on availability: the server could crash, run out of
  memory or stop responding.

### Documentation

- The install and usage instructions have been revised. They cover installing
  from a release binary, from a container image you build yourself, or from
  source; give 443 as the TrueNAS default port unless it has been changed; and
  document the dataset-fence variables. A test checks the documented variables
  and examples against the code.
- A new page, [`docs/DECISIONS.md`](docs/DECISIONS.md), records the ten design
  decisions this server rests on: what was chosen, why, what it was chosen
  against, and where to read the code.

## [2.0.0] — 2026-12-27

Three changes tighten what the server accepts and what it will do. Each
refuses something an earlier version accepted, which is why this is a major
release; each is listed with what to do instead.

### Changed

- **Read-only mode now withholds everything that changes anything.** It
  previously dropped tiers 1 and 2 and registered all of tier 3 — and tier 3 is
  not a read-only surface: 48 of its actions call a middleware method that
  changes something, among them stopping and upgrading an app, updating a
  dataset, creating a snapshot or a virtual machine, starting a scrub, sending
  mail, and deleting a static route or an NTP server. The tool also advertised
  `readOnlyHint: true` and told callers that only non-destructive actions were
  registered, which was not true of those 48. Actions are now classified by what
  the method they call actually does, and read-only registers an action only
  when it is tier 3 *and* classified as a read. An action absent from the
  classification counts as a write and is withheld until it is classified.

  If you used read-only mode to perform one of those 48, run without the flag
  and let the tier gates do their work. Unqualified mode is unaffected.

- **An action that changes something refuses a parameter it does not declare.**
  Earlier versions accepted an undeclared parameter, discarded it, and carried
  on — silently on a read, and on a write as though the parameter had been
  applied. A misspelled `append` on a file write overwrote the file and reported
  success. The refusal arrives before anything reaches the middleware and before
  the confirmation step, so nobody is asked to approve a call that would be
  refused anyway, and it names both the parameters it rejected and the ones the
  action accepts. It carries `isError: true` and the code `unknown_parameter`.
  Actions that declare no parameters are covered too; an empty schema used to
  skip the check entirely.

  Refused writes are logged at `warn`, with the parameter names only — values
  are never logged, and the names, which come from the caller, are bounded
  before being echoed.

- **A read that is given an undeclared parameter now says so.** The result
  gains a final text block naming the ignored parameters and the ones the action
  accepts. The handler's own payload stays in the first block and still parses,
  so a caller reading `content[0]` is unaffected; a caller that concatenates
  every block will see the note. It appears only when a parameter was actually
  ignored. Reads are not refused — a stray parameter cannot damage a read — but
  a misspelled filter on a list action returns everything and looks exactly like
  the filtered answer, so the caller is told rather than left to assume.

- **A file write's `mode` must be three or four octal digits.** It was parsed
  with `parseInt(mode, 8)`, which stops at the first invalid digit and returns
  what it has, so `"649"` was applied as `0o64` — a narrower permission than
  anything asked for, with nothing reported — and `"0755xyz"` as `0o755`. A
  range check cannot catch either, because the truncated value is in range. All
  three actions taking a mode now validate it; two of them previously did not
  validate it at all.

- **A write to a `.json` path must contain parseable JSON.** Checked on the
  decoded bytes, so base64 content is checked too. There is no way to delete a
  file through this server, so a config file written as unparseable JSON cannot
  be taken back: the unit of cleanup is the whole dataset, and the service
  reading it fails at its next start rather than at write time. The check is
  skipped on `append`, where a fragment is not expected to parse on its own, and
  on a new `force` flag for a deliberately partial or non-JSON file. The refusal
  reports the line, column and character offset and nothing from the document
  itself.

### Security

- Dependency advisories cleared: `vite` to 7.3.8, `tar` to 8.2.2 (through
  `@yao-pkg/pkg` 6.27.0), `unzipper` to 0.12.5, `hono` to 4.13.28 and `semver`
  to 7.8.6.

  `vite`, `tar`, `unzipper` and `semver` are build and test tooling and are not
  installed in either shipped artifact. `hono` is a dependency of the MCP SDK: it
  **is installed in the container image**, which runs `npm ci --omit=dev`, but it
  is not loaded by either entry point, because the server speaks stdio and the
  SDK's HTTP transports are never imported.

### Documentation

- The installation guide no longer quotes a test count, and no longer presents
  the container image as something any reader can pull: an unauthenticated pull
  is rejected, so the guide leads with the published binary and names a local
  `docker build`. The releases are public; the image is not.

## [1.9.0] — 2026-12-24

### Changed

- **Refusals that used to arrive as ordinary successful replies now carry
  `isError: true` and a machine-readable `code`.** Six are affected: an
  over-cap response (`response_withheld`), a declined approval
  (`approval_declined`, or `approval_declined_remembered` when a decline is
  replayed against a re-send, carrying `age_ms`), an unknown action
  (`unknown_action`), an unknown or wrong category (`unknown_category`,
  `wrong_category`), a failed validation (`validation_failed`), and an action
  withheld in read-only mode (`read_only_withheld`). (#99, #102, #103)
- **What this means for you:** which calls get refused has not changed and no
  successful call is affected, but a client now renders these as failed tool
  calls, and code branching on "the call succeeded" will see an error where it
  saw none. Branch on `isError` and read `structuredContent.code`; do not match
  on the refusal text, which may be reworded.
- Two refusals are deliberately **not** errors, because re-calling as
  instructed is how a caller gets its answer: the confirmation warning on a
  destructive action, and `REASON REQUIRED`.
- The `detail`-with-execution refusal was already an error; it now also carries
  the code `detail_with_execution_intent`, so its cause can be read without
  parsing prose. (#103)
- The refusal codes are per cause rather than one flag, because the remedy
  differs: a wrong name is fixed by discovery, bad parameters by re-reading the
  schema, and a read-only refusal cannot be fixed by the caller at all.
- The drift refusal is deliberately uncoded while `FAIL_CLOSED_ON_DRIFT` is
  `false` and the branch is unreachable.
- `scripts/integration-readonly.mjs` keys its read-only fence assertion on the
  `read_only_withheld` code rather than matching the refusal's prose. (#101)

### Added

- **An optional dataset fence (`TRUENAS_DATASET_FENCE`) limiting a process to a
  set of datasets**, so a narrowly scoped instance can be handed to an
  automated caller without granting it the pool. **Off unless set; with it
  unset nothing about this server changes.** (#104)
- Two modes: `prefix` (`TRUENAS_DATASET_PREFIX` plus `TRUENAS_DATASET_APPS`,
  pairing each application with the one dataset it may be cloned from) and
  `exact` (`TRUENAS_DATASET_ALLOWLIST`, permitting `snapshot_rollback` alone).
- Default-deny in three dimensions — permitted actions, permitted parameters
  per action, and five flags (`recursive`, `recursive_clones`, `force`,
  `acknowledge_consumers`, `acknowledge_snapshot_destruction`) refused on every
  action whatever their value — so an action or parameter added later is refused
  until it is listed. Matching is by path component, so a sibling whose name
  extends the prefix is outside it, and the prefix is not inside itself.
- It fails closed at startup. Fence data set with the mode left unset refuses to
  start rather than running unfenced.
- **A fenced process registers no MCP resources.** Resources hold their own
  middleware calls and never reach the action gate, and one of them returns
  every dataset on the box.
- Lists are bounded on the result rather than the query, since both list filters
  are optional and an absent one means everything; a payload whose rows cannot
  be attributed to a dataset is withheld. A snapshot id must name exactly one
  snapshot — one `@`, and a strict character set on both halves — because ZFS
  range (`a%b`) and comma-list syntax each let one id name several. `@`, `#` and
  `%` are refused inside a dataset path, so a snapshot id cannot reach an action
  expecting a dataset.
- `snapshot_list` requires a dataset when fenced, although the action itself
  does not: paging is applied by the server while the fence filters the page
  returned, so an unscoped query would ask for a page of the whole pool and
  narrow it to nothing.

## [1.8.0] — 2026-12-12

Six fixes to paths that answered a question nobody asked. Four of them returned
something that looked like an answer — an empty object, an empty row set, a
silently absent state block, a plain success — which is why none had been
noticed from outside. A wrong answer announces itself; an empty one does not.

### Fixed

- **`snapshot_list` / `snapshot_get` returned an empty properties object** where
  space accounting was asked for (#80, #90). `extra.properties` is honoured on
  both `pool.snapshot.query` and `get_instance`; a top-level
  `options.properties` is refused by the middleware. Note that the two property
  shapes differ: `pool.snapshot.*` returns `{value, rawvalue, source, parsed}`
  while `zfs.resource.query` returns `{value, raw, source}` with **no
  `parsed`**, so a caller reading `node.used` gets `undefined`.
- **This is a size change for paged whole-pool callers.** Asking for the
  properties takes a `snapshot_list` row from about 346 to about 910 bytes, so
  the rows that fit the 256 KiB response cap fall from roughly 750 to roughly
  280. The cap itself is unchanged and dates from 1.7.0. **Page at or below 280
  rows, or pass `properties: []` for identity only.**
- **A snapshot address was rejected with a list of legal characters** instead of
  being named (#81, #91). The message only; `validateDatasetName` is unchanged.
- **A reporting graph that came back with nothing reported success** (#82, #92).
  Within one graph name, a single unmatched identifier returns zero rows for the
  whole group — two valid identifiers return two rows, one valid plus one bogus
  returns none. That is silent data loss, and it is now reported as a failure. A
  bogus graph *name* already errored.
- **A reporting identifier had to be the full composite string** (#82, #93). A
  bare device name such as `sda` is now resolved against the graph catalogue,
  read only when a bare name is supplied — about 230 ms, skipped entirely for a
  well-formed call. An identifier matching more than one candidate is refused
  rather than guessed.
- **A state-bound approval that could not be bound said nothing about it** (#86,
  #94). The state block and `confirm_token` were simply absent, which is
  indistinguishable from an action that has no fingerprint hook. The refusal now
  names the parameter and why it was unusable.
- **A declined approval was enforced in prose only** (#87, #95). The decline text
  has always said *"do NOT re-send it with `confirm: true`"*, and nothing
  enforced it: the elicitation path is reached only when `confirm` is absent, so
  a re-send carrying it skipped the approver and executed as an ordinary
  success. A decline is now recorded against the same fingerprint the confirm
  token derives, for the same 10-minute TTL; changed state is a new question and
  re-asks. **This is not an authorization control** — a caller that never
  elicits never acquires a decline to be bound by.

### Security

- **Real disk serials and a pool guid were removed from this repository** (#93,
  #94). This repo is public. Two real serials reached `master` in #92, and a
  serial plus a pool guid were present in test fixtures; all are replaced with
  obviously synthetic values. A check now fails on any `Serial:` value in the
  tracked tree that does not start with `FAKE`, in both the composite and
  lowercase-property forms, against a denylist stored as SHA-256 rather than as
  the values themselves — a list of real identifiers in a public repo would make
  the check the leak.
- No credential was involved, and no history was rewritten: GitHub serves old
  commits by SHA after a force-push, so a rewrite removes the reachable path and
  not the object. The values are hardware and pool identifiers, not secrets.

## [1.7.0] — 2026-12-05

The safety release. Six mechanisms that each refuse something the server used to
allow. Nothing in it changes how an already-correct call behaves: every addition
is a refusal path, a warning carrying more evidence, or an opt-in mode.

### Added

- **A read-only mode** (#72). `--read-only` / `TRUENAS_READ_ONLY=1` drops tiers 1
  and 2 **at registration**, exactly as tier 0 always has been, leaving 163 of
  278 actions registered. A write is therefore *absent* rather than refused at
  dispatch — and a call to a withheld action is refused as **withheld**, never as
  unknown, because a caller told an action does not exist concludes the server
  lacks the capability. Annotations flip to `readOnlyHint: true`. There is
  deliberately no way to turn it back off at runtime.
- **Live in-use refusals on the four widest-blast-radius actions** (#73).
  `dataset_delete`, `pool_export`, `snapshot_rollback` and `disk_wipe` ask the
  middleware what depends on the target (`pool.dataset.attachments` /
  `pool.attachments` / `*.processes`, a direct `iscsi.extent.query`, and
  `pool.get_disks` / `boot.get_disks` for a disk), name every dependant, and
  require `acknowledge_consumers` — or `acknowledge_pool_member` for a disk — on
  top of `confirm`. It **fails closed**: a probe that errors counts as in use,
  because an empty consumer list and an unanswered question look identical. An
  *absent* target is not a failed probe, so a typo is still ENOENT. Process
  command lines are never reported, since free text can carry a credential that a
  field-name filter cannot redact. `disk_wipe` also refuses a boot-pool member.
- **State-bound confirmation tokens** (#74). For those same four actions the
  warning prints the live state it was issued against and a `confirm_token` bound
  to it: dataset `creation` (the same name is not the same dataset), disk
  `serial`, pool `guid`, the newest snapshot's `createtxg`, and the dependant
  set. Presenting the token on the confirming call re-reads the state and
  annotates the result if it moved. **Warn-only: drift annotates, it does not
  refuse.** `FAIL_CLOSED_ON_DRIFT` in `src/confirmation.ts` is the single flip and
  ships `false`.
- **Human approval through MCP elicitation** (#75). Where the client advertises
  `elicitation.form`, an unconfirmed tier 1 or 2 call asks a person directly with
  the same warning text the handshake returns, and executes on approval without
  `confirm` ever being supplied. Elicitation is an **addition, never a
  precondition**: no capability, an error, or no answer within two minutes all
  fall back to the handshake. A *decline* does not — it refuses, and says not to
  re-send with `confirm: true`. An already-confirmed call never prompts, and a
  tier 3 action never does.
- **Value-level scrubbing and a response cap** (#78). Credential-shaped literals
  are scrubbed from every string leaf and from non-JSON text, which middleware
  errors used to pass through verbatim. Known formats only, with no entropy or
  length heuristic: against real read output a hex-32 rule fires on image digests
  and internal ids. The one length-shaped exception is the TrueNAS API key.
  `TRUENAS_MAX_RESPONSE_BYTES` (default 256 KiB, `0` disables) **withholds** an
  over-cap response rather than truncating it, because truncated JSON can parse
  as something smaller that looks complete. Scrubbing runs before the cap, so a
  credential cannot straddle the cut unmatched. `filesystem_get` is exempt, since
  its caller sets `max_bytes`.
- **A manually dispatched read-only check against a real TrueNAS** (#76).
  `scripts/integration-readonly.mjs` and its workflow run 23 checks: the
  read-only fence, with four destructive actions asserted absent, and 18 tier-3
  reads with shape assertions. The server runs with `TRUENAS_READ_ONLY=1` and the
  key is expected to be a `READONLY_ADMIN` one, so the two fail in opposite
  directions. It logs no response bodies and caps error text at 200 characters,
  because this repository and its Actions logs are public. Manual dispatch only,
  never referenced by `ci.yml`, and it passes when no credential is configured.
- **A hand-run capture tool for transient ARC events** (#83).
  `scripts/arc-capture.mjs` samples the reporting ARC series on demand. Nothing
  is scheduled and nothing is wired into CI.

### Changed

- **The positioning is corrected: this is an MCP server, not an unattended
  agent** (#79). The operator is a TrueNAS administrator working through an AI
  client; unattended operation is a calling pattern, not the product. The three
  design choices that follow are unchanged — tier 0 is not registered, the
  handshake needs no interactive client, authorization is expected to live
  outside this server — but they rest on no safety property depending on whether
  a person is present. `README.md`, `docs/ARCHITECTURE.md` and
  `docs/CONFIGURATION.md` are rewritten accordingly.
- **The roadmap's ARC entry names what is not reachable** (#77). There is no
  middleware path to `arcstats` or the kernel log: the reporting surface has no
  ARC class breakdown, and `filesystem_get` is fenced to `/mnt/`, so procfs is
  unreachable. The VM serial console item is parked with its reason.

### Security

- A `confirm_token` is a **correctness aid, not an authorization control** — a
  caller that does not want its approval bound to live state simply omits it. The
  signature exists so a tampered or foreign token is reported; the key is random
  per process and never persisted, so a token does not survive a restart, because
  the state it described cannot be vouched for afterwards.
- **A declined elicitation is enforced in prose only.** A caller that re-sends the
  same call with `confirm: true` never reaches the elicitation block, so the
  decline is never consulted and the result is indistinguishable from a
  legitimate approval. Recorded here rather than fixed; it is fixed in 1.8.0
  (#87).

## [1.6.1] — 2026-12-02

### Security

- **Cleared four advisories in the runtime dependency tree** (#65). `ws`
  8.22.2 → 8.23.1 (GHSA-37g9-w4hg-h9qr, memory exhaustion via unbounded
  automatic pong responses), `cross-spawn` 7.0.6 → 7.1.2 (GHSA-ghv9-86vm-4v8m,
  command injection on Windows), `hono` 4.13.14 → 4.13.23 (five advisories) and
  `@hono/node-server` 1.19.17 → 2.1.11. Lockfile only — no `--force`, no
  `overrides`, and `package.json` is unchanged.
- All four were published after the dependency bumps that preceded them, rather
  than introduced by any change here. The weekly audit `cron` in CI exists for
  exactly this: the tree does not have to move for the risk to appear.
- Only `ws` is reachable in the published image. The runtime stage installs
  production `node_modules`, so the others are present on disk, but the
  entrypoint runs the esbuild bundle, which contains no `hono` and no
  `cross-spawn` — this server is stdio-only and never constructs an HTTP
  transport.
- One advisory is deliberately not addressed: `node-tar`
  GHSA-72fp-85cc-g945 is reached only through the `@yao-pkg/pkg` devDependency,
  is excluded by `--omit=dev`, and clearing it needs `tar` 8.0.2+, a major move
  of the dependency that builds the release binary.

### Changed

- **Every action that starts a background job now names `job_get` in its own
  description** (#66). `job_get` has resolved a job id since 1.6.0, but all 24
  actions that start an unawaited `@job` still described the id as a receipt, and
  the only thing naming `job_get` was a note in the payload returned *after* the
  call — too late for a caller choosing between actions from `listActions`.
  Wording only: no behaviour, tier or schema change.

## [1.6.0] — 2026-11-27

### Fixed

- **`job_get` could return a ZFS dataset encryption key.** `result` is
  allowlisted — it is the point of the action — and the response filter matches
  field **names**, so a bare string has no field name and the filter is
  structurally incapable of redacting one. `pool.dataset.export_key` is an
  `@job` whose result is the exported encryption key as a hex string, and it
  passed through the allowlist and the filter intact.
- A scalar result is now withheld before the filter sees it and replaced by a
  descriptor giving its type and length, so a withheld value cannot be mistaken
  for a job that returned nothing. Structured results pass through unchanged,
  and key material under a named field — a certificate's `privatekey`, say — is
  still redacted as before.
- **This is a shape rule, not a list of dangerous methods.** Of the 105 `@job`
  methods on TrueNAS 27.0, three return a bare string, so a three-entry list
  would be correct today and silently wrong the first time a fourth appears.
  `core.job_wait`'s own return schema is untyped — it proxies another job's
  result — so no method name predicts what one of its records carries.

### Added

- **An opt-in detail mode for discovery, because the action listing caps every
  parameter description.** In a single-dispatcher server that listing is the
  only channel a client has for per-action parameters — it never sees the
  underlying Zod schemas — and it cut each description at 100 characters with no
  indication anything had been removed. Several cut descriptions carry safety
  caveats, so a caller could read a warning that stopped mid-sentence.
- Raising the cap would charge every listing for the few descriptions needing
  the room, so the cap stays and an uncapped channel sits beside it.
  `detail: true` with a category returns every action's parameter descriptions
  verbatim; add `action` to narrow it to one. A description the cap cut now ends
  `[+]`, and the listing says once, only when something was cut, that
  `detail: true` returns the full text. Detail mode covers **every** registered
  action with no per-action opt-in.
- `detail: true` is checked before the execute path and before the tier gates,
  so it can never dispatch a handler. **Combining it with `params`, `confirm` or
  `reason` is refused**, with an error naming both ways forward, rather than
  reinterpreted as either one: returning the description is safe in that nothing
  runs, but it presents a description as the outcome of the action, so a caller
  that meant to execute reads success and never learns the action did not run.
  An empty `params: {}` is not execution intent.
- The tool's behaviour moved into an exported `dispatch()` that
  `createMcpServer` registers as the tool's only callback. Pure refactor.
- **`job_get` and `job_list` — a job id returned by an asynchronous action is now
  queryable.** 24 actions start a middlewared `@job` and deliberately do not
  await it, because awaiting a replication run, a cloud sync, a pool scrub, a
  disk wipe or an update apply would block the call for minutes to hours. Until
  now no registered action accepted a job id back, so all 24 ids were receipts
  for work whose outcome was unreachable through this server.
- One general pair rather than a query per originating action: a job id is a job
  id regardless of which action minted it, and these two cover every job the
  middleware has, including ones this server did not start.
  - `job_get(job_id)` reports state, progress, result and error. **An unknown id
    is reported as `found: false` with a `NOT FOUND` error, never as an empty
    success**, so a mistyped or expired id cannot read as "the job finished with
    no result".
  - `job_list(method?, state?, limit?)` lists recent jobs newest first, with both
    filters pushed to the server rather than applied to a fetched page. Zero rows
    is labelled a successful query returning nothing, not a failure.
  - Both are tier 3. Neither can start, abort or alter a job.
- **A field allowlist keeps job records from leaking credentials.** On TrueNAS
  27.0 a `core.get_jobs` record carries `arguments` — the call arguments
  verbatim, which for a `user.create` job is the password — `credentials`, the
  authenticating credential record of the session that started the job, plus
  `exc_info` / `exception` (tracebacks that can embed those arguments) and
  `logs_excerpt` / `logs_path`. None is returned. `progress` is rebuilt field by
  field because `progress.extra` is arbitrary job-set payload.
- It is an **allowlist, not a denylist**, so a field a later TrueNAS release adds
  is excluded by default rather than passed through until someone notices.

## [1.5.0] — 2026-11-26

### Fixed

- **`dataset_delete`'s `recursive` flag destroys snapshots and leaves the
  dataset, and its description said "Recursively delete child datasets."**
  Measured on TrueNAS 26.0-BETA.1: on an ordinary *nested* dataset,
  `recursive: true` destroys every snapshot of the target, unmounts the
  filesystem, **leaves the dataset and every byte it holds**, and returns
  `true` — so the call reads as a successful delete while the data is still
  there. The documented "destroy children, leave the root intact" semantics are
  for a **pool root**.
- Two things make this worse than an ordinary wrong default. `recursive: false`
  fails honestly with `[ENOTEMPTY] … has snapshots. Set recursive=True to remove
  them.`, so **the middleware's own error recommends the destructive flag by
  name** — and a recursive periodic task regenerates a blocking snapshot nightly,
  so that failure is met reliably.
- The action now **refuses** `recursive: true` on a nested dataset that has
  snapshots, reports the count, names the snapshots, and requires
  `acknowledge_snapshot_destruction: true` to proceed. A pool root is
  unaffected, derived from the absence of `/` in the name. The refusal routes to
  the procedure that destroys nothing implicitly — delete the snapshots
  explicitly, then retry with `recursive` omitted — and never recommends
  `recursive: true`.
- Both the refusal and a successful delete now say how to establish absence
  independently (`dataset_get` ENOENT, `filesystem_stat` ENOENT, the parent's
  child listing) and warn that pool free space is not a gate: ZFS frees
  asynchronously, and `pool.dataset.delete` is not a job, so there is no job id
  to poll. `dataset_delete` now validates its dataset name.
- The full warning lives in the **action** description rather than the parameter
  description, because the action listing truncates a parameter description at
  97 characters, and in a single-dispatcher server that listing is the only
  channel by which a caller learns an action's parameters. 15 parameter
  descriptions are currently truncated this way, including safety caveats on
  `snapshot_task_update`; that is a separate pre-existing defect, fixed in 1.6.0.
- **`disk_smart_test_run` said it returns a job ID. It starts nothing.** The
  WebSocket API has no method to begin a SMART test, so the handler never
  reaches the middleware and returns an explanation — while its description
  promised a job to poll for. It now leads with `UNAVAILABLE on this API` and
  names `disk_smart_test_list` and the web UI. The behaviour is unchanged; the
  promise is.
- **The MCP handshake reported `version: "1.1.2"`**, four minors behind, so every
  connecting client was told the wrong server version while `--version` reported
  the right one. It is now asserted against `package.json`.
- **`SECURITY.md` listed `1.0.x` as the actively supported line.** A reader on
  1.0.0 would have concluded they were covered; 1.0.1 is withdrawn. The table now
  names the current minor and marks the withdrawn release explicitly.

### Changed

- **Corrected every documentation claim that had drifted from the code.**
  - `README.md`: tier 2 `81` → **95**, tier 3 `169` → **161**; the tier-0
    paragraph claimed 8 actions while describing 7, omitting
    `system_config_upload` and hiding that the *update* halves of cron and
    init/shutdown scripts are blocked too.
  - `README.md`'s category table is regenerated from the registry. It had an
    invented "Replication" category, no `service_config` row, pool `import` and
    `destroy` actions that do not exist, and omitted `filesystem_get`,
    `filesystem_put` and `filesystem_disk_usage`; boot environments were filed
    under System when they live in `update`.
  - `README.md`: transport `(stdio/SSE)` → **stdio only**, which is all
    `src/mcp-adapter.ts` imports; "REST will work for some time" → **REST v2 is
    gone**, removed outright in TrueNAS 26.0.
  - `COMPARISON.md` and `docs/`: `270` actions → **276**; status `v1.0.0` →
    current.
  - `docs/ARCHITECTURE.md` documented a `mode` parameter the tool has never had —
    the three modes are implied by which of `category` and `action` are supplied.
  - `docs/INSTALL.md` expected `1.0.0` from `--version` and pinned examples to
    `:v1.0.0`; `CLAUDE.md` called the 2026-08-21 field report open with no fixes
    landed, three months after all three shipped.
  - `CLAUDE.md` linked to a sibling repository's docs by relative path, which
    resolves only in a local checkout of both and 404s for every reader here.
- **`docs/TOOL-SURFACE-EVALUATION.md` is marked as dated rather than rewritten.**
  Its body keeps the 2026-05-18 figures, and the note flags that its central
  argument predates gateways gaining finer-grained controls, so the
  recommendation should be re-derived before being cited.
- **`[1.3.1]` is marked as never released.** There is no `v1.3.1` tag; tags go
  `v1.3.0` → `v1.4.0`, and that content reached users as 1.4.0 a day later. The
  section is kept because its dates and issue numbers are the record of what
  happened.
- **The plan documents moved into `plans/`**, with `plans/OPEN-PLAN.md` and
  `plans/ROADMAP.md` as the status source of truth.
- **CI, the release workflow, the Docker image and the standalone binary moved
  from Node 20 to Node 26.** Node 20 reached end of life in April 2026, so the
  published image had been shipping an unsupported runtime for four releases.
  - `Dockerfile`, both stages → `node:26-alpine`, **pinned by digest**
    (`sha256:c6ad9e9c…`, the multi-arch index covering linux/amd64 and
    linux/arm64), with the readable tag kept beside it.
  - `build:binary` → `--target node26-linux-x64` and the esbuild target →
    `node26`. The released binary embeds its own runtime, so it was the second
    place shipping end-of-life Node; it reports `v26.12.1` internally.
  - **The binary is now about 78 MB, not 55 MB** — measured at 81,621,748 bytes.
    Corrected in the three places that stated the old figure.
  - **`engines` stays `>=18.0.0`, deliberately.** It governs the npm package,
    whose `dist/*.js` is emitted at `target: ES2022` and did not change; only the
    bundle and the binary moved to Node 26 syntax.
- **The docs no longer state a per-test count.** They state the number of test
  files instead, which is derivable from the tree; a per-test figure is not,
  because `it.each(...)` calls expand at run time.

### Documented

- **`snapshot_task_run` no longer describes itself as broken.** It **works on
  TrueNAS 27.0** — confirmed 2026-10-27 on `27.0.0-RC.1`: a periodic snapshot
  task was run on demand, produced its snapshot, and returned `null`, which is
  normal for this middleware method. The 26.0 behaviour is kept as history,
  scoped to the release it was measured on.
- The runtime fallback is unchanged and still correct: it fires only on the
  `not subscriptable` signature, so it is inert on a fixed release and still
  produces an actionable diagnosis on 26.0. That diagnosis now states that
  upgrading is known to resolve it.

### Dependencies

- **TypeScript 7** (#40), **Vitest 5** (#47), **`@modelcontextprotocol/sdk`
  1.32.2** (#45) and **`@yao-pkg/pkg` 6.24.0** (#46). Three are majors. Note what
  is structurally covered: the Vitest major is exercised by the suite running at
  all, whereas the SDK major is exercised only as deeply as the stdio handshake
  and the tool and resource registration paths reach. Nothing here drives an HTTP
  or SSE transport.
- `@modelcontextprotocol/sdk` 1.32.2 was, as of 2026-11-26, the latest published
  version; there is no 2.x on npm.

## [1.4.3] — 2026-10-25

No functional change. Behaviour, the action surface and the tier counts are
identical to 1.4.2; everything here is dependency hygiene, release plumbing or a
test.

### Security

- **Cleared 5 runtime-tree advisories that had accumulated against unchanged
  dependencies**, restoring CI's blocking `npm audit --omit=dev
  --audit-level=high` to green. `npm audit fix`, no `--force`:

  | package | change | advisory |
  |---|---|---|
  | `body-parser` | 2.3.0 → 2.4.0 | **high** — denial of service via trailing bytes after a compressed body |
  | `zod` | 4.3.6 → 4.6.7 | **high** — memory exhaustion |
  | `hono` | 4.13.9 → 4.13.14 | moderate — `serveStatic` double-decode |
  | `ip-address` | 10.7.2 → 10.7.5 | moderate |
  | `fast-uri` | 3.1.8 → 3.1.9 | moderate (4 advisories) |

- The runtime tree goes from 2 high plus 3 moderate to **0**. `package.json` is
  unchanged — every fix is transitive. The lockfile changes 9 versions, adds and
  removes none, moves no major, and every entry still resolves from
  `registry.npmjs.org`.
- **Only two of the five are on a code path this server can execute, and the
  reachable one is not the one the advisory text makes sound worst.** This server
  speaks stdio only, and the built output contains no HTTP-transport symbols, so
  `body-parser`, `hono` and `ip-address` are installed but never loaded.
  `fast-uri` arrives via `ajv`, a direct dependency of the SDK, so it may load.
  **`zod` is unambiguously reachable** — it backs every tool schema here.

### Fixed

- **One release could publish three artifacts carrying two different versions.**
  `package.json` sat at `1.4.0` while `v1.4.1` and `v1.4.2` were released,
  because only the `docker` job derives its version stamp from the release tag;
  `npm-tarball` names the tarball from `package.json`, and `binary` falls back to
  it. **v1.4.2 ships an asset named `sr-truenas-mcp-1.4.0.tgz`.** The deployed
  artifact is the image, so the running server reported its version correctly
  throughout — the drift was in the release assets, never in a deployment.
- `package.json` is now `1.4.2`, and `release.yml` asserts the manifest matches
  the tag before anything publishes. The step sits in the `test` job, which all
  three publishing jobs declare `needs: test` on, so a mismatch blocks **every**
  artifact rather than shipping an inconsistent set. **A version bump is now
  mandatory at release time**: tagging without bumping fails the release with a
  message naming both values.
- **The release tag now reaches every script through `env`, never interpolated
  into a `run:` block.** A `${{ }}` expansion is substituted into the shell source
  before bash parses it, so a crafted tag name would execute as code; `"$TAG"` is
  only ever a value. Only maintainers can publish a release here, so this is
  shape rather than live exposure, but this repository is public. Three other
  jobs had the same pattern, so the check is scoped to every `run:` block in the
  workflow.
- **Declared `zod`, which this repo imported but never listed as a dependency.**
  Ten source files import it — it backs every tool schema — and it appeared in no
  dependency list, resolving only because the MCP SDK's copy sits hoisted in
  `node_modules`. Two things made that more than untidy: its version was set
  entirely by a transitive, and **the SDK's own declared range is
  `^3.25 || ^4.0`, which spans a major boundary**, so a legitimate resolution of
  that constraint could hand this repo zod 3, against which these schemas are not
  written. Declared as `^4.6.7`, the version already resolved; no tree change.
- A check now re-derives every bare import specifier from `src/` and fails on any
  that no dependency list covers.

## [1.4.2] — 2026-10-17

### Security

- **`proxy-addr` 2.0.8 and MCP SDK 1.32.1**, clearing a critical and a high
  advisory in the runtime tree. Released without a changelog entry at the time;
  recorded here from commit `3c01e90`.

## [1.4.1] — 2026-09-29

### Added

- **`snapshot_task_update` (tier 2)** — edit a periodic snapshot task in place.
  Its absence pushed a low-risk edit onto a high-risk path: the only route to
  changing a task was `snapshot_task_delete` plus `snapshot_task_create`, which
  briefly leaves the dataset tree with **no periodic snapshot task at all**,
  changes the task's id so external references break, and silently drops any
  field nobody re-typed. If the delete succeeds and the create fails, all future
  snapshots for that tree are lost, and the symptom is a snapshot that is not
  there, months later.
- **It forwards only the fields the caller supplied.**
  `pool.snapshottask.update` is a true partial update — every schema field is
  optional and the 26.0 handler merges via `new = old.updated(data)` — so omitted
  fields are preserved. That is a property of the upstream method rather than of
  this handler, so the sparse body is checked rather than assumed: building a
  full object and filling the gaps with nulls would wipe fields the caller never
  mentioned.
- An update that would change nothing is refused rather than returning the task
  and reading as a successful edit.

### Documented

- **`dataset_zfs_query`'s response shape**, because getting it wrong yields
  plausible-looking zeros rather than an error. Values are not top-level: each
  node is `{name, properties: {<key>: {value, raw, source}}, children: []}`, so it
  is `properties.used.value` and **`node.used` is `undefined`** — a parser reading
  the latter prints `0` for every row. Also, `get_children: true` returns a
  **flat array** of all matching resources with `children: []` on each node, not a
  nested tree.
- **The CRUD families still missing an `update` verb**, recorded as a check
  rather than prose so the gap stays visible. Verified against `core.get_methods`
  on 26.0.0-BETA.1: `acme_dns_authenticator`, `api_key`, `certificate`,
  `iscsi_initiator`, `iscsi_targetextent`, `keychaincredential`,
  `network_static_route`, `snapshot` and `system_ntp_server` each have an
  `update` in middleware that this server does not expose. `bootenv` is not a
  gap — `boot.environment.update` genuinely does not exist.

## [1.4.0] — 2026-09-26

Five findings from investigating a pool that hit zero bytes, plus one found
while measuring them. Two new actions take the registered surface from 273 to
275.

Evidence is stated per item, because these were not equally well founded:
**measured** means reproduced against a live TrueNAS 26.0.0-BETA.1 host,
**indicated** means strongly suggested but not confirmed.

### Added

- **`filesystem_disk_usage` (tier 3)** — bounded directory-tree measurement, and
  deliberately **not** a recursive `du`. Every level costs a
  `filesystem.listdir` round trip, and the directories worth asking about are
  exactly the ones big enough to make that intractable: a Docker `overlay2`
  directory measured at **48,544 entries**, where counting them flat took 10.4 s
  and five paged calls, and a full recursive walk is on the order of 100,000
  round trips. An action promising a recursive total would hang, or return a
  partial sum indistinguishable from a real one, on the one directory the caller
  most needs.
- It therefore spends a fixed entry and time budget and reports what it did not
  finish: `{ entries: 48544, recursive_allocation: null, truncated: true }`.
  `stopped_because` separates running out of budget from hitting the depth cap.
  **The budget is per child, not global**, so one oversized subtree cannot
  starve the siblings it is being compared against. Authoritative totals should
  come from ZFS rather than from summing a walk.
- **`dataset_zfs_query` (tier 3)** — query ZFS resources directly, including
  datasets the `pool.dataset` API does not surface, with real on-disk accounting
  (`used`, `usedbydataset`, `usedbychildren`, `usedbysnapshots`, `available`).

### Fixed

- **`quota` vs `refquota` descriptions corrected.** Both said only "quota in
  bytes". `refquota` bounds **referenced data only** — it does not count
  snapshots or child datasets, so it does not bound what a dataset can take from
  the pool, and on a busy dataset it can return ENOSPC to the application while
  the pool still has free space. A reader reaching for a usage cap would have
  picked the wrong one.
- **Hidden datasets are reachable, but only when you ask.** Measured:
  `pool.dataset.query` omits `<pool>/ix-apps` and its twelve children entirely —
  including the Docker root for every container on the host — while
  `zfs.resource.query` returns them in full. An explicit `[["id","=",…]]`
  predicate returns `[]` and `get_instance` returns `[ENOENT]`. This is
  **upstream TrueNAS behaviour, not a gap in this server**, confirmed by
  checking that this server does no filtering of its own and then going under
  the MCP straight to middleware. A dot-prefix rule is ruled out: `.ix-virt` is
  listed.
- **`dataset_get`'s behaviour is deliberately unchanged**, and does not fall
  back to the ZFS namespace. Hidden by default is what an operator expects of
  internal datasets, and **ENOENT from `dataset_get` means absent, which callers
  rely on**: verifying that `pool.dataset.delete` destroyed something needs an
  absence proof that does not depend on pool-space deltas, which are noise below
  about 1 GB. With a fallback, such a caller would report a destroyed dataset as
  still present. `dataset_zfs_query` gives the ZFS namespace its own action
  instead.
- **Parameter errors name the key that was rejected, not just the one missing.**
  `dataset_get {"dataset": …}` reported only `id: expected string, received
  undefined`, because `.strip()` had silently discarded `dataset`, so the actual
  mistake was invisible. Errors now list the ignored keys and the accepted ones.
- **`filesystem_listdir`'s `limit` is bounded client-side** at the server's
  maximum of 10,000. Measured: `limit: 200000` returned `[EAGAIN] [EINVAL]
  query_options: Value error, Options limit must be between 1 and 10000`, an
  opaque server error for a client-checkable mistake.

### Documented

- **The sparse-file trap, on every action returning either field.** `size` is
  apparent length; `allocation_size` is bytes on disk. Measured under a Docker
  root: one database 320 MB apparent against 69 MB allocated, and about 1.1 GB
  apparent for about 175 MB real across three build-cache databases — an
  overstatement of up to **23 times**, with nothing signalling it.
- **`dataset_get` can return an enormous response**, and now offers `fields` and
  `include_children` to avoid it. Measured: 571,342 characters for a parent with
  many children, roughly 4,000 times what a caller wanting `used` and
  `available` needs; the `children` array dominates. **The default is
  unchanged**, since narrowing it would silently alter the shape existing
  consumers read.

### Fixed after review

- **`max_entries` did not bound the work it claimed to bound.** The per-child
  budget carried a `Math.max(1_000, …)` floor, so many children multiplied the
  cap instead of dividing it — measured at **45 times** (50 children,
  `max_entries: 1000`, `entries_scanned: 45,050`), with the response reporting
  the honoured-looking limit and the overrun in the same object. Clamping the
  floor was not enough: a budget of 19 still pulled a whole page, so the page
  size is now clamped to the remaining budget too. **The budget must bound the
  request, not merely gate whether one is made.** Children reached after
  exhaustion are recorded as unmeasured rather than walked anyway.
- **An unreadable subtree reported `stopped_because: "budget"`**, telling the
  operator to raise a limit that would never help. EACCES, a vanished path and a
  transport error now report `"error"`.
- **A non-array response was treated as an empty, complete directory.** It is
  now reported as truncated.
- **`CLAUDE.md` said `dataset_get` falls back to the ZFS namespace** and that its
  ENOENT means "not surfaced, not necessarily absent" — the exact opposite of the
  code, the changelog and the test. Leftover text from an earlier revision.

### Verified

All of the above exercised against a live 26.0.0-BETA.1 host. `dataset_get`
returned the ZFS record for the hidden dataset in 0.7 s; `dataset_zfs_query`
enumerated 13 resources; `filesystem_disk_usage` on the Docker root completed
`containers` (1,194 entries, 1,464 MB) and `buildkit` (463 entries, 181.7 MB,
independently corroborating the sparse-file finding from the allocation side)
while correctly truncating `overlay2`, `image` and `volumes`.

**Not established:** that the 48,544 `overlay2` directories are *orphaned*
layers. That is indicated rather than measured — entry counts are not sizes, and
the bytes are not attributed between `overlay2` and `volumes`.

### Fixed

- **`filesystem_listdir` silently returned a partial directory listing.** It
  applied a default `limit: 100` and hardcoded the middleware filter slot to
  `[]`. Measured on a 231-entry directory: it returned exactly 100 entries, **in
  readdir order rather than sorted**, with nothing in the response indicating
  anything had been withheld. Because the action declared no filter parameter,
  any `query_filters` a caller supplied were dropped before reaching the handler.
- **It was correct only if what you wanted happened to fall inside the first 100
  entries**, and the natural next step after listing a directory is to conclude
  something is **not there** — so a short answer reads as an answer, with no error
  to notice. `filesystem_stat` on an entry missing from the listing returns a
  real directory.
- Both halves were in this server, confirmed by reading `src/tools/filesystem.ts`
  before blaming middleware. Middleware honours filters correctly: a server-side
  filter on the same directory returns 2 of 231.

### Changed — breaking

- **`filesystem_listdir` now returns an envelope**, not a bare array:
  `{ path, count, truncated, next_offset, warning?, entries }`. A silent partial
  answer cannot be made safe while the response shape has nowhere to say so.
  Truncation is detected by over-fetching exactly one entry beyond the caller's
  limit, so `truncated` is a measurement rather than a guess, and `next_offset`
  advertises the continuation.
- This is a deliberately different decision from leaving `dataset_get`'s default
  shape alone above. That was a **response size** problem, a usability cost; this
  is a **correctness** problem, a wrong answer that reads as a right one. Breaking
  the shape is justified for the second and not the first.
- **`query_filters` is now a parameter**, applied server-side by middlewared
  *before* the limit, so filtering is not defeated by truncation.

### Verified live

Against the 231-entry directory that produced the report:

```
default          count=100 truncated=true  next_offset=100
limit=1000       count=231 truncated=false
server filter    count=2
paged via next_offset  231 rows, 231 unique, matches full listing
negative control count=0  truncated=false   (instrument discriminates)
```

Listing one set of 14 similarly named volumes among those 231 entries shows the
defect in one line:

```
default (100-entry) listing : 9 of 14 visible
full listing                : 14 of 14
order                       : not sorted — readdir order
```

`filesystem_stat` on one of the invisible five returns a real directory. The
listing said a volume was not there, and it was — in an arbitrary order that made
the gap look like a complete answer.

Three of the four originally reported symptoms reproduce exactly: the 100-entry
truncation, the dropped filter, and the readdir-order gap. **The fourth —
"`limit: 300` was also ignored" — does not reproduce**; an explicit limit is
honoured, then and now. The likeliest explanation is that the limit never reached
the handler, as a string instead of a number or nested where it was discarded —
**the same failure as the dropped filter, one parameter over**. Any parameter an
action does not declare, or declares with a different type, is dropped without a
word.

### Fixed

- **36 actions reported an enqueue as an outcome.** A `@job` middleware method
  returns a job id, a bare integer, not a result. Handlers that returned it
  unchanged meant a **failed operation read as success**: `dataset_unlock` with a
  wrong passphrase, `certificate_create`, `tunable_create`, `app_delete` and 32
  more all answered with a number that looked like an id and meant nothing about
  whether the work succeeded.
- This defect was found and fixed for the filesystem handlers in 1.1.1; the wider
  sweep found 36 more call sites. Of the 49 job calls in `src/tools/`, 10 were
  already correct and 3 sit inside tier-0 actions that are never registered.
- **The worst was a read, not a destructive action.**
  `dataset_encryption_summary` is a job whose result *is* the answer, so it
  returned an integer where a summary belonged. It now returns the real
  `{name, valid_key, locked, unlock_error, …}` record.
- Classification is not uniform, and the asymmetry is deliberate:
  - **18 use `awaitJobResult`** — bounded work where the outcome is the point
    (`dataset_lock`, `unlock`, `encryption_summary`, `service_start` / `stop` /
    `restart`, the `tunable_*` and `certificate_*` pairs, `mail_send`,
    `vm_restart`, `app_start` / `stop` / `delete`, `directory_services_update` /
    `leave`).
  - **18 use `describeAsyncJob`** — genuinely long work (`pool_create`,
    `export`, `replace_disk`, `update`, `boot_scrub`, `attach_disk`,
    `update_download`, `cronjob_run`, `rsync_task_run`, the five image-pulling
    `app_*` actions, `directory_services_cache_refresh`, and the two below).
- **`docker_config_update` and `vm_stop` are handles, not awaits.**
  `docker.update` re-initialises the apps pool and restarts the Docker daemon;
  against a store measured at 998.1 GB with 122 containers, 300 s is not a safe
  bound, and the false-failure case is the worst available — an operator reads
  "failed" on a pool migration that is still running, and retries it. `vm.stop`
  with `force: false` waits on **ACPI guest shutdown, which has no upper bound**.
  Returning a handle for a long job is never wrong; awaiting one is wrong exactly
  when it matters most.
- **Ambiguous cases default to `describeAsyncJob`.** `awaitJobResult` uses a
  300 s default which does not merely block — it then throws a **false failure for
  a job that is still running and will very likely succeed**. Mis-classifying fast
  work as async only costs verbosity.

### Added

- **`src/job-methods.ts`** — the 101 `@job` methods published by TrueNAS
  26.0.0-BETA.1, captured from `core.get_methods`. This is the one fact here that
  cannot be re-derived offline, since job-ness belongs to the running middleware.
  Flagged in the file as decay-prone and due for re-capture against a new TrueNAS
  major.
- A check that every call to a method in that set is wrapped, that
  `awaitJobResult` is always awaited and `describeAsyncJob` never is, with the
  tier-0 exclusion derived from `safety.ts` rather than hardcoded.

### Known limitation

`describeAsyncJob` hands back a `job_id` and **no registered action can poll
it** — nothing exposes `core.get_jobs`. Still an improvement over a bare integer,
but the handle is not yet usable from this server. (Fixed in 1.6.0.)

A `job_get` / `job_list` action was designed and deliberately not shipped here. A
job record embeds the calling credential, the arguments of the original call, and
free-text `error`, `exc_info` and `progress.description` fields in which
middlewared routinely includes a representation of those arguments. The response
filter is key-based and cannot see a secret inside a string, so a pass-through
action would leak, and `core.get_jobs` is cross-principal — every credential's
jobs, not the caller's. Adding it safely means a field allowlist projected in the
handler.

## [1.3.1] — 2026-09-25 — *never released; its content shipped in [1.4.0]*

**There is no `v1.3.1` tag and no `v1.3.1` release.** Tags go `v1.3.0` →
`v1.4.0`, so this section describes work that reached users under the v1.4.0
release of 2026-09-26, one day later. The heading is kept rather than folded
into 1.4.0 because the dates, the issue numbers and the advisory detail are the
record of what happened. No tag is being created to match it: one minted now
would claim a release date it never had.

Dependency security. No action-surface change, and no behaviour change to any
TrueNAS call.

### Fixed

- **Renovate had opened no pull requests on this repository, ever.**
  `renovate.json` extended a **private** shared preset while this repository is
  **public**, and the hosted Renovate app will not read a private preset for a
  public consumer, so it halted as a precaution on 2026-08-21 and stayed silent
  (#14). It fails toward the reassuring answer: **no pull requests looks exactly
  like nothing to update.** Five weeks later the tree carried 16 advisories.
- The decisive control is that the identical preset string resolves fine in the
  organisation's private repositories, which received Renovate pull requests
  after the failure here — repository visibility is the only variable that
  differs, so granting the app access to the preset repository is not the fix.
  The preset is now inlined, scoped to npm and GitHub Actions, which is both
  smaller and more correct: the shared preset is overwhelmingly Docker-datasource
  rules and this repository has no compose files.
- **16 advisories down to 2.** Both criticals and all seven highs cleared by
  `npm audit fix`, with no `--force` and no code change:
  - **`ws` 8.20.0 → 8.21.3** — the WebSocket transport under every TrueNAS call.
    The blocking advisory is the memory-exhaustion denial of service
    (`GHSA-96hv-2xvq-fx4p`, fixed in 8.21.0), not the uninitialized-memory
    disclosure, which is moderate and was already fixed in 8.20.1. A minor bump
    inside the existing `^8.18.0` range.
  - **`vitest` 3.2.4 → 3.2.7** — clears the critical UI-server file read.
- The two remaining advisories are one dev-only moderate requiring a vitest
  major, left deliberately: a major bump of the test runner to clear a build-host
  advisory is a worse trade than the advisory.

### Added

- **A dependency-audit job in CI, which is the actual fix.** Blocking on
  `npm audit --omit=dev --audit-level=high` — the runtime tree, which is what
  ships in the npm package and the container image — plus a non-blocking
  full-tree report in the run summary. Scoped to the runtime tree on purpose:
  gating on devDependency advisories fails the build for a test-runner issue
  that cannot reach production, and a gate that cries wolf is one somebody adds
  `continue-on-error` to.
- **If a genuinely unreachable advisory ever blocks a release, do not relax the
  level to `critical`** — that silently drops the whole `high` class, including
  the `ws` advisory this job exists for. Add a dated `overrides` entry so the
  exception stays visible. A check asserts this, and that the audit step carries
  no `continue-on-error`.
- **A weekly schedule on CI.** A push-triggered audit cannot see an advisory
  published against unchanged code, which is how most of this risk arrives.
- **`npm run type-check` in CI.** It was never there despite being documented.

### Fixed after review

- **`maxFragments: 0` pinned on the WebSocket client.** ws 8.21 introduced a new
  client-side `maxFragments` default of **16,384**: `maxPayload` bounds total
  size, this bounds how many frames one message may arrive in, and this server
  never opted into it. Measured across both versions: 16,384 fragments pass on
  8.20.0 and 8.21.3, while **16,385 passes on 8.20.0 and throws
  `WS_ERR_TOO_MANY_BUFFERED_PARTS` on 8.21.3**. A 9.4 MB unfragmented message is
  unaffected either way.
- TrueNAS would have to split one response into more than 16,384 frames to hit
  it, which was not observed — but the failure mode is the worst kind to
  diagnose: a socket error tears the connection and surfaces as intermittent
  failures across every action category, looking like a network or TrueNAS fault
  rather than a dependency default.

### Scope of the dependency change

The two named bumps come with **66 version changes, 61 removals and 3 additions**
in the lockfile. Most are transitive under `@modelcontextprotocol/sdk` (itself
unchanged) in the HTTP transport stack this server never imports. Two change the
**shipped artifact** and are worth naming: **`@yao-pkg/pkg` 6.15.0 → 6.22.0** and
**`@yao-pkg/pkg-fetch` 3.5.33 → 3.6.5**, the latter supplying the Node runtime
embedded in the released standalone binary. `npm run build:binary` was not
exercised in review, so the effect on that artifact is inferred from the lockfile
rather than built.

Note that the blocking audit is `--omit=dev`, which deliberately excludes the
toolchain that *builds* what ships — `esbuild` produces the container entrypoint
bundle and pkg-fetch the embedded runtime. That is not an argument for gating on
devDependencies; it is a limitation worth stating.

### Documented

- **`CLAUDE.md` no longer asserts a vulnerability count.** It claimed "0
  vulnerabilities" and was wrong by 16, including 2 critical, for an unknown
  period. It now points at the CI job, which re-derives the number.

## [1.3.0] — 2026-09-13

Five defects hit in a single live operator session against TrueNAS
26.0.0-BETA.1 — four fixed here, one upstream. The full write-up, including
which findings were reproduced live, read from upstream source, or inferred, is
in `docs/FIELD-REPORT-2026-09-13-live-defects.md`.

Minor rather than patch: three actions are added (`filesystem_get`,
`filesystem_put`, `system_mcp_version`), taking the registered surface from 270
to 273. No existing call's behaviour changes except `snapshot_list`, which now
returns the rows it should always have returned.

### Added

- **`filesystem_get` (tier 3) and `filesystem_put` (tier 2).** The category could
  describe a file but never read or write its contents, which pushed operators
  onto SMB with admin credentials and onto the web shell — an ergonomic gap with
  a security outcome. `filesystem.get` and `filesystem.put` are pipe-based `@job`
  methods and so are not callable over the WebSocket, so the server now also
  speaks HTTPS to middlewared's `/_upload` and `/_download` endpoints. Transfers
  are capped at 16 MiB, with `filesystem_get` defaulting to 1 MiB; the binding
  limit is the context window, not the NAS.
- `filesystem_get` returns UTF-8 text only when the bytes round-trip cleanly and
  base64 otherwise, so binary content is never silently mangled.
  `filesystem_put` validates `content_base64` before writing — Node discards
  invalid base64 characters rather than throwing, which would produce a truncated
  file reported as complete — and stats the file back afterwards.
- **`system_mcp_version` (tier 3)** reports *this server's* build, as distinct
  from `system_version`, which reports the NAS. The build string was already
  embedded and printed by `--version`, but nothing exposed it over the tool
  plane, so "which build is actually deployed?" could only be answered by
  exec-ing into the backend container. It is answerable even when TrueNAS is
  unreachable, which is when it is most needed.

### Fixed

- **`snapshot_list` sent no dataset filter to the server.** It applied the
  caller's `limit` and `offset` server-side and *then* filtered by dataset in the
  client, so the page was drawn from every snapshot on the pool and only
  afterwards narrowed. On a pool holding 2,513 snapshots, `limit: 50` returned
  `[]` for a dataset with 21 — and returned rows whenever that dataset happened
  to fall inside the fetched page, which is the whole of the reported
  intermittency. An empty result reads as a clean negative, so any existence
  check built on this action was unsound. The filter now goes to the server,
  where it has always worked.
- This had been recorded as a middleware defect. It was not: the middleware
  filter is correct and always was.
- **`user_create` and `user_update` rejected `/var/empty`**, the home directory
  TrueNAS itself assigns when `home` is omitted, and the value it uses for
  service and SMB-only accounts. The `/mnt/` guard is right for dataset and share
  paths and was applied one parameter too wide. `validateHomeDirectory` now
  mirrors the middleware's own rule — `/var/empty`, or an absolute path under
  `/mnt/` that is not the root of `/mnt` — while keeping the traversal, NUL-byte
  and colon checks. `validateTrueNASPath` is unchanged elsewhere.
- **`snapshot_task_run` now explains why it cannot work** instead of surfacing a
  bare `[EINVAL] 'PeriodicSnapshotTaskQueryResultItem' object is not
  subscriptable`, which reads like a caller mistake. It is an upstream Python
  `TypeError`: `pool.snapshottask.run` subscripts a value that is a pydantic
  model on this release. Fixed upstream in middleware commit `b237df99`
  (NAS-140147, 27.0.0-BETA.1); nothing here can make the 26.0 call succeed. The
  action raises a diagnosis naming the cause, the upstream fix version, the
  task's own configuration, and the constraint on the manual workaround.
- **No automatic fallback to `snapshot_create` was added, deliberately.**
  Retention is name-derived, not creator-derived: the snapshot owner is
  determined by whether its name parses against the task's `naming_schema` *and*
  the encoded timestamp falls on a slot the schedule would have fired. A snapshot
  created "now" is owned by no task and pruned by no lifetime, so a helpful
  fallback would silently fill the pool.

### Documented

- **File deletion is impossible through this API**, and that is now stated rather
  than left as an apparent gap in this server. All 781 methods
  `core.get_methods` reports on 26.0.0-BETA.1 were enumerated and searched: there
  is no unlink-equivalent under any name. `dataset_delete` destroys a whole
  dataset; the web shell is the only other route. A shell-exec workaround would
  render every other safety tier cosmetic and was rejected.

### Also fixed, found only by the live exercise

- **`waitForJob` could spin until timeout without ever connecting.** Its
  not-connected branch skipped the reconnect and deferred to the next `call()`,
  which assumes some later caller issues one. On the upload path nobody does:
  `putFileContent` reaches middlewared over HTTP, so a client whose WebSocket had
  never been opened sat in that branch for the whole timeout, **reporting failure
  for writes that had already succeeded on disk.** Measured: three uploads, three
  correct files, three `SUCCESS` job records, three reported timeouts.
- `waitForJob` now reconnects itself after the backoff sleep, and
  `putFileContent` opens the WebSocket before sending any bytes, which also fails
  fast on bad credentials.

### Two limitations the live exercise established

Both were read from the upstream code and assumed covered; measuring showed
otherwise.

- **`filesystem_put` creates missing parent directories.** `filesystem.put` calls
  `os.makedirs()`, so a mistyped path silently produces a directory tree instead
  of an error — and with no file-delete method available, the only clean undo is
  destroying the dataset.
- **The post-write `stat` does not detect a write beneath an unmounted dataset.**
  The bytes land on the underlying filesystem at the same path, so `stat`
  succeeds and the file vanishes when the dataset mounts. Detecting that needs a
  `mount_id` comparison against the dataset; not implemented, and now documented
  as a limitation rather than implied to be covered.

### Verified against a live system

Every fix was reproduced against TrueNAS 26.0.0-BETA.1. `filesystem_get` and
`filesystem_put` were exercised end to end against a purpose-made scratch dataset,
created and destroyed for the test: nine checks passing — UTF-8 round trip with
non-ASCII, append, overwrite, a 256-byte binary round trip covering every byte
value, octal `mode`, the `max_bytes` abort plus a larger cap succeeding, parent
auto-creation, and the confirm gate refusing an unconfirmed write.

## [1.2.1] — 2026-08-21

Patch. Additive parameters only — no action-surface change, and no change to
existing call behaviour.

### Fixed

- **`reporting_get_data` forwards `unit` and `page`.** Both were discarded before
  the call, so a caller paging backwards received correctly shaped data for the
  *last hour* with no indication the parameters were ignored. Verified against
  26.0.0-BETA.1: the query schema accepts both, and its `additionalProperties` is
  `false`, so middleware would have rejected them loudly — dropping them silently
  is the only reason it went unnoticed.
- Note that `page` is **not** an index: `unit: "HOUR", page: 3` returns the last
  *three hours*, not the third hour back. `unit` and `start`/`end` are mutually
  exclusive, and `page` requires `unit`; both are now rejected client-side with a
  clear message.

### Documented

- **Kernel log access is not possible**, recorded in `docs/TROUBLESHOOTING.md`
  rather than left as a future action. Of the 781 middleware methods on
  26.0.0-BETA.1, none expose the kernel ring buffer. The cgroup `memory.events`
  and `State.OOMKilled` substitute is documented in its place.
- **No memory, swap or ARC summary action will be added.** Memory and ARC compose
  from `reporting_get_data` in a single call, cheap now that `detail` defaults to
  `"summary"`, so a dedicated action would be redundant surface. Swap has no
  middleware source at all.

## [1.2.0] — 2026-08-21

Fixes the two `reporting_get_data` defects in
`docs/FIELD-REPORT-2026-08-21-reporting-and-diagnostics.md`. No action-surface
change: the tier counts and the 270 registered actions are unchanged. Minor
rather than major despite the default response shape moving, because the change
is additive with a documented opt-out. Verified against 26.0.0-BETA.1.

### Fixed

- **`reporting_get_data`'s `start` and `end` are satisfiable again.** They could
  not be supplied in any form: the Zod schema demanded a `string`, middlewared's
  query schema demands an **integer** epoch, and the value was forwarded verbatim
  — so a string returned `[EINVAL] query.start: Input should be a valid integer`
  and a number was rejected by the schema before the call. ISO 8601 was never
  converted despite the parameter description promising it. The only call that
  worked omitted both and returned a fixed last-hour window, which put any older
  incident out of reach. Both parameters now accept epoch seconds (number or
  string) and ISO 8601, and coerce to integer epoch seconds before the call. An
  inverted window is rejected up front instead of being passed upstream.

### Changed

- **`reporting_get_data` now returns a summary by default rather than the full
  series.** A two-graph, one-hour query returned 400,403 characters — 3,601
  points per graph at one-second resolution — while the `aggregations` block the
  response already carries is about 200 bytes and answers most diagnostic
  questions. The new `detail` parameter defaults to `"summary"`, which keeps
  `aggregations`, `legend`, `start` and `end`, drops `data`, and reports the
  elided row count as `data_points`.
- **This changes the default response shape.** Callers that parse `data` must
  pass `detail: "raw"` to restore the previous behaviour. `detail:
  "downsampled"` returns roughly `max_points` rows (default 120), bucketed to
  preserve per-bucket minima and maxima — a mean-based reduction would erase
  exactly the spikes and troughs these graphs get consulted for.
- `aggregate`'s description now states that it adds the `aggregations` block and
  does **not** reduce the size of `data`. The previous wording read as a
  downsampling control, which it never was.

## [1.1.2] — 2026-06-17

Bug-fix and hardening release. Closes a response-filter bypass that leaked
secrets in tool-call responses, makes the `confirm` gate satisfiable for create
and update actions, and corrects several forwarding bugs including a broken
`dataset_set_permissions`. No actions removed; tier counts shift to 93 tier 2
and 157 tier 3. Verified against 26.0.0-BETA.1.

### Security

- **Sensitive fields are now redacted from action responses.** The response
  filter ran over the MCP envelope, but every action handler serialized its
  payload into `content[].text` with `JSON.stringify` *before* the registry
  filtered it — so sensitive keys sat inside an opaque string and shipped through
  unredacted. A VM display password was observed in cleartext in a `vm_list`
  response. `registry.execute` now re-parses each JSON text block, filters it and
  re-serializes; non-JSON text such as a confirm-gate warning is untouched.
  Resource reads were already filtered correctly.
- The earlier filter tests exercised the matcher in isolation, which is why the
  bypass went unnoticed; coverage now runs the whole response pipeline.

### Fixed

- **The confirm gate is satisfiable again for create and update actions.** The
  safety wrapper read `confirm` from `params` to clear a tier-1 or tier-2 gate
  but stripped only `reason` before dispatch, so `confirm` was forwarded into the
  upstream call. Handlers that build their payload from named fields were
  unaffected, but handlers that forward the whole params object — the share
  families, the `*_config_update` family, `user_update` and peers — leaked it
  into a strict middleware model and failed with `[EINVAL] data.confirm: Extra
  inputs are not permitted`, leaving **no invocation that both cleared the gate
  and produced a valid payload**. `confirm` is now stripped before dispatch
  unless the handler declares it in its own schema.
- **`vm_device_create` and `vm_device_update` build the device payload the
  middleware expects.** The handlers forwarded the device type as a top-level
  `dtype`, but the API folds it into `attributes`: it rejects a top-level copy
  while requiring `attributes.dtype`, so no invocation succeeded. `dtype` stays
  the top-level field for callers; the handler folds it into `attributes` and
  sends no top-level copy.
- **`vm_create` and `vm_update` tolerate the underscore `cpu_mode` spelling.**
  The TrueNAS enum is hyphenated (`HOST-MODEL`, `HOST-PASSTHROUGH`); callers
  copying `HOST_MODEL` from older documentation hit `[EINVAL]`. The handlers now
  normalise the separator and case before the call.
- **`dataset_set_permissions` works again.** It routed to `filesystem.setperm`,
  an `@job` method, but sent the bare dataset name as `path` where setperm needs
  the on-disk `/mnt/` path, forwarded fields the strict model rejects, never
  validated the path, and did not await the job — so a failure read as success.
  It now mirrors `filesystem_set_permissions`: resolve the mountpoint, validate,
  send only `{path, mode, uid, gid, options}`, and await the job.
- **`replication_restore` validates `target_dataset`** like every other
  dataset-bearing handler; it was the one gap.
- **`vm_display_uri` no longer builds a dead options object** or sends
  `{ protocol: undefined }`.
- **`alertservice_test` strips the server-managed `id`** from the fetched service
  before calling the strict `alertservice.test`, which rejects it.

### Added

- **`confirm` is now a first-class top-level dispatcher field**, mirroring
  `reason`, so the safety flag has a clean control channel instead of being
  buried in `params`. Supplying it inside `params` still works; the top-level
  field is preferred and overrides a nested value.

### Changed

- **`vm_create` and `vm_update` validate the VM name locally.** TrueNAS allows
  only letters, digits and underscores in a VM name; a hyphenated name failed
  with a server-side `[EINVAL]` whose message understated the real charset. A
  name check now rejects disallowed characters before the round trip.
- **`vm_device_create` discovery lists complete per-type attributes**, including
  the DISK zvol-creation fields, and notes that `dtype` is supplied top-level.
- **`vm_update` mirrors `vm_create`'s constraints** on `vcpus`, `cores`,
  `threads` and `memory`, so zero, negative and fractional values are caught at
  the client boundary instead of upstream.
- **Long-running `@job` actions return a structured descriptor**, not a bare job
  id: `replication_run`, `cloudsync_run`, `cloud_backup_run`, `update_apply`,
  `disk_wipe` and `pool_scrub` now return `{ job_id, state, note }`, so the
  outcome-not-yet-known nature is explicit. Quick `@job` writes still await.
- **Unknown params are dropped centrally.** Registry validation switched from
  `.passthrough()` to `.strip()`, so any key not in a handler's schema is removed
  before dispatch, generalising the `confirm` and `reason` strip to the whole
  stray-key class. The now-redundant `system_general_update` field allowlist was
  removed.
- **Safety-tier consistency.** iSCSI `*_create` and `*_update` are now tier 2
  like the SMB and NFS share creates, since an extent provisions block storage,
  and the `*_run` family is uniformly tier 2.
- **`awaitJobResult` and `describeAsyncJob` extracted** to `src/job-utils.ts`.

## [1.1.1] — 2026-06-13

Bug-fix release carrying the TrueNAS 26.0.0-BETA.1 field-report fixes (identical
code to the withdrawn 1.0.1 below). No new actions, no schema changes, no
breaking changes. Triage record in
[`docs/FIELD-REPORT-2026-06-12-truenas-26.md`](./docs/FIELD-REPORT-2026-06-12-truenas-26.md).

**Version note.** This is numbered 1.1.1, not 1.0.1, to sort above a `1.1.0`
container image that was still in service. The 2026-05-01 history rewrite
consolidated the old pre-release `1.0.0`, `1.0.1` and `1.1.0` tags into the
single public `1.0.0`, but the old images outlived their git tags, leaving an
orphaned `:1.1.0` carrying pre-fix code on the same 270-action surface. A patch
cut as `1.0.1` would therefore have been numerically *below* a deployed image.
`1.1.1` is the same fixes renumbered to a clean monotonic bump, and the code is
a superset of that orphaned `1.1.0`, so upgrading adds the fixes with no surface
loss. The `1.0.1` tag and release are withdrawn.

### Fixed

- **API errors no longer collapse to "API call failed."** middlewared's DDP error
  payload carries `errname`, a multiline `reason` and an errno, not the generic
  `message` and `code` shape the client expected — so every middleware error
  rendered as the bare fallback string, losing a live `EZFS_EXISTS`.
  `formatDDPError()` now surfaces `errname` and the first line of `reason`; the
  legacy shape still works.
- **Filesystem write handlers no longer report false success.**
  `filesystem.chown`, `filesystem.setperm` and `filesystem.setacl` are `@job`
  methods, and the handlers returned the enqueued job id as success without
  waiting, so a failed job was invisible. They now wait for the job and surface
  its terminal state — a FAILED or ABORTED job is an error, not a success.
- **`filesystem_mkdir` verifies the directory exists after creating it** and
  errors with a post-write-verification message when it is absent: the case where
  a write succeeds against an unmounted parent dataset and lands nowhere.
- **`dataset_create` warns when the new dataset is left unmounted.**
  26.0.0-BETA.1 was observed creating the ZFS dataset and then failing before
  mount; the handler now stats the returned mountpoint and appends an explicit
  created-but-unmounted warning instead of a clean success.
- **Discovery errors no longer render an empty action list.** `execute()` with an
  unknown category produced `Available: ` with nothing after it. Unknown
  categories now list the valid categories, and an unknown action in a valid
  category lists that category's actions.

### Changed

- **Category-list discovery output points callers at `system_version`**, since
  TrueNAS API behaviour differs across major versions.

[1.1.2]: https://github.com/staticrevolution-com/sr-truenas-mcp/releases/tag/v1.1.2
[1.1.1]: https://github.com/staticrevolution-com/sr-truenas-mcp/releases/tag/v1.1.1

## [1.0.1] — 2026-06-13 — *withdrawn, superseded by [1.1.1]*

Originally cut as the field-report bug-fix release, before it was found that a
`1.1.0` image was still in service (see the version note above). Re-released
unchanged as **1.1.1** so the version sorts above it. Do not deploy `1.0.1`; it
exists only as a historical record, and the code is identical to 1.1.1.

[1.0.1]: https://github.com/staticrevolution-com/sr-truenas-mcp/releases/tag/v1.0.1

## [1.0.0] — 2026-05-01

First public release. Forked from
[`spranab/truenas-mcp`](https://github.com/spranab/truenas-mcp); the transport
is migrated from TrueNAS REST API v2.0 to WebSocket JSON-RPC 2.0 (DDP), and the
safety surface, response filtering, validation, tests and CI are written
independently for this repository. The architecture and the module layout under
`src/tools/` are inherited from upstream.

The development log of the work that became this release is preserved in
[`PLAN-v1.0.0.md`](./plans/PLAN-v1.0.0.md). Pre-release tags `v1.0.0`, `v1.0.1`
and `v1.1.0` were consolidated into this single public release on 2026-05-01.

### Added

- **Transport.** Full migration from TrueNAS REST API v2.0 to WebSocket JSON-RPC
  2.0. 270 of 273 upstream actions mapped one-to-one to WebSocket methods.
- **Four-tier safety classification** (`src/safety.ts`):
  - **Tier 0** (8 actions, never registered): `system_reboot`,
    `system_shutdown`, `truenas_api_call`, `cronjob_create`, `cronjob_update`,
    `initshutdown_create`, `initshutdown_update`, `system_config_upload`.
  - **Tier 1** (20 actions, require `confirm: true` and `reason`): pool, disk and
    dataset destruction, system config download, network commit, boot environment
    changes.
  - **Tier 2** (81 actions, require `confirm: true`): service stop and restart,
    share CRUD, user and group CRUD, certificate CRUD, cloud sync delete.
  - **Tier 3** (169 actions, no gate): reads, queries and safe creates.
- **Centralized safety enforcement** in `src/registry.ts` — tier check, Zod
  validation and response filtering, fail-closed at registration.
- **Layered response filter** in `src/filters.ts` — 57 exact key matches, 9
  suffix patterns (`_password$`, `_token$`, `_secret$`, `_passphrase$`,
  `_seed$`, `_private_key$`, `_credentials$`, `_pin$`, `_passwd$`) and a
  15-entry `NEVER_REDACT` allowlist for benign `*_key` identifiers and
  public-key material.
- **Path validation** (`validateTrueNASPath`) — must start with `/mnt/`, no
  `..`, no null bytes. 23 call sites.
- **Dataset-name validation** (`validateDatasetName`) — charset
  `[a-zA-Z0-9._:/-]`, max 255 characters, no `..`, no null bytes.
- **Schema tightening** on high-risk methods: `pool.create`,
  `pool.dataset.create`, `pool.dataset.update`, `replication.create`,
  `sharing.smb.create`, `vm.create`, `vm.device.create`, `interface.create`,
  `disk.wipe` and `system.general.update`. Strict enums and patterns replace
  permissive `Record<string, unknown>`.
- **Per-connection TLS settings** — no mutation of
  `process.env.NODE_TLS_REJECT_UNAUTHORIZED`.
- **`destructiveHint: true`** on the `truenas` tool, plus per-action
  `destructive: true|false` markers in `listActions()` output.
- **UUID request ids** in the WebSocket client, replacing incrementing integers.
- **Optional periodic keepalive ping** (`TRUENAS_KEEPALIVE_INTERVAL_MS`, default
  `0`, disabled). Useful only where the backend is held open across calls; a
  gateway that spawns a fresh backend per request tears the session down anyway.
- **Structured stderr logging** gated by `TRUENAS_LOG_LEVEL`
  (`error` | `warn` | `info` | `debug`), in JSON-line format. It never logs
  parameters or response bodies.
- **A pre-flight health check at startup** — connect, authenticate and issue a
  trivial read before announcing MCP capabilities. Bypassable with
  `TRUENAS_SKIP_PREFLIGHT=1`.
- **CLI flags** — `--version` / `-v`, with the build SHA injected at bundle time
  (`<pkg.version>+<git-short-sha>[.dirty]`), and `--help` / `-h`.
- **A standalone Linux x64 binary** built with esbuild and `@yao-pkg/pkg`.
- **MCP Resources** — 12 read-only resources for at-a-glance system state.
- **CI** — build, test and audit on push and pull request; the release workflow
  attaches the binary tarball, its SHA-256, an SBOM and the npm package.
- **`npm run audit:counts`** — prints structural counts (filter sizes, per-tier
  action counts, validation call sites), and a check that fails if the
  documentation's numerical claims drift from the source.

### Changed

- **License**: PolyForm Noncommercial 1.0.0 — source-available, free for
  personal, educational, governmental and research use; commercial use requires a
  paid commercial license. Upstream MIT attribution is preserved in
  [`NOTICES`](./NOTICES).
- **The WebSocket client is hardened against three races:**
  - **A late-response settlement guard.** Each pending request carries a
    `settled` flag, and both the timer and message paths route through a single
    state-transition function.
  - **A send-error orphan fix.** The pending entry is recorded before `ws.send()`,
    and a synchronous send error is caught and rejected rather than orphaned.
  - **Reconnect cleanup preserves idempotent callers.** Read methods (`*.query`,
    `*.get_instance`, `*.config`, `core.get_jobs`) auto-retry on reconnect;
    everything else throws `ReconnectAborted`.
- **Job polling** uses exponential backoff (1 s, factor 1.5, cap 15 s) and skips
  polls while the WebSocket is disconnected.
- **Resource fan-out** uses `Promise.allSettled`, so a single failed source no
  longer blackholes the whole resource read; failed sources surface in an
  `_errors` field.
- **`src/mcp-adapter.ts` is the only runtime importer of SDK symbols**; every
  other file uses `import type`.

### Removed

- **Upstream's `truenas_api_call` raw-REST escape hatch.** With it present, every
  other safety gate is cosmetic.
- The `api` category from the action namespace.

### Fixed

- All 3 moderate transitive advisories (`hono`, `@hono/node-server`, `postcss`)
  cleared with lockfile-only updates.
- Path-validation gaps on `dataset_create` and `replication_create`.
- The integration tool-count assertion is self-maintaining
  (`tools.size + BLOCKED.size === ACTION_TIERS.size`).

### Deferred

- **Sigstore artifact attestations** (`actions/attest-build-provenance`,
  `actions/attest-sbom`) require either a paid GitHub plan or a public
  repository. The SBOM ships; attestations re-enable now that the repository is
  public, with instructions commented in `release.yml`.

[1.0.0]: https://github.com/staticrevolution-com/sr-truenas-mcp/releases/tag/v1.0.0
