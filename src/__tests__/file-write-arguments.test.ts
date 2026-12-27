import { describe, it, expect, vi } from "vitest";
import { buildRegistry } from "../tools/index.js";
import { parseFileMode } from "../validation.js";
import type { TrueNASClient } from "../client.js";

/**
 * Two arguments of a file write that were accepted without being checked.
 *
 * `mode` was parsed with `parseInt(mode, 8)`, which stops at the first invalid
 * digit and returns what it has — so an invalid mode became a DIFFERENT valid
 * one rather than an error. And a `.json` path accepted content that does not
 * parse, which matters here more than elsewhere because this server cannot
 * delete a file: the unit of cleanup for a broken config is the dataset.
 */

const writeSpy = () => {
  const writes: Array<{ path: string; bytes: Buffer; opts: unknown }> = [];
  const client = {
    call: vi.fn(async () => ({ size: 1, mode: "0o644" })),
    putFileContent: vi.fn(async (path: string, bytes: Buffer, opts: unknown) => {
      writes.push({ path, bytes, opts });
      return 1;
    }),
  } as unknown as TrueNASClient;
  return { client, writes };
};

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

describe("an invalid mode is refused, not quietly turned into a different one", () => {
  // ⚠ THE CASE THAT MATTERS. parseInt("649", 8) returns 0o64: the 9 is dropped
  // and the file is created with a narrower permission than anything asked
  // for, with nothing reported.
  it('rejects "649" instead of applying 0o64', () => {
    expect(() => parseFileMode("649")).toThrow(/Invalid mode/);
    // The old behaviour, kept here as the reason this test exists.
    expect(parseInt("649", 8)).toBe(0o64);
  });

  it('rejects "0755xyz" instead of ignoring the trailing text', () => {
    expect(() => parseFileMode("0755xyz")).toThrow(/Invalid mode/);
    expect(parseInt("0755xyz", 8)).toBe(0o755);
  });

  it("rejects the other shapes that are not three or four octal digits", () => {
    for (const bad of ["", "7", "77", "75555", "8", "99", "-644", "0o644", " 644", "644 ", "6a4"]) {
      expect(() => parseFileMode(bad), bad).toThrow(/Invalid mode/);
    }
  });

  it("accepts three and four octal digits, and bounds the value by construction", () => {
    expect(parseFileMode("644")).toBe(0o644);
    expect(parseFileMode("0644")).toBe(0o644);
    expect(parseFileMode("755")).toBe(0o755);
    expect(parseFileMode("000")).toBe(0);
    expect(parseFileMode("7777")).toBe(0o7777);
    // Four digits cannot exceed 0o7777, so no separate range check is needed.
    expect(parseFileMode("7777")).toBeLessThanOrEqual(0o7777);
  });

  it("names what a valid mode looks like, so the next call is fixable", () => {
    expect(() => parseFileMode("649")).toThrow(/three or four octal digits/);
    expect(() => parseFileMode("649")).toThrow(/'644'/);
  });
});

describe("every action taking a mode validates it, not just the one that parsed it", () => {
  it("filesystem_put refuses and writes nothing", async () => {
    const { client, writes } = writeSpy();
    const reg = buildRegistry(client);
    await expect(
      reg.execute("filesystem", "filesystem_put", {
        path: "/mnt/tank/f",
        content: "x",
        mode: "649",
        confirm: true,
      }),
    ).rejects.toThrow(/Invalid mode/);
    expect(writes).toHaveLength(0);
  });

  // ⚠ These two never checked `mode` at all — they forwarded the string to the
  // middleware verbatim. filesystem_mkdir additionally has a DEFAULT, so a
  // caller passing a malformed mode got neither their mode nor the default.
  it("filesystem_mkdir refuses", async () => {
    const { client } = writeSpy();
    const reg = buildRegistry(client);
    await expect(
      reg.execute("filesystem", "filesystem_mkdir", {
        path: "/mnt/tank/d",
        mode: "649",
        confirm: true,
      }),
    ).rejects.toThrow(/Invalid mode/);
  });

  it("filesystem_set_permissions refuses", async () => {
    const { client } = writeSpy();
    const reg = buildRegistry(client);
    await expect(
      reg.execute("filesystem", "filesystem_set_permissions", {
        path: "/mnt/tank/f",
        mode: "0755xyz",
        confirm: true,
      }),
    ).rejects.toThrow(/Invalid mode/);
  });
});

describe("a .json path is not given content that does not parse", () => {
  it("refuses, and writes nothing", async () => {
    const { client, writes } = writeSpy();
    const reg = buildRegistry(client);
    await expect(
      reg.execute("filesystem", "filesystem_put", {
        path: "/mnt/tank/config.json",
        content: '{"a": 1,}',
        confirm: true,
      }),
    ).rejects.toThrow(/unparseable JSON/);
    expect(writes).toHaveLength(0);
  });

  // ⚠ CHECKED ON THE DECODED BYTES. A caller writing JSON as base64 is exactly
  // the one whose payload cannot be eyeballed, so a check on `content` alone
  // would be off where it is needed most.
  it("checks base64 content too, after decoding it", async () => {
    const { client, writes } = writeSpy();
    const reg = buildRegistry(client);
    await expect(
      reg.execute("filesystem", "filesystem_put", {
        path: "/mnt/tank/config.json",
        content_base64: b64('{"a": 1,}'),
        confirm: true,
      }),
    ).rejects.toThrow(/unparseable JSON/);
    expect(writes).toHaveLength(0);
  });

  it("allows valid JSON through either channel", async () => {
    const { client, writes } = writeSpy();
    const reg = buildRegistry(client);
    await reg.execute("filesystem", "filesystem_put", {
      path: "/mnt/tank/a.json",
      content: '{"a": 1}',
      confirm: true,
    });
    await reg.execute("filesystem", "filesystem_put", {
      path: "/mnt/tank/b.json",
      content_base64: b64("[1, 2, 3]"),
      confirm: true,
    });
    expect(writes).toHaveLength(2);
  });

  it("does not check a path that is not .json", async () => {
    const { client, writes } = writeSpy();
    const reg = buildRegistry(client);
    await reg.execute("filesystem", "filesystem_put", {
      path: "/mnt/tank/notes.txt",
      content: "not json at all",
      confirm: true,
    });
    expect(writes).toHaveLength(1);
  });

  it("matches the extension case-insensitively", async () => {
    const { client, writes } = writeSpy();
    const reg = buildRegistry(client);
    await expect(
      reg.execute("filesystem", "filesystem_put", {
        path: "/mnt/tank/Config.JSON",
        content: "nope",
        confirm: true,
      }),
    ).rejects.toThrow(/unparseable JSON/);
    expect(writes).toHaveLength(0);
  });

  it("skips the check on append, where a fragment is not expected to parse", async () => {
    const { client, writes } = writeSpy();
    const reg = buildRegistry(client);
    await reg.execute("filesystem", "filesystem_put", {
      path: "/mnt/tank/log.json",
      content: '{"partial": ',
      append: true,
      confirm: true,
    });
    expect(writes).toHaveLength(1);
  });

  it("skips the check on force, for a deliberately non-JSON file", async () => {
    const { client, writes } = writeSpy();
    const reg = buildRegistry(client);
    await reg.execute("filesystem", "filesystem_put", {
      path: "/mnt/tank/template.json",
      content: "{{ rendered_later }}",
      force: true,
      confirm: true,
    });
    expect(writes).toHaveLength(1);
  });

  it("says why it cannot be taken back, and names the escape", async () => {
    const { client } = writeSpy();
    const reg = buildRegistry(client);
    const call = reg.execute("filesystem", "filesystem_put", {
      path: "/mnt/tank/config.json",
      content: "{",
      confirm: true,
    });
    await expect(call).rejects.toThrow(/no way to delete a file/);
    // And it names the escape, so a caller with a legitimate reason is not stuck.
    await expect(
      reg.execute("filesystem", "filesystem_put", {
        path: "/mnt/tank/config2.json",
        content: "{",
        confirm: true,
      }),
    ).rejects.toThrow(/force: true/);
  });
});

/**
 * ⚠ `JSON.parse`'s own message quotes the input. A `.json` file is exactly the
 * kind that holds a password, so the refusal must carry a LOCATION and nothing
 * from the document.
 */
describe("the refusal does not repeat the file's content", () => {
  // Chosen to hit the form that quotes most: a document that is not JSON at all
  // produces `Unexpected token 'S', "…" is not valid JSON` with ~30 characters
  // of the input inlined.
  const MARKER = "hunter2-SECRETMARKER-do-not-echo";

  const brokenDocs = [
    ["not JSON at all", MARKER],
    ["a truncated object", `{"password": "${MARKER}"`],
    ["a trailing comma", `{\n  "password": "${MARKER}",\n}`],
    ["trailing junk after a valid document", `{"a":1}{"password":"${MARKER}"}`],
  ] as const;

  for (const [shape, doc] of brokenDocs) {
    it(`says nothing from the document — ${shape}, as text`, async () => {
      const { client, writes } = writeSpy();
      const reg = buildRegistry(client);
      let caught = "";
      await reg
        .execute("filesystem", "filesystem_put", {
          path: "/mnt/tank/config.json",
          content: doc,
          confirm: true,
        })
        .catch((e: Error) => {
          caught = e.message;
        });

      expect(caught).toMatch(/not valid JSON/);
      expect(caught).not.toContain(MARKER);
      expect(caught).not.toContain("hunter2");
      expect(caught).not.toContain("SECRETMARKER");
      expect(writes).toHaveLength(0);
    });

    it(`says nothing from the document — ${shape}, as base64`, async () => {
      const { client, writes } = writeSpy();
      const reg = buildRegistry(client);
      let caught = "";
      await reg
        .execute("filesystem", "filesystem_put", {
          path: "/mnt/tank/config.json",
          content_base64: b64(doc),
          confirm: true,
        })
        .catch((e: Error) => {
          caught = e.message;
        });

      expect(caught).toMatch(/not valid JSON/);
      expect(caught).not.toContain(MARKER);
      expect(caught).not.toContain("SECRETMARKER");
      expect(writes).toHaveLength(0);
    });
  }

  // A positive control: without it, a refusal that said nothing at all would
  // pass every assertion above.
  it("still says WHERE, so the mistake is findable in a file the caller has", async () => {
    const { client } = writeSpy();
    const reg = buildRegistry(client);
    let caught = "";
    await reg
      .execute("filesystem", "filesystem_put", {
        path: "/mnt/tank/config.json",
        content: `{\n  "password": "${MARKER}",\n}`,
        confirm: true,
      })
      .catch((e: Error) => {
        caught = e.message;
      });

    expect(caught).toMatch(/line \d+/);
    expect(caught).toMatch(/column \d+/);
    expect(caught).toMatch(/character offset \d+/);
  });

  it("names the path, which is the caller's own argument and not file content", async () => {
    const { client } = writeSpy();
    const reg = buildRegistry(client);
    let caught = "";
    await reg
      .execute("filesystem", "filesystem_put", {
        path: "/mnt/tank/config.json",
        content: MARKER,
        confirm: true,
      })
      .catch((e: Error) => {
        caught = e.message;
      });

    expect(caught).toContain("/mnt/tank/config.json");
  });
});
