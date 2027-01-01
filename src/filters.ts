/**
 * Response filtering — redact sensitive fields from TrueNAS API responses
 * before returning them to the MCP client.
 *
 * Matching is layered: NEVER_REDACT > exact key > suffix pattern. All
 * comparisons are case-insensitive. Public-key material and password-policy
 * descriptors are explicitly allowlisted so legitimate reads (e.g. user.query
 * with sshpubkey, last_password_change) keep working.
 */

export const SENSITIVE_KEYS = new Set<string>([
  // Passwords (exact)
  "pass",
  "password",
  "passwd",
  "new_password",
  "old_password",
  "monpwd",
  "v3_password",
  "v3_privpassphrase",
  "binddn_password",
  "bind_password",
  "bindpw",
  "encryption_password",
  // Keys (exact). Suffix /_key$/ is deliberately not used — too many benign
  // *_key fields (id_key, pool_key, vdev_key, routing_key already-named).
  "privatekey",
  "private_key",
  "encryption_key",
  "key",
  "api_key",
  "api_token",
  "access_key",
  "access_key_id",
  "secret_key",
  "secret_access_key",
  "aws_secret_access_key",
  "application_secret",
  "application_credential_secret",
  "host_key",
  "client_key",
  "server_key",
  "stored_key",
  "passkey",
  "routing_key",
  // Secrets & tokens (exact)
  "secret",
  "secretseed",
  "secret_seed",
  "peersecret",
  "client_secret",
  "oauth_client_secret",
  "mfa_secret",
  "token",
  "auth_token",
  "reconnect_token",
  "otp_token",
  "bot_token",
  "digitalocean_token",
  "webhook_url",
  // Cryptographic material / one-time codes (exact)
  "salt",
  "iv",
  "nonce",
  "signature",
  "recovery_code",
  "recovery_codes",
  // A TOTP enrolment URI carries the shared secret in its query string, so the
  // URI is the secret. No suffix pattern here matches a name ending `_uri`, and
  // it was null on the system it was measured on — hence named, not observed.
  "provisioning_uri",
  // Password hashes
  "unixhash",
  "smbhash",
  "nt_password",
  "lm_password",
  // SNMP
  "community",
  // Passphrase
  "passphrase",
]);

/**
 * Key-NAME patterns, catching new/unknown sensitive fields without requiring an
 * exact-list update. Most are anchored at the end with a leading underscore to
 * avoid over-matching (e.g. `_key$` is intentionally absent — id_key, pool_key,
 * vdev_key are not secrets). One is anchored at both ends; see its comment.
 */
export const SUFFIX_PATTERNS: RegExp[] = [
  /_password$/i,
  /_passwd$/i,
  /_passphrase$/i,
  /_token$/i,
  /_secret$/i,
  /_seed$/i,
  /_private_key$/i,
  // SSH host private keys: `host_dsa_key`, `host_ecdsa_key`, `host_ed25519_key`,
  // `host_rsa_key`. Upstream marks a certificate's `privatekey`, and every
  // cloud-credential attribute, as secret so the value never leaves the server.
  // It does not mark these, so this record really does carry key material.
  //
  // ⚠ And the value layer could not see it. The service stores each key as the
  // base64 encoding of the whole key file, so the value holds no `-----BEGIN`
  // header and the PEM patterns never matched. Until this rule existed these
  // four fields had NO cover of any kind: not the name layer, which lacked
  // them, and not the value layer, which was looking for the wrong form. The
  // `base64-encoded private key file` value pattern now covers the other side.
  // Both layers are needed, because either one alone has been wrong here.
  //
  // Anchored at BOTH ends, unlike every other rule here, and that is the point:
  // the same record carries `host_ecdsa_key_pub` and `host_ecdsa_key_cert_pub`,
  // which are PUBLIC and must survive. A bare `_key$` rule would take those with
  // it, along with the benign `*_key` identifiers the allowlist exists for —
  // which is why `_key$` is still absent. Requiring an algorithm segment also
  // leaves `host_key` to the exact list, where it already is.
  //
  // `\w+` rather than a `[...]` character class on purpose: the counters in
  // `scripts/audit-counts.mjs` and `doc-sync.test.ts` capture this array with
  // a non-greedy `[\s\S]*?` up to the first `]`, so a class here truncates the
  // body and the count silently drops — it went 9 -> 7, and had the docs been
  // updated to match, the gate would have passed while the docs lied. The test
  // `counter agrees with the array itself` now pins that.
  /^host_\w+_key$/i,
  /_credentials$/i,
  /_pin$/i,
];

/**
 * Allowlist — never redact, even if matched by exact set or suffix pattern.
 * Two categories:
 *   1. Benign *_key fields (defensive — _key$ is already not a suffix rule,
 *      but listed here in case a future rule change affects them).
 *   2. Password-policy descriptors and public-key material that surface in
 *      user.query / sshkey / cert reads. These are not secrets — public keys
 *      are access-control-relevant but designed to be shareable.
 * NEVER_REDACT wins over both EXACT and SUFFIX matches.
 */
export const NEVER_REDACT = new Set<string>([
  // Benign *_key identifiers
  "id_key",
  "pool_key",
  "vdev_key",
  "device_key",
  // Password-policy descriptors (booleans, dates, ints — not secrets)
  "password_disabled",
  "password_history",
  "password_age",
  "password_change_required",
  "min_password_length",
  "max_password_age",
  "last_password_change",
  "ssh_password_enabled",
  // Public key material (access-control-relevant, not secret)
  "public_key",
  "sshpubkey",
  "authorized_keys",
]);

const REDACTED = "[REDACTED]";

/**
 * Decide whether a key name should have its value redacted.
 * Order: NEVER_REDACT > exact match > suffix pattern.
 */
/**
 * Credential-shaped VALUES, for the secrets a field-name filter cannot see.
 *
 * **Why values at all.** `filterSensitiveFields` matches field NAMES. A
 * secret with no field name — a bare string result, a line inside an error
 * message, a traceback frame quoting the arguments that caused it — has nothing
 * to match, so the filter is structurally incapable of touching it. That was
 * recorded in `src/tools/jobs.ts` as a known residual, deliberately deferred.
 * This closes it for the shapes that can be recognised honestly.
 *
 * **Every pattern here is a known credential FORMAT. There is deliberately no
 * entropy or length heuristic, and that is a measured decision, not caution.**
 * Against the real responses of 83 tier-3 read actions on a live TrueNAS 27.0
 * system, these patterns produced **zero** matches, while the generic
 * candidates that were tried alongside them produced:
 *
 *   - `[0-9a-f]{32,}`      → 51 hits (container image digests, internal ids)
 *   - `[A-Za-z0-9+/]{40,}` → 500 hits
 *   - `[A-Za-z0-9]{24,}`   → 159 hits (app ids, dataset path components)
 *
 * Those 51 are hits across those reads, not within one of them; the
 * per-response distribution was not recorded. A filter that redacts container
 * image digests at that rate is a filter somebody turns off, and then the
 * field-name layer goes with it. The
 * floor to protect here is "never mangles a normal read", because a scrubber
 * that cries wolf costs more than the gap it closes.
 *
 * So the deal this makes is explicit: it catches secrets that LOOK like
 * credentials from a service that publishes a format. It does not catch an
 * arbitrary high-entropy string, and nothing here should be read as claiming
 * otherwise.
 */
export const SECRET_VALUE_PATTERNS: { name: string; pattern: RegExp }[] = [
  // A private key block. Matched from the header to the footer so the body
  // goes with it; `PRIVATE` is required, so public keys and certificates are
  // untouched by construction (they are allowlisted by name, too).
  {
    name: "private key block",
    // The body is length-bounded. `[\s\S]*?` with no bound is an unbounded
    // scan from every `-----BEGIN` that has no matching `-----END`, and the
    // text this runs over can be megabytes. 16 KiB covers an RSA-4096 PEM
    // several times over; a longer block is caught by its header alone
    // through the second pattern below.
    pattern:
      /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]{0,16384}?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/g,
  },
  // Backstop for a private key block that is larger than the bound above, or
  // truncated before its footer: the header alone is enough to know a key was
  // there, and leaving the body in because the footer was missing would be the
  // worst possible outcome of a length bound.
  {
    name: "private key header",
    pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g,
  },
  // A private key FILE, base64-encoded whole. Not a theoretical shape: the SSH
  // service stores each host key by reading the file and encoding it
  // (`base64.b64encode(f.read())`) and hands that string back on read, so the
  // armour the two patterns above look for is NOT PRESENT in the value. They
  // match the PEM form; the server does not send the PEM form.
  //
  // Base64 is position-dependent and a key file starts at byte 0, so a prefix
  // of the encoding is fixed. Each alternative is the encoding of the longest
  // 3-byte-aligned prefix of one header form that still reaches `PRIVA` —
  // which is what separates a private key from a `CERTIFICATE` or a
  // `PUBLIC KEY`, both of which share the `-----BEGIN ` start and are asserted
  // against this rule in the tests. The public halves of these same records
  // (`*_key_pub`, `*_key_cert_pub`) are base64 too, so discriminating on more
  // than the shared prefix is what keeps them readable.
  //
  // The trailing run takes the rest of the blob so the BODY goes with the
  // header, and is bounded for the reason every quantifier here is bounded.
  {
    name: "base64-encoded private key file",
    pattern:
      /LS0tLS1CRUdJTiB(?:QUklW|PUEVOU1NIIFBSSVZB|SU0EgUFJJ|FQyBQUklW|EU0EgUFJJ)[A-Za-z0-9+/=]{0,65536}/g,
  },
  // A TrueNAS API key: `<id>-<long alnum>`. The most important one here, since
  // it is this server's own credential and the middleware audit log stores it
  // in plaintext — so any action that surfaces audit text can carry one.
  { name: "TrueNAS API key", pattern: /\b\d{1,6}-[A-Za-z0-9]{40,}\b/g },
  { name: "Anthropic key", pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}/g },
  { name: "OpenAI-style key", pattern: /\bsk-[A-Za-z0-9]{20,}/g },
  {
    name: "GitHub token",
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  },
  { name: "Slack token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g },
  { name: "GitLab token", pattern: /\bglpat-[A-Za-z0-9_-]{16,}/g },
  { name: "AWS access key id", pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "Hugging Face token", pattern: /\bhf_[A-Za-z0-9]{20,}/g },
  // Three dot-separated base64url segments beginning with a JSON header. Two
  // segments is NOT a JWT and is not matched — which is what keeps this away
  // from this server's own two-segment confirm_token.
  {
    name: "JWT",
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  },
  // A password inside a connection string: scheme://user:pass@host. Only the
  // password is replaced, so the user and host stay readable — a redacted URL
  // that no longer says which host it pointed at is a worse diagnostic.
  {
    name: "URL credential",
    // EVERY quantifier here is bounded, and that is not stylistic.
    // `[a-z][a-z0-9+.-]*:\/\/` is catastrophic on large input: a long run of
    // letters matches, fails to find `://`, and the engine retries from the
    // next offset — quadratic in the length of the text. Measured: scrubbing
    // a 256 KiB response with the unbounded form did not finish in two
    // minutes, which on a server is a denial of service delivered by its own
    // redactor. A scheme is at most a few characters; userinfo is bounded
    // generously.
    pattern: /([a-z][a-z0-9+.-]{0,30}:\/\/[^\s/:@"]{1,256}:)([^\s/:@"]{1,256})(@)/g,
  },
];

/** What a scrubbed value is replaced with, naming the pattern that fired. */
const scrubbedWith = (name: string) => `[REDACTED: ${name}]`;

export interface ScrubResult {
  text: string;
  /** One entry per pattern that fired, with a count. Empty when nothing did. */
  hits: { name: string; count: number }[];
}

/**
 * Replace credential-shaped substrings in free text.
 *
 * Used on text this filter cannot otherwise reach: a middleware error message,
 * a warning, a string leaf anywhere in a response. Returns the hits as well as
 * the text so a caller can say that something was scrubbed rather than quietly
 * handing back altered output.
 */
export function scrubSecretValues(text: string): ScrubResult {
  let out = text;
  const hits: { name: string; count: number }[] = [];

  for (const { name, pattern } of SECRET_VALUE_PATTERNS) {
    // A fresh RegExp per call: a module-level /g regex carries `lastIndex`
    // between calls, so sharing one makes the SECOND call on the same input
    // start mid-string and miss. That failure is intermittent and
    // input-order-dependent, which is the worst kind to have in a redactor.
    const re = new RegExp(pattern.source, pattern.flags);
    let count = 0;
    out =
      name === "URL credential"
        ? out.replace(re, (_m, prefix: string, _pw: string, at: string) => {
            count += 1;
            return `${prefix}${scrubbedWith(name)}${at}`;
          })
        : out.replace(re, () => {
            count += 1;
            return scrubbedWith(name);
          });
    if (count > 0) hits.push({ name, count });
  }

  return { text: out, hits };
}

export function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (NEVER_REDACT.has(lower)) return false;
  if (SENSITIVE_KEYS.has(lower)) return true;
  for (const pattern of SUFFIX_PATTERNS) {
    if (pattern.test(lower)) return true;
  }
  return false;
}

/**
 * Deep recursive redaction of sensitive fields in API response data.
 * Replaces values of known sensitive keys with "[REDACTED]".
 * Handles objects, arrays, and nested structures. Primitives pass through unchanged.
 */
export function filterSensitiveFields(data: unknown): unknown {
  if (data === null || data === undefined) return data;

  if (Array.isArray(data)) {
    return data.map(filterSensitiveFields);
  }

  if (typeof data === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
      if (isSensitiveKey(key) && value !== null && value !== undefined) {
        result[key] = REDACTED;
      } else {
        result[key] = filterSensitiveFields(value);
      }
    }
    return result;
  }

  // Value-level scrubbing for a string leaf, whatever its field is called.
  // This is the layer that reaches a secret under an unrecognised name — the
  // residual the field-name filter structurally cannot cover.
  if (typeof data === "string") {
    const scrubbed = scrubSecretValues(data);
    return scrubbed.hits.length > 0 ? scrubbed.text : data;
  }

  return data;
}

/**
 * Default ceiling on a single response, in bytes.
 *
 * **Measured against real reads before being chosen.** On one production
 * system, of 83 tier-3 read responses, three stood out — `dataset_list`,
 * `app_available` and `snapshot_list`, all between roughly 1 MiB and 3.5 MiB —
 * and the fourth largest was 76 KiB.
 *
 * Those three are routine, correct reads, and `dataset_list` is about as
 * routine as this server gets, so the cap has to sit above the long tail
 * rather than below them. Any cap between 76 KiB and roughly 1 MiB refuses
 * exactly those three and passes the other 80, so the measurement does not by
 * itself pick a figure in that range; 256 KiB is chosen for room above the
 * 76 KiB fourth-largest, so ordinary growth does not start refusing reads that
 * are fine today.
 *
 * Override with `TRUENAS_MAX_RESPONSE_BYTES`; `0` disables the cap.
 *
 * Override with `TRUENAS_MAX_RESPONSE_BYTES`; `0` disables the cap.
 */
export const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024;

/**
 * How much of an over-cap response is shown, as a labelled fragment.
 *
 * Small on purpose: it is there to show the SHAPE of what was refused, so a
 * caller can tell a huge listing from a huge single record and narrow its
 * query. It is not there to be parsed.
 */
const FRAGMENT_BYTES = 1500;

/**
 * Actions exempt from the cap.
 *
 * `filesystem_get` exists to return bytes, and the caller already named a
 * budget for them: `max_bytes`, which has its own 16 MiB ceiling and a 1 MiB
 * default. Capping it here would mean two limits disagreeing about the same
 * transfer, and the one the caller set is the one that should win.
 */
export const RESPONSE_CAP_EXEMPT: ReadonlySet<string> = new Set(["filesystem_get"]);

/**
 * What the cap did, as a value rather than as prose a caller has to recognise.
 *
 * **The whole point of this type is that nothing downstream string-matches
 * the refusal.** The registry needs to know a block was withheld so it can set
 * `isError` on the result, and the obvious shortcut — test the text for
 * `"RESPONSE WITHHELD"` — is a recorded fact with no gate: reword the message
 * and the flag silently stops being set, with every test still green because
 * the tests assert on the same prose the predicate reads. A discriminated
 * return cannot drift from the thing it describes.
 *
 * `bytes` and `limit` are present only when `withheld` is true, and they are
 * the two numbers a machine caller needs in order to pick a smaller page.
 */
export type CapResult =
  | { withheld: false; text: string }
  | { withheld: true; text: string; bytes: number; limit: number };

/**
 * Apply the response cap to already-filtered, already-scrubbed text.
 *
 * **Order is the point: scrub first, cap second.** Cutting first and
 * scrubbing the remainder would let a credential that straddles the cut
 * survive as an unmatched fragment — the pattern no longer matches because
 * half of it was removed, so the scrubber reports clean on text that still
 * carries most of a key. Scrubbing the WHOLE text first means anything inside
 * the fragment below has already been through every pattern.
 *
 * **An over-cap response is REFUSED, not silently truncated.** Truncated
 * JSON is worse than no JSON: it either fails to parse, or — the dangerous
 * case — parses as something smaller and plausible. This repo already made
 * that choice twice, for `filesystem_get` ("large files are refused, not
 * truncated silently") and for `listdir`.
 */
export function capResponseText(
  text: string,
  limit: number = DEFAULT_MAX_RESPONSE_BYTES,
): CapResult {
  if (limit <= 0) return { withheld: false, text };
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= limit) return { withheld: false, text };

  const withheldText = [
    `RESPONSE WITHHELD: ${bytes} bytes exceeds this server's ${limit}-byte response cap.`,
    "",
    "⚠ THIS CALL RETURNED NO DATA. Nothing on the NAS is wrong, nothing was modified, and",
    "nothing crashed — but the answer you asked for is not below, so do not read on as",
    "though it were. It was NOT truncated: a cut-off JSON response either fails to parse",
    "or, worse, parses as something smaller that looks complete.",
    "",
    // Names no action on purpose, and a test asserts that it names none.
    // A list of action names here has nothing keeping it in step with the
    // registry. Most actions accept no narrowing parameter, so the text sends
    // the reader to the action's own parameters rather than promising one.
    "Ask a narrower question where the action allows one (call it with detail: true to",
    "see its parameters). Many list actions take none; for those the choice is a",
    "different action or a higher cap, not a narrower call.",
    "",
    `The first ${FRAGMENT_BYTES} bytes are below ONLY to show the shape of what was refused.`,
    "⚠ It is a fragment, not valid JSON, and must not be parsed or acted on.",
    "",
    "--- fragment ---",
    text.slice(0, FRAGMENT_BYTES),
    "--- end fragment ---",
    "",
    `Raise the cap with TRUENAS_MAX_RESPONSE_BYTES (0 disables it) if a caller genuinely`,
    "needs responses this size; that is an operator decision, not one this server makes.",
  ].join("\n");

  return { withheld: true, text: withheldText, bytes, limit };
}
