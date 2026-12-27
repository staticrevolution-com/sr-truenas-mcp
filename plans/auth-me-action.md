# Expose the authenticated credential's own roles

**Status:** done. Shipped in #118 (`359dbbd`), shape confirmed against a live
server before it was built. Not in a release yet; it rides with the next one.
**Closes:** the open-plan entry on proving a read-only deployment's premise.

## Why

`TRUENAS_READ_ONLY` constrains **this server**, not the API key. The two are
meant to fail in opposite directions — the server withholds everything that
changes anything, and the key is expected to be a `READONLY_ADMIN` one, so a
defect in either is caught by the other.

Only one of them is exercised. The manual read-only check (#76, and the 2.0.0
pre-release run) drives the server with `--read-only` and confirms it offers no
write actions. Nothing confirms the key. A deployment that believes it is
read-only because the flag is set, while holding a full-admin key, passes every
check we have — and the gap is invisible precisely because the visible half
passes.

⚠ The failure is quiet and asymmetric: the flag can be removed by a later
operator, or an action can be misclassified, and then the key is the only thing
left. A premise nothing measures is an assertion.

## What the middleware offers

`auth.me` returns the authenticating credential's own record, including its
roles. No registered action exposes it; the middleware publishes it and this
server simply does not ask.

✅ **Shape confirmed against a live TrueNAS 27.0 before building.** Two things
the method name would not have told anyone, and neither would reading the docs:

⚠ **The roles are not a plain array.** They arrive wrapped as
`privilege.roles` → `{"$set": [...]}`. A direct read of `privilege.roles` yields
an **object**, so every `includes("FULL_ADMIN")` against it returns `false` —
and for a check asking whether a key is over-privileged, `false` is the
reassuring answer. The handler accepts both shapes and reports an unrecognised
one as unknown rather than as empty.

⚠ **The reply carries a TOTP enrolment URI.** `two_factor_config.provisioning_uri`
is an `otpauth://` URI whose query string **contains the shared secret**, so the
URI *is* the secret. It was **`null`** on the system this was measured against —
which is the whole lesson: a filter rule derived from observed replies alone
would have been written, tested green, and shipped the hole, because the field
that needed covering was empty in the sample. It is now named explicitly in
`src/filters.ts`, where no suffix pattern reached it (`webhook_url` was the only
other URL-shaped entry, and it is exact).

The reply also carries the account's `sid` and an `attributes` blob of UI
preferences. None of this is reachable through any other registered action —
`user.query` returns only the boolean `twofactor_auth_configured` — so this was
a hazard for the new action, **not** a defect in a shipped one.

## Shape, as built

One tier-3 read in the `system` category:

- `system_whoami` — no parameters. Returns the sorted role list, `role_count`,
  `has_full_admin`, `has_readonly_admin`, `method_allowlist_unrestricted` and a
  note. Nothing else.

⚠ **Every one of those is `null` when the answer could not be read, never
`false`.** A caller writing `if (!has_full_admin)` must not be told "no" by a
reply that failed to parse — which is the precise failure this action exists to
prevent, so returning `false` there would have reproduced it. Four cases count as
unreadable: an unrecognised wrapper, no `privilege` object, a `null` reply, and a
list containing non-strings.

⚠ **`method_allowlist_unrestricted` is `null` on an unreadable allowlist too**,
because `false` there would read as *a fence is in force* — inventing a
protection nobody established. Where it is readable, `false` means only that no
wildcard entry was found: `privilege.allowlist` appears in **no published method
schema** (`ui_allowlist` on `system.general.config` is a list of IP addresses and
a different field), so the forms that actually restrict a method are undocumented
and are not inferred.

Built as an **allowlist of the few fields the question needs**, never as the
upstream record with sensitive names removed — a credential record is the worst
possible place to rely on a field-name filter having heard of everything in it.

**Named for what it answers, not for the method it calls.** `auth_me` would read
as an authentication action and invite someone to look for `auth_login` beside
it; there is none, and tier 0 exists to keep it that way.

## What it must not return

The response is a credential record, so this is a filtering question before it
is a feature.

- **No key material, hash, or salt.** `filterSensitiveFields` covers the names
  it knows; assert the specific ones here rather than trusting the general
  matcher, since a credential record is exactly where an unrecognised name
  costs most.
- ⚠ **Watch for a bare string.** The scalar-result rule in `src/tools/jobs.ts`
  exists because the field-name filter is structurally unable to redact a value
  with no field name. If any leaf of this record is a bare token, the same shape
  rule applies — withhold, do not filter.
- **No session or request identifiers** beyond what the roles question needs.

## The gate this exists to enable

The point is not the action; it is the check it makes possible. Extend the
read-only integration run with a leg that asserts the key's roles **include**
`READONLY_ADMIN` and **exclude** `FULL_ADMIN`.

⚠ Assert both directions. An empty or unparsed role list satisfies "does not
include `FULL_ADMIN`" trivially, so a broken read would report the safest
possible answer — the same way the first 2.0.0 read-only sweep reported zero
writes while silently skipping two whole categories. Assert the list is
non-empty first, then its contents.

## Scope

Small: one action, one handler, one filter assertion, one integration leg. The
work is in the filtering and in the two-sided assertion, not in the call.
