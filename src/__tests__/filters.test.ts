import { describe, it, expect } from "vitest";
import {
  filterSensitiveFields,
  isSensitiveKey,
  SENSITIVE_KEYS,
  SUFFIX_PATTERNS,
  NEVER_REDACT,
  scrubSecretValues,
} from "../filters.js";

describe("filterSensitiveFields", () => {
  it("redacts known sensitive keys", () => {
    const data = {
      name: "admin",
      password: "secret123",
      email: "admin@test.com",
    };
    expect(filterSensitiveFields(data)).toEqual({
      name: "admin",
      password: "[REDACTED]",
      email: "admin@test.com",
    });
  });

  it("redacts all sensitive field variants", () => {
    const data = {
      privatekey: "key1",
      private_key: "key2",
      pass: "pass1",
      passwd: "pass2",
      monpwd: "pwd1",
      encryption_key: "enc1",
      secret: "sec1",
      secretseed: "seed1",
      secret_seed: "seed2",
      v3_password: "v3p",
      v3_privpassphrase: "v3pp",
    };
    const result = filterSensitiveFields(data) as Record<string, unknown>;
    for (const key of Object.keys(data)) {
      expect(result[key], `Expected ${key} to be redacted`).toBe("[REDACTED]");
    }
  });

  it("handles case-insensitive matching", () => {
    const data = { Password: "secret", SECRET: "value" };
    const result = filterSensitiveFields(data) as Record<string, unknown>;
    expect(result.Password).toBe("[REDACTED]");
    expect(result.SECRET).toBe("[REDACTED]");
  });

  it("preserves non-sensitive fields", () => {
    const data = { name: "pool1", id: 42, enabled: true };
    expect(filterSensitiveFields(data)).toEqual(data);
  });

  it("handles nested objects", () => {
    const data = {
      user: {
        name: "admin",
        password: "secret",
        profile: { secret: "nested-secret", bio: "hello" },
      },
    };
    expect(filterSensitiveFields(data)).toEqual({
      user: {
        name: "admin",
        password: "[REDACTED]",
        profile: { secret: "[REDACTED]", bio: "hello" },
      },
    });
  });

  it("handles arrays", () => {
    const data = [
      { name: "user1", password: "pass1" },
      { name: "user2", password: "pass2" },
    ];
    expect(filterSensitiveFields(data)).toEqual([
      { name: "user1", password: "[REDACTED]" },
      { name: "user2", password: "[REDACTED]" },
    ]);
  });

  it("passes primitives through unchanged", () => {
    expect(filterSensitiveFields("hello")).toBe("hello");
    expect(filterSensitiveFields(42)).toBe(42);
    expect(filterSensitiveFields(true)).toBe(true);
    expect(filterSensitiveFields(null)).toBe(null);
    expect(filterSensitiveFields(undefined)).toBe(undefined);
  });

  it("preserves null/undefined values in sensitive fields", () => {
    const data = { password: null, secret: undefined };
    expect(filterSensitiveFields(data)).toEqual({ password: null, secret: undefined });
  });
});

describe("filterSensitiveFields — new exact keys (v1.0.1)", () => {
  it.each([
    "auth_token",
    "reconnect_token",
    "otp_token",
    "peersecret",
    "passkey",
    "stored_key",
    "application_credential_secret",
    "access_key_id",
    "secret_access_key",
    "host_key",
    "client_key",
    "server_key",
    "oauth_client_secret",
    "bind_password",
    "bindpw",
    "client_secret",
    "mfa_secret",
    "recovery_code",
    "recovery_codes",
    "salt",
    "iv",
    "nonce",
    "signature",
  ])("redacts exact key %s", (key) => {
    const data = { [key]: "value" };
    const result = filterSensitiveFields(data) as Record<string, unknown>;
    expect(result[key]).toBe("[REDACTED]");
  });
});

describe("filterSensitiveFields — suffix patterns", () => {
  it.each([
    ["certificate_private_key", "PEM..."],
    ["ssh_private_key", "PEM..."],
    ["oauth_token", "abc"],
    ["refresh_token", "abc"],
    ["service_account_credentials", "{}"],
    ["custom_passphrase", "p"],
    ["custom_passwd", "p"],
    ["api_password", "p"],
    ["random_secret", "s"],
    ["random_seed", "s"],
    ["unlock_pin", "1234"],
  ])("redacts %s via suffix match", (key, value) => {
    const data = { [key]: value };
    const result = filterSensitiveFields(data) as Record<string, unknown>;
    expect(result[key]).toBe("[REDACTED]");
  });

  it("does NOT redact bare *_key fields (suffix _key$ is intentionally absent)", () => {
    const data = {
      foo_key: "abc",
      bar_key: "def",
      device_key: "xyz", // also in NEVER_REDACT for defense
    };
    const result = filterSensitiveFields(data) as Record<string, unknown>;
    expect(result.foo_key).toBe("abc");
    expect(result.bar_key).toBe("def");
    expect(result.device_key).toBe("xyz");
  });
});

describe("filterSensitiveFields — NEVER_REDACT allowlist", () => {
  it.each([
    ["id_key", "abc123"],
    ["pool_key", "tank-key"],
    ["vdev_key", "v1"],
    ["device_key", "d1"],
    ["password_disabled", false],
    ["password_history", null],
    ["password_age", 30],
    ["password_change_required", false],
    ["min_password_length", 12],
    ["max_password_age", 90],
    ["last_password_change", 1700000000],
    ["ssh_password_enabled", true],
    ["public_key", "ssh-rsa AAAA..."],
    ["sshpubkey", "ssh-rsa AAAA..."],
    ["authorized_keys", "ssh-rsa AAAA..."],
  ])("preserves %s through allowlist", (key, value) => {
    const data = { [key]: value };
    const result = filterSensitiveFields(data) as Record<string, unknown>;
    expect(result[key]).toEqual(value);
  });

  it("allowlist wins over exact match", () => {
    expect(NEVER_REDACT.has("public_key")).toBe(true);
    expect(isSensitiveKey("public_key")).toBe(false);
  });
});

describe("filterSensitiveFields — user.query fixture (regression)", () => {
  // Shape derived from docs/truenas-v27.0.0-docs/api_methods_user.query.html.
  // Fields chosen to exercise sensitive (unixhash/smbhash), allowlisted
  // (sshpubkey, password_*), and identifier (uid, username) handling.
  const userQueryResponse = [
    {
      id: 1,
      uid: 0,
      username: "root",
      home: "/root",
      shell: "/usr/bin/bash",
      full_name: "root",
      email: null,
      builtin: true,
      smb: true,
      group: { id: 41, gid: 0, name: "root" },
      groups: [],
      // sensitive
      unixhash: "$6$rounds=...$xxxxxxxx",
      smbhash: "ROOT:0:ABCDEF...",
      // policy descriptors (allowlisted)
      password_disabled: false,
      password_history: null,
      last_password_change: 1700000000,
      password_age: 30,
      password_change_required: false,
      ssh_password_enabled: true,
      // public key material (allowlisted)
      sshpubkey: "ssh-rsa AAAAB3NzaC1yc2E...",
      // identifiers
      sudo_commands: [],
      sudo_commands_nopasswd: [],
      api_keys: [42],
      twofactor_auth_configured: false,
      locked: false,
      immutable: true,
      local: true,
      sid: null,
      roles: [],
    },
  ];

  it("redacts hashes, preserves public-key + policy fields", () => {
    const filtered = filterSensitiveFields(userQueryResponse) as Array<Record<string, unknown>>;
    const u = filtered[0];

    expect(u.unixhash).toBe("[REDACTED]");
    expect(u.smbhash).toBe("[REDACTED]");

    expect(u.sshpubkey).toBe("ssh-rsa AAAAB3NzaC1yc2E...");
    expect(u.password_disabled).toBe(false);
    expect(u.password_history).toBeNull();
    expect(u.last_password_change).toBe(1700000000);
    expect(u.password_age).toBe(30);
    expect(u.password_change_required).toBe(false);
    expect(u.ssh_password_enabled).toBe(true);

    expect(u.username).toBe("root");
    expect(u.uid).toBe(0);
  });

  it("leaves no plausibly-sensitive string field exposed", () => {
    const filtered = filterSensitiveFields(userQueryResponse) as Array<Record<string, unknown>>;
    const u = filtered[0];

    // Any string-typed field whose name matches a sensitive suffix or is a
    // known-sensitive exact key MUST be either redacted or allowlisted.
    const suspectSuffix = /(_password|_passwd|_passphrase|_token|_secret|_seed|_private_key|_credentials|_pin)$/i;
    for (const [key, value] of Object.entries(u)) {
      if (typeof value !== "string") continue;
      const isExact = SENSITIVE_KEYS.has(key.toLowerCase());
      const isSuffix = suspectSuffix.test(key);
      const isAllowed = NEVER_REDACT.has(key.toLowerCase());
      if ((isExact || isSuffix) && !isAllowed) {
        expect(value, `${key} should be redacted`).toBe("[REDACTED]");
      }
    }
  });
});

describe("isSensitiveKey", () => {
  it("returns true for exact matches", () => {
    expect(isSensitiveKey("password")).toBe(true);
    expect(isSensitiveKey("Password")).toBe(true);
    expect(isSensitiveKey("salt")).toBe(true);
  });

  it("returns true for suffix matches", () => {
    expect(isSensitiveKey("custom_token")).toBe(true);
    expect(isSensitiveKey("user_passphrase")).toBe(true);
  });

  it("returns false for allowlist hits", () => {
    expect(isSensitiveKey("public_key")).toBe(false);
    expect(isSensitiveKey("sshpubkey")).toBe(false);
    expect(isSensitiveKey("password_disabled")).toBe(false);
  });

  it("returns false for non-matching keys", () => {
    expect(isSensitiveKey("name")).toBe(false);
    expect(isSensitiveKey("id")).toBe(false);
    expect(isSensitiveKey("foo_key")).toBe(false); // _key$ not a suffix rule
  });
});

describe("filter constants — counts (sanity)", () => {
  // These assertions guard against accidental shrinkage. If you're
  // intentionally adding/removing patterns, update the lower bound here
  // *and* the count claimed in CLAUDE.md, which doc-sync.test.ts checks.
  it("has at least the v1.0.1 baseline coverage", () => {
    expect(SENSITIVE_KEYS.size).toBeGreaterThanOrEqual(50);
    expect(SUFFIX_PATTERNS.length).toBeGreaterThanOrEqual(9);
  });

  /**
   * The SSH service configuration carries host private keys as ordinary string
   * fields. Upstream marks a certificate's private key, and every cloud
   * credential attribute, as secret so they never leave the server -- it does
   * NOT mark these, so this record really does carry key material.
   *
   * Before `/^host_\w+_key$/i` existed these four fields had NO cover at all,
   * and it is worth being exact about why, because the first reading of it was
   * wrong. The name layer did not list them. The value layer did not save them
   * either: the service stores each key as the base64 encoding of the whole key
   * file, so the value contains no `-----BEGIN` header and the PEM patterns
   * could never match it. Feeding a PEM block to the scrubber confirms the
   * scrubber works and says nothing at all about this field, because the server
   * does not send that form.
   *
   * So both layers were extended: this name rule, and the
   * `base64-encoded private key file` value pattern asserted below.
   *
   * The asymmetry below is the whole point of anchoring the rule at both ends.
   */
  describe("SSH host key fields", () => {
    const PLACEHOLDER = "not-a-real-key-value-for-testing-only";

    // Private: must be redacted by NAME, with no help from the value layer.
    for (const field of [
      "host_dsa_key",
      "host_ecdsa_key",
      "host_ed25519_key",
      "host_rsa_key",
    ]) {
      it(`redacts ${field} by field name`, () => {
        const out = filterSensitiveFields({ [field]: PLACEHOLDER }) as Record<string, unknown>;
        expect(out[field]).toBe("[REDACTED]");
      });
    }

    // Already covered by the exact list; asserted so a refactor cannot drop them.
    for (const field of ["host_key", "privatekey"]) {
      it(`still redacts ${field} by field name`, () => {
        const out = filterSensitiveFields({ [field]: PLACEHOLDER }) as Record<string, unknown>;
        expect(out[field]).toBe("[REDACTED]");
      });
    }

    // PUBLIC halves of the very same records. A `_key$` rule would have taken
    // these too, which is why it is still absent.
    for (const field of [
      "host_dsa_key_pub",
      "host_ecdsa_key_pub",
      "host_ed25519_key_pub",
      "host_rsa_key_pub",
      "host_key_pub",
      "host_dsa_key_cert_pub",
      "host_ecdsa_key_cert_pub",
      "host_ed25519_key_cert_pub",
      "host_rsa_key_cert_pub",
    ]) {
      it(`leaves the public ${field} readable`, () => {
        const out = filterSensitiveFields({ [field]: PLACEHOLDER }) as Record<string, unknown>;
        expect(out[field]).toBe(PLACEHOLDER);
      });
    }

    // The benign *_key identifiers the allowlist exists for.
    for (const field of ["id_key", "pool_key", "vdev_key", "device_key"]) {
      it(`leaves the benign identifier ${field} readable`, () => {
        const out = filterSensitiveFields({ [field]: PLACEHOLDER }) as Record<string, unknown>;
        expect(out[field]).toBe(PLACEHOLDER);
      });
    }

    /**
     * The value layer, on the form the server actually sends.
     *
     * Inputs are built at run time from a header plus filler and encoded here.
     * No key material is stored in this file and none of these decode to a
     * usable key: the point of each case is the FORM, not the content.
     */
    describe("base64-encoded key files", () => {
      const FILLER = "0123456789abcdef".repeat(8);
      const b64 = (plain: string) => Buffer.from(plain, "utf8").toString("base64");
      const body = (header: string) => b64(`${header}\n${FILLER}\n`);

      for (const alg of ["", "OPENSSH ", "RSA ", "EC ", "DSA "]) {
        const label = alg.trim() || "bare";
        it(`scrubs a base64 ${label} private key file, body and all`, () => {
          const value = body(`-----BEGIN ${alg}PRIVATE KEY-----`);
          const out = scrubSecretValues(value);
          expect(out.hits.map((h) => h.name)).toContain("base64-encoded private key file");
          expect(out.text).not.toContain(value);
          // The body must go with the header, not the header alone.
          expect(out.text).not.toContain(b64(FILLER).slice(0, 12));
        });

        // The same value under a field name nothing would flag, through the
        // whole filter rather than the value function alone. The name layer can
        // give no help here, so this fails unless the value rule carries it.
        it(`catches a base64 ${label} key file under a neutral field name`, () => {
          const value = body(`-----BEGIN ${alg}PRIVATE KEY-----`);
          const out = filterSensitiveFields({ some_unremarkable_field: value }) as Record<
            string,
            string
          >;
          expect(out.some_unremarkable_field).toContain(
            "[REDACTED: base64-encoded private key file]",
          );
        });
      }

      // Public material that shares the record, and the `-----BEGIN ` start.
      for (const [label, plain] of [
        ["certificate", "-----BEGIN CERTIFICATE-----"],
        ["public key", "-----BEGIN PUBLIC KEY-----"],
        ["RSA public key", "-----BEGIN RSA PUBLIC KEY-----"],
        ["openssh ed25519 public key", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5"],
        ["openssh rsa public key", "ssh-rsa AAAAB3NzaC1yc2EAAAADAQAB"],
      ] as const) {
        it(`leaves a base64 ${label} alone`, () => {
          const value = body(plain);
          const out = scrubSecretValues(value);
          expect(out.hits).toHaveLength(0);
          expect(out.text).toBe(value);
        });
      }
    });

    it("redacts every private key in a whole configuration record at once", () => {
      const record = {
        id: 1,
        tcpport: 22,
        passwordauth: true,
        privatekey: PLACEHOLDER,
        host_ecdsa_key: PLACEHOLDER,
        host_ecdsa_key_pub: PLACEHOLDER,
        host_ed25519_key: PLACEHOLDER,
        host_ed25519_key_pub: PLACEHOLDER,
      };
      const out = filterSensitiveFields(record) as Record<string, unknown>;
      expect(out.privatekey).toBe("[REDACTED]");
      expect(out.host_ecdsa_key).toBe("[REDACTED]");
      expect(out.host_ed25519_key).toBe("[REDACTED]");
      // Non-secret fields survive, so the record stays useful.
      expect(out.tcpport).toBe(22);
      expect(out.passwordauth).toBe(true);
      expect(out.host_ecdsa_key_pub).toBe(PLACEHOLDER);
      expect(out.host_ed25519_key_pub).toBe(PLACEHOLDER);
    });

    // Floor on the allowlist, so that none of the cases above can pass by the
    // allowlist having been emptied.
    //
    // It belongs in a test rather than in the describe body. An assertion in
    // the body runs at collection time, and when it throws there vitest
    // reports the run as failed with "Tests  no tests" for this file — so the
    // whole suite does fail, but every other redaction check in the file
    // silently stops running, and the file's real coverage disappears behind
    // a single error.
    it("keeps the allowlist populated", () => {
      expect(NEVER_REDACT.size).toBeGreaterThanOrEqual(15);
    });
  });
});
