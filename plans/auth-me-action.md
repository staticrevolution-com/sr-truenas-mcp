# Expose the authenticated credential's own roles

**Status:** designed, not started. Next small item after 2.0.0.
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

⚠ **Confirm the shape against the live box before building**, and against the
version in use — this server already carries one case (`disk.query`'s `pool`
field) where a documented field is present and useless, and one
(`pool.dataset.query` omitting `ix-apps`) where the obvious call does not see
what it appears to. Do not design the response filter from the method name.

## Shape

One tier-3 read in the `system` category:

- `system_whoami` — no parameters. Returns the credential's roles, its kind
  (API key or user), and whether it is privileged, and nothing else.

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
