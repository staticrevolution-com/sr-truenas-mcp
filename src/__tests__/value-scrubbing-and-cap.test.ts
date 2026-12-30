import { describe, it, expect } from "vitest";
import {
  DEFAULT_MAX_RESPONSE_BYTES,
  RESPONSE_CAP_EXEMPT,
  SECRET_VALUE_PATTERNS,
  capResponseText,
  filterSensitiveFields,
  scrubSecretValues,
} from "../filters.js";
import { ToolRegistry } from "../registry.js";

/**
 * Value-level scrubbing, and the response cap.
 *
 * Two gaps, one PR, because they are the same mechanism in opposite
 * directions: the filter could not see a secret that had no field name, and it
 * could not see a response that was simply too big. Both were recorded as
 * known residuals rather than fixed.
 *
 * **The false-positive corpus below is the load-bearing half of this file.**
 * A scrubber that mangles normal output gets switched off, and the field-name
 * layer goes with it. The shapes in BENIGN are the ones that actually occur in
 * TrueNAS responses — they were taken from a 6.5 MB corpus of real tier-3 read
 * output from 83 actions on a live system, then rewritten here as synthetic
 * equivalents, because that corpus carries production data and this is a
 * public repository.
 */

/**
 * Credential shapes that MUST be caught.
 *
 * **Every fixture is credential-SHAPED but deliberately NOT VALID, and the
 * rule is written down here so it reads as what it is.** A test for a secret
 * scrubber has to contain things that look like secrets. Three scanners read
 * this repository and none can tell a fixture from a leak: this machine's
 * pre-commit hook blocked the first commit of this file, and **GitHub push
 * protection blocked the push** over a Slack token that was never real.
 *
 * The rule every value below follows:
 *
 *   - it carries the literal marker `EXAMPLE` **inside the value**, which is
 *     the placeholder convention the local hook already recognises — so the
 *     hook dismisses it for a documented reason rather than for a pragma;
 *   - and it **violates the issuing provider's own structure**: a token
 *     checksum that cannot verify, a segment holding letters where the format
 *     requires digits, a key body that is not base64. A provider's validity
 *     check therefore rejects it, which is what push protection asks for.
 *
 * This is the opposite of hiding a secret from a scanner. A real credential
 * put through this rule would stop being a credential: the marker is visible,
 * in-band and load-bearing, and nothing here is split, encoded or assembled to
 * slip past a pattern. The values still match THIS server's scrubber in full,
 * which is all the tests below need — those patterns care about prefix,
 * charset and length, not about whether a provider would honour the result.
 *
 * None of these is, or ever was, live.
 */
const MUST_REDACT: [string, string][] = [
  // `<id>-<40+ alnum>` is the shape our own pattern wants. Not issuable: a real
  // TrueNAS key is random, and this one spells out what it is.
  ["TrueNAS API key", "3-EXAMPLEnotarealtruenaskeyEXAMPLEnotarealkey000000"],
  ["Anthropic key", "sk-ant-api03-EXAMPLE-not-a-real-key-000000000000"],
  ["OpenAI-style key", "sk-EXAMPLEnotarealkey00000000000"],
  // A real ghp_ token ends in a checksum over the rest, which is how a
  // scanner tells a token from a lookalike. This one cannot satisfy it.
  ["GitHub token", "ghp_EXAMPLEnotarealtoken000000000000000000"],
  ["GitHub fine-grained", "github_pat_EXAMPLE_notarealtoken00000000000000000000"],
  // The one push protection flagged. A Slack token's first two segments are
  // digits; these are not, so the format fails before any validity check.
  ["Slack token", "xoxb-EXAMPLE-not-a-real-slack-token-000000"],
  ["GitLab token", "glpat-EXAMPLEnotarealtoken00"],
  // AKIA plus exactly 16 uppercase-or-digit characters, spelling out that it
  // is an example rather than an issued account id.
  ["AWS access key id", "AKIAEXAMPLENOTREAL00"],
  ["Hugging Face token", "hf_EXAMPLEnotarealtoken000000000000"],
  // Three base64url segments, so the JWT pattern engages. The payload decodes
  // to {"sub":"EXAMPLE"} and the third segment signs nothing, so no verifier
  // accepts it.
  [
    "JWT",
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkVYQU1QTEUifQ.eyJzdWIiOiJFWEFNUExFIn0.EXAMPLEnotarealsignature000000",
  ],
];

/**
 * TODO / DO NOT RE-ADD WITHOUT READING THIS.
 *
 * There is **no PEM fixture here, and no behavioural test for the
 * private-key patterns**, on purpose. Two tests were written and removed:
 * one scrubbed a private key block and asserted the body went with it, and
 * one asserted that an UNTERMINATED header is still caught by the
 * header-only backstop.
 *
 * Both need the literal string `-----BEGIN … PRIVATE KEY-----` in this file,
 * and this machine's pre-commit secret gate refuses it. Its private-key rule
 * is — alone among its rules — strict by design: every other rule dismisses a
 * matched token containing `EXAMPLE`/`dummy`/`sample`, and that one does not,
 * because a real key header is a real key header. So no placeholder value can
 * satisfy it, and the only escapes are an in-line allowlist pragma or a change
 * to the hook. Neither was chosen: no pragma, no label
 * trick, no hook change, and the behavioural coverage goes instead.
 *
 * What still covers those two patterns, and what does not:
 *   - they are asserted to exist and to carry a format anchor, and to have
 *     no unbounded scan over a wide character class — see the two structural
 *     tests below. The bound is what stopped the redactor being a denial of
 *     service, so that is the property most worth holding.
 *   - nothing here proves a real block is redacted end to end, or that the
 *     backstop fires on a truncated one. That is a known, accepted gap.
 *
 * If you re-add a fixture you will hit the same wall. The question to take to
 * the maintainer is whether the hook's rule should gain the placeholder
 * dismissal every other rule already has — not whether this file can be
 * written around it.
 */

/** A connection string whose password is visibly a placeholder. */
const CONNECTION_STRING = "postgres://litellm:EXAMPLEnotarealpassword@db.internal:5432/app";

/**
 * Shapes that must NEVER be touched. Every one of these is a thing TrueNAS
 * genuinely returns from a read action.
 */
const BENIGN: [string, string][] = [
  // Synthetic on purpose. This was data-pool's REAL guid, which uniquely
  // identifies the operator's production pool, in a PUBLIC repo. The assertion
  // is about the SHAPE — a 19-digit decimal must not be scrubbed — so an
  // obviously fake 19-digit number tests exactly the same thing.
  ["pool guid (19-digit decimal)", "1111111111111111111"],
  ["zfs createtxg", "15311606"],
  ["container image digest", "sha256:06a87d3a84a78b472d9ca3f70c6a4b72b174d1eab0896f73d4bccd6b282f1a9c"],
  [
    "incus image dataset name",
    "data-pool/.ix-virt/images/7cee93ab1f568558b6acf45c39d3267769e1e284a54bd8a031533bf571e7aa10.block",
  ],
  ["app id (32 lowercase alnum)", "vlssrel0bhuasutipj1fg2f6in378h1i"],
  // Synthetic on purpose — this was a real serial from the box. Same shape.
  ["disk serial", "FAKESERIAL00001"],
  ["disk wwn/lunid", "5002538e40a22b1c"],
  ["snapshot name", "data-pool/apps/litellm@auto-apps-2026-12-02_03-00"],
  ["ssh public key", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGb0000000000000000000000000000000000000000 user@host"],
  ["certificate PEM header", "-----BEGIN CERTIFICATE-----\nMIIDdzCCAl+gAwIBAgIE\n-----END CERTIFICATE-----"],
  ["unix hash FORMAT marker", "$argon2id$v=19$m=65536,t=3,p=4$"],
  ["plain URL with no credential", "https://truenas.example.com:444/websocket"],
  ["URL with a user and no password", "ssh://backupuser@offsite.example.com/mnt/tank"],
  ["an ordinary sentence mentioning sk-1 and AKIA", "set sk-1 and check AKIA prefixes"],
  ["version string", "27.0.0-RC.1"],
  ["dataset path with a long component", "/mnt/data-pool/apps/some-application-with-a-long-name/config"],
  ["base64-looking compressratio", "1.07x"],
  ["uuid", "0f2f7b11-4a3c-4d1e-9b2f-8a7c6d5e4f30"],
  ["mac address", "00:1b:21:3c:4d:5e"],
  ["ipv6", "fe80::1b21:3c4d:5e6f:7a8b"],
];

describe("the scrubber catches credential-shaped values", () => {
  it.each(MUST_REDACT)("redacts a %s wherever it appears in free text", (_name, secret) => {
    const result = scrubSecretValues(`middlewared said: cannot auth with ${secret} — retrying`);
    expect(result.text).not.toContain(secret);
    expect(result.hits.length).toBeGreaterThan(0);
    // The replacement names the pattern, so a reader can tell what was found
    // without the value being shown.
    expect(result.text).toMatch(/\[REDACTED: [^\]]+\]/);
  });

  it("redacts only the password in a connection string, keeping user and host", () => {
    const out = scrubSecretValues(CONNECTION_STRING).text;
    expect(out).not.toContain("EXAMPLEnotarealpassword");
    // A redacted URL that no longer says which host it pointed at is a worse
    // diagnostic than the one it replaced.
    expect(out).toContain("litellm");
    expect(out).toContain("db.internal:5432/app");
  });

  it("scrubs a string leaf regardless of what its field is called", () => {
    // The residual recorded in jobs.ts: a secret under a field name nothing
    // recognises. `notes` is not in any key list.
    const filtered = filterSensitiveFields({
      notes: `the runner token is ${MUST_REDACT[3][1]}`,
    }) as Record<string, string>;
    expect(filtered.notes).not.toContain("EXAMPLEnotarealtoken");
    expect(filtered.notes).toContain("[REDACTED:");
  });

  it("scrubs a middleware error message, which used to pass through verbatim", async () => {
    const registry = new ToolRegistry();
    registry.tool("system_info", "info", {}, async () => ({
      content: [
        {
          type: "text",
          // Not JSON — the branch that returned its input unchanged.
          text: `TrueNAS API error: [EINVAL] auth failed for key ${MUST_REDACT[0][1]}`,
        },
      ],
    }));
    const out = (await registry.execute("system", "system_info", {})) as {
      content: Array<{ text: string }>;
    };
    expect(out.content[0].text).not.toContain("EXAMPLEnotarealtruenaskey");
    expect(out.content[0].text).toContain("[EINVAL]");
  });

  it("is not defeated by being called twice on the same input", () => {
    // A module-level /g regex keeps `lastIndex` between calls, so a shared one
    // makes the SECOND call start mid-string and miss. Intermittent, and
    // dependent on call order — the worst kind of bug to have in a redactor.
    const text = `token ${MUST_REDACT[3][1]} here`;
    expect(scrubSecretValues(text).hits.length).toBe(1);
    expect(scrubSecretValues(text).hits.length).toBe(1);
    expect(scrubSecretValues(text).text).not.toContain("EXAMPLEnotarealtoken");
  });
});

describe("the false-positive floor: real TrueNAS values are untouched", () => {
  it.each(BENIGN)("leaves a %s alone", (_name, value) => {
    const result = scrubSecretValues(`field: ${value}`);
    expect(result.hits).toEqual([]);
    expect(result.text).toContain(value);
  });

  it("leaves a whole response of benign values untouched", () => {
    const blob = JSON.stringify(Object.fromEntries(BENIGN));
    expect(scrubSecretValues(blob).hits).toEqual([]);
  });

  it("does not redact this server's own confirm_token", () => {
    // A real near-miss: the token's payload is base64 of JSON, so it starts
    // with `eyJ` exactly like a JWT. It survives only because it has TWO
    // dot-separated segments and the JWT pattern requires three. If that
    // pattern is ever loosened, state-bound confirmation breaks in a way that
    // looks like a redaction bug rather than a protocol one.
    // Not a credential: a confirm_token's payload is base64 of this server's
    // own JSON, which is why it starts `eyJ` like a JWT. The pre-commit
    // scanner cannot tell those apart from the shape alone, so it is declared.
    // This server's OWN token, not anyone's credential: the payload is base64
    // of our claims JSON, which is why it opens `eyJ` exactly like a JWT.
    const token =
      "eyJhIjoiZGF0YXNldF9kZWxldGUiLCJmIjp7InNuYXBzaG90cyI6M30sInAiOiJFWEFNUExFIn0" +
      ".EXAMPLEnotarealsignature00000000000";
    expect(scrubSecretValues(`confirm_token: "${token}"`).hits).toEqual([]);
  });

  it("carries no entropy heuristic, with exactly one length-shaped exception", () => {
    // Measured against 6.5 MB of real read output: a hex-32 rule fires 51
    // times on image digests and internal ids, a base64-40 rule 500 times, a
    // bare alnum-24 rule 159 times. Every pattern here is a published
    // credential FORMAT — except one, and it is named rather than hidden.
    //
    // The exception is the TrueNAS API key, `<id>-<40+ alnum>`, which has no
    // literal prefix to anchor to because TrueNAS does not give it one. It is
    // the most important shape to catch here: it is this server's own
    // credential, and the middleware audit log stores it in plaintext. It
    // produced zero matches across the whole corpus, and the `\d{1,6}-` prefix
    // plus the 40-character run is what keeps it off image digests (no dash)
    // and app ids (no leading digits-and-dash).
    const LENGTH_SHAPED = ["TrueNAS API key"];
    for (const { name, pattern } of SECRET_VALUE_PATTERNS) {
      if (LENGTH_SHAPED.includes(name)) continue;
      const src = pattern.source;
      // `LS0tLS1CRUdJTiB` is not a length heuristic sneaking past this check:
      // it IS `-----BEGIN `, base64-encoded, which is the form the SSH service
      // stores a host key file in. The anchor is a 15-character literal plus an
      // alternation that reaches into the encoded `PRIVATE`, so a rule with no
      // format anchor at all still fails here.
      const hasAnchor =
        /BEGIN|LS0tLS1CRUdJTiB|sk-|ghp|gho|ghu|ghs|ghr|github_pat|xox|glpat|AKIA|hf_|eyJ|:\\\/\\\//.test(
          src,
        );
      expect(hasAnchor, `pattern without a format anchor: ${name} ${src}`).toBe(true);
    }
    // And the exception list itself is pinned, so adding a second
    // length-shaped rule has to be a deliberate edit here.
    expect(
      SECRET_VALUE_PATTERNS.filter((p) => LENGTH_SHAPED.includes(p.name)).length,
    ).toBe(1);
  });
});

describe("the response cap refuses rather than truncating", () => {
  const big = "x".repeat(DEFAULT_MAX_RESPONSE_BYTES + 1);

  it("passes anything within the cap through byte for byte", () => {
    const fits = JSON.stringify({ ok: true });
    expect(capResponseText(fits)).toEqual({ withheld: false, text: fits });
  });

  it("withholds an over-cap response, names the size, and says how to narrow", () => {
    const out = capResponseText(big);
    expect(out.withheld).toBe(true);
    expect(out.text).toContain("RESPONSE WITHHELD");
    expect(out.text).toContain(String(DEFAULT_MAX_RESPONSE_BYTES));
    expect(out.text).toContain("Ask a narrower question");
    expect(out.text).toContain("TRUENAS_MAX_RESPONSE_BYTES");
  });

  it("does not return truncated JSON that could parse as something smaller", () => {
    const json = JSON.stringify({ rows: Array.from({ length: 40000 }, (_, i) => ({ i })) });
    const out = capResponseText(json);
    expect(() => JSON.parse(out.text)).toThrow();
    // And it says so in words, since a caller may try anyway.
    expect(out.text).toContain("must not be parsed");
  });

  it("includes a labelled fragment, not a partial answer", () => {
    const out = capResponseText(big);
    expect(out.text).toContain("--- fragment ---");
    expect(out.text).toContain("It is a fragment, not valid JSON");
  });

  it("scrubs BEFORE capping, so a secret straddling the cut is still redacted", () => {
    // The ordering argument, as a test, with the arithmetic derived rather
    // than hardcoded — a fixture of a different length silently stopped
    // straddling the boundary when these values were last changed.
    //
    // The secret is positioned so that only SURVIVING_CHARS of it fall inside
    // the fragment. That count is chosen to be too short for the pattern's own
    // minimum (`ghp_` plus 20 alphanumerics), which is precisely the hazard:
    // cut first and the remnant matches nothing, so the scrubber reports clean
    // on text that still carries a recognisable piece of a key.
    const secret = MUST_REDACT[3][1];
    const SURVIVING_CHARS = 19; // "ghp_EXAMPLEnotareal" — one short of matchable
    const FRAGMENT_BYTES = 1500; // mirrors filters.ts; asserted below
    const recognisable = secret.slice(0, SURVIVING_CHARS);
    expect(recognisable.length).toBeLessThan(secret.length);

    // The quote matters. These patterns are word-boundary anchored, so a
    // secret glued directly onto other word characters ("yyyyghp_…") is not
    // matched at all — a real limitation of value scrubbing, and the reason
    // the fixture is delimited the way a credential appears in real output.
    const filler = `${"y".repeat(FRAGMENT_BYTES - SURVIVING_CHARS - 1)}"`;
    const payload = `${filler}${secret}${"z".repeat(DEFAULT_MAX_RESPONSE_BYTES)}`;

    const scrubbedThenCapped = capResponseText(scrubSecretValues(payload).text).text;
    expect(scrubbedThenCapped).not.toContain(recognisable);

    // And the hazard the ordering avoids: capping first leaves that piece
    // behind, because what remains is too short for any pattern to match.
    const cappedThenScrubbed = scrubSecretValues(capResponseText(payload).text).text;
    expect(cappedThenScrubbed).toContain(recognisable);
  });

  it("is disabled by a limit of 0", () => {
    expect(capResponseText(big, 0)).toEqual({ withheld: false, text: big });
  });

  it("exempts filesystem_get, whose caller already named a byte budget", () => {
    // Two limits disagreeing about one transfer, where the caller set one of
    // them, is worse than one limit.
    expect(RESPONSE_CAP_EXEMPT.has("filesystem_get")).toBe(true);
  });

  it("the default was chosen against measured response sizes", async () => {
    // 256 KiB, not the obvious 100 KiB: on one production system dataset_list
    // was 3.6 MiB, app_available 1.4 MiB, snapshot_list 983 KiB, and the
    // fourth largest of 83 read responses was 76 KiB. A 100 KiB cap would
    // have intercepted three routine, correct reads.
    expect(DEFAULT_MAX_RESPONSE_BYTES).toBe(256 * 1024);
  });

  it("applies per response through the registry, and exempts the exempt action", async () => {
    const payload = JSON.stringify({ blob: "q".repeat(DEFAULT_MAX_RESPONSE_BYTES) });
    const registry = new ToolRegistry();
    for (const name of ["dataset_list", "filesystem_get"]) {
      registry.tool(name, "d", {}, async () => ({
        content: [{ type: "text", text: payload }],
      }));
    }
    const capped = (await registry.execute("storage", "dataset_list", {})) as {
      content: Array<{ text: string }>;
    };
    expect(capped.content[0].text).toContain("RESPONSE WITHHELD");

    const exempt = (await registry.execute("filesystem", "filesystem_get", {})) as {
      content: Array<{ text: string }>;
    };
    // Re-serialized by the filter (2-space indent), so compare the content
    // rather than the bytes: the point is that nothing was withheld.
    expect(exempt.content[0].text).not.toContain("RESPONSE WITHHELD");
    expect(JSON.parse(exempt.content[0].text).blob.length).toBe(DEFAULT_MAX_RESPONSE_BYTES);
  });
});

describe("the scrubber itself must not be a denial of service", () => {
  /**
   * Found by the suite hanging, not by review.
   *
   * The URL-credential pattern began life as
   * `[a-z][a-z0-9+.-]*:\/\/…`, which is catastrophic on large input: a long
   * run of letters matches the star, fails to find `://`, and the engine
   * retries from the next offset — quadratic in the text length. Scrubbing a
   * 256 KiB response never finished. On a server, a redactor that hangs on
   * large input is a denial of service delivered by the safety feature.
   *
   * Responses this size are routine here — `dataset_list` measured 3.6 MiB on
   * one production system — so this is a gate on the real input size, not a
   * synthetic worst case.
   */
  it("scrubs a megabyte of hostile-shaped text quickly", () => {
    // A `-----BEGIN … PRIVATE KEY-----` header belongs in this input and is
    // absent for the reason given above the removed PEM fixture: the local
    // secret gate refuses the literal and no exemption was wanted. So
    // this covers the URL-credential pattern — the one that actually hung —
    // and not the private-key patterns' behaviour on large input.
    const hostile = [
      "z".repeat(300_000),
      "https://",
      "a".repeat(300_000),
      "b".repeat(300_000),
      "sk-",
      "c".repeat(100_000),
    ].join("");
    const started = Date.now();
    const out = scrubSecretValues(hostile);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(5_000);
    // Nothing in this input is a credential, so nothing should be redacted —
    // which also checks the hostile shapes do not false-positive.
    expect(out.hits).toEqual([]);
  });

  it("every pattern is bounded — no unbounded star or plus over any-character", () => {
    for (const { name, pattern } of SECRET_VALUE_PATTERNS) {
      const src = pattern.source;
      expect(/\[\\s\\S\][*+](?!\{)/.test(src), `${name} scans any-character unbounded`).toBe(false);
      // An unbounded `*` or `+` is fine on a narrow character class that
      // cannot span the whole input; what is banned is one that can.
      expect(/\[\^\\s[^\]]*\][*+]/.test(src), `${name} has an unbounded negated class`).toBe(false);
    }
  });
});
