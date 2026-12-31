import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

/**
 * Gates the instructions a reader is asked to follow.
 *
 * The counts in these documents are already checked by `doc-sync.test.ts`.
 * What was not checked is whether the commands and examples around those
 * counts work: a tool-call example with the parameters at the wrong nesting
 * level, an action name that does not exist, an install path for a registry
 * this package was never published to. Each of those is green under every
 * other check in the suite, because none of them is a number.
 */

const root = new URL("../..", import.meta.url).pathname;
const read = (p: string) => readFileSync(join(root, p), "utf8");

/** Documents written for someone installing or operating the server. */
const READER_DOCS = [
  "README.md",
  "docs/INSTALL.md",
  "docs/CONFIGURATION.md",
  "docs/TROUBLESHOOTING.md",
];

/** Everything scanned for tool-call examples: the reader docs plus the rest. */
const EXAMPLE_SOURCES = [
  ...READER_DOCS,
  "docs/ARCHITECTURE.md",
  "CONTRIBUTING.md",
  "COMPARISON.md",
  ".github/ISSUE_TEMPLATE/bug_report.yml",
];

describe("documented environment variables match the code", () => {
  /** Every `TRUENAS_*` variable the source actually reads. Re-derived, not listed. */
  const readByCode = (): Set<string> => {
    const files = execFileSync("git", ["ls-files", "-z", "src"], { cwd: root, encoding: "utf8" })
      .split("\0")
      .filter((f) => f.endsWith(".ts") && !f.includes("__tests__"));
    const found = new Set<string>();
    for (const f of files) {
      for (const m of read(f).matchAll(/\benv(?:ironment)?\s*(?:\.|\[\s*")(TRUENAS_[A-Z_]+)/g)) {
        found.add(m[1]);
      }
    }
    return found;
  };

  const documented = (): Set<string> =>
    new Set([...read("docs/CONFIGURATION.md").matchAll(/`(TRUENAS_[A-Z_]+)`/g)].map((m) => m[1]));

  it("the scan finds the variables it is meant to police", () => {
    // POSITIVE CONTROL. Both sides of the comparison below are derived by
    // regex, and two empty sets compare equal — which reads as a pass.
    const code = readByCode();
    expect(code.size).toBeGreaterThan(5);
    expect(code).toContain("TRUENAS_URL");
    expect(code).toContain("TRUENAS_DATASET_FENCE");
    expect(documented().size).toBeGreaterThan(5);
  });

  it("CONFIGURATION.md documents every variable the code reads", () => {
    const missing = [...readByCode()].filter((v) => !documented().has(v)).sort();
    expect(missing, `undocumented: ${missing.join(", ")}`).toEqual([]);
  });

  it("CONFIGURATION.md names no variable the code does not read", () => {
    const code = readByCode();
    const invented = [...documented()].filter((v) => !code.has(v)).sort();
    expect(invented, `documented but never read: ${invented.join(", ")}`).toEqual([]);
  });
});

describe("documented tool-call examples use the real parameter shape", () => {
  /**
   * The top-level keys the tool actually accepts, read out of the schema in
   * `mcp-adapter.ts` rather than restated here. A restated list is a second
   * thing to decay.
   */
  const schemaKeys = (): Set<string> => {
    const src = read("src/mcp-adapter.ts");
    const block = src.slice(src.indexOf("const TRUENAS_TOOL_SCHEMA"));
    return new Set([...block.matchAll(/^  ([a-z_]+): z$/gm)].map((m) => m[1]));
  };

  /**
   * Every `truenas({ ... })` example, parsed with BALANCED BRACES.
   *
   * A non-greedy `\{([\s\S]*?)\}` stops at the first `}`, which is the one
   * closing `params: { ... }` — so every key written after a nested object was
   * outside the captured text and was never checked. This walks the braces
   * instead, and records the top-level keys separately from the whole body.
   */
  const examples = (): Array<{ file: string; text: string; topKeys: string[] }> => {
    const out: Array<{ file: string; text: string; topKeys: string[] }> = [];
    for (const file of EXAMPLE_SOURCES) {
      const body = read(file);
      for (const m of body.matchAll(/truenas\(\s*\{/g)) {
        const open = body.indexOf("{", m.index);
        let depth = 0;
        let end = -1;
        for (let i = open; i < body.length; i += 1) {
          if (body[i] === "{") depth += 1;
          else if (body[i] === "}") {
            depth -= 1;
            if (depth === 0) { end = i; break; }
          }
        }
        if (end === -1) continue;
        const text = body.slice(open + 1, end);
        // Top-level keys only: skip anything inside a nested object.
        const topKeys: string[] = [];
        let d = 0;
        for (const km of text.matchAll(/[{}]|(?:^|,)\s*([a-z_]+)\s*:/g)) {
          if (km[0] === "{") d += 1;
          else if (km[0] === "}") d -= 1;
          else if (d === 0 && km[1]) topKeys.push(km[1]);
        }
        out.push({ file, text, topKeys });
      }
    }
    return out;
  };

  it("the schema and the example corpus are both non-empty", () => {
    expect(schemaKeys()).toContain("category");
    expect(schemaKeys()).toContain("params");
    expect(examples().length).toBeGreaterThan(3);
  });

  it("the brace walker sees keys written after a nested object", () => {
    // POSITIVE CONTROL for the parser itself, not for the docs: the corpus must
    // contain at least one example with a key after `params: { ... }`, or the
    // test below would pass without ever reaching such a key.
    const after = examples().filter((ex) => {
      const p = ex.text.indexOf("params");
      return p !== -1 && /[a-z_]+\s*:/.test(ex.text.slice(ex.text.indexOf("}", p) + 1));
    });
    expect(after.length, "no example has a key after params: { ... }").toBeGreaterThan(0);
    for (const ex of after) expect(ex.topKeys).toContain("params");
  });

  it("no example passes a key the tool does not accept", () => {
    const allowed = schemaKeys();
    const bad: string[] = [];
    for (const ex of examples()) {
      for (const key of ex.topKeys) {
        if (!allowed.has(key)) bad.push(`${ex.file}: ${key}`);
      }
    }
    expect(bad, `unknown top-level keys: ${bad.join(", ")}`).toEqual([]);
  });

  it("no example uses a `mode` key — discovery is driven by what is omitted", () => {
    for (const ex of examples()) {
      expect(`${ex.file}: ${ex.text}`).not.toMatch(/\bmode\s*:/);
    }
    // `mode:` also appeared in prose, outside any call, where the parser above
    // cannot see it.
    for (const file of EXAMPLE_SOURCES) {
      expect(read(file), `${file} describes a mode option`).not.toMatch(
        /`?\bmode:\s*"[a-z_]+"/,
      );
    }
  });

  it("no document calls the tool without its argument object", () => {
    // `truenas(category: "storage")` is not valid in any client. The brace
    // parser above cannot see it, because it requires the brace.
    for (const file of EXAMPLE_SOURCES) {
      const bad = [...read(file).matchAll(/truenas\(\s*(?!\{|\)|"|'|\$)[A-Za-z_]/g)];
      expect(bad.map((m) => m[0]), `${file} calls truenas without braces`).toEqual([]);
    }
  });
});

describe("documented actions exist", () => {
  /**
   * Actions that actually register. Tier 0 is excluded: those eight are in the
   * tier map and are deliberately never registered, so a document naming one
   * as something a caller can invoke is as wrong as naming one that does not
   * exist at all.
   */
  const registering = (): Set<string> => {
    const src = read("src/safety.ts");
    const all = [...src.matchAll(/^\s*([a-z][a-z0-9_]+):\s*SafetyTier\.(\w+)/gm)];
    return new Set(all.filter((m) => m[2] !== "Blocked").map((m) => m[1]));
  };

  /** Action names the documents put in an `action:` position. */
  const namedInExamples = (): Array<{ file: string; name: string }> => {
    const out: Array<{ file: string; name: string }> = [];
    for (const file of EXAMPLE_SOURCES) {
      for (const m of read(file).matchAll(/\baction:\s*"([a-z][a-z0-9_]+)"/g)) {
        out.push({ file, name: m[1] });
      }
    }
    return out;
  };

  it("the action map and the example corpus were both read", () => {
    const reg = registering();
    expect(reg.size).toBeGreaterThan(250);
    // Tier 0 really is excluded, so the set below is the registering one.
    expect(reg.has("system_reboot")).toBe(false);
    expect(reg.has("truenas_api_call")).toBe(false);
    expect(namedInExamples().length).toBeGreaterThan(2);
  });

  it("every action a document invokes in an example really registers", () => {
    const reg = registering();
    const bad = namedInExamples().filter((x) => !reg.has(x.name));
    expect(bad.map((x) => `${x.file}: ${x.name}`), "actions that do not register").toEqual([]);
  });

  it("no reader document names a retired action", () => {
    // Named explicitly because prose mentions it outside an `action:` position,
    // which the derivation above cannot reach.
    const RETIRED = ["disk_query"];
    for (const name of RETIRED) {
      expect(registering().has(name), `${name} is not a registered action`).toBe(false);
      for (const file of EXAMPLE_SOURCES) {
        expect(read(file), `${file} still names ${name}`).not.toContain(`\`${name}\``);
      }
    }
  });
});

describe("install instructions describe paths that exist", () => {
  it("no document tells a reader to install from a package registry", () => {
    for (const file of EXAMPLE_SOURCES) {
      const body = read(file);
      // `npm install` with no package name is a from-source build, which is a
      // real path. Naming this package is not: it was never published.
      expect(body, `${file} installs from a registry`).not.toMatch(
        /npm (install|i|update|uninstall)[^\n]*\bsr-truenas-mcp\b/,
      );
      expect(body, `${file} invokes the package via npx`).not.toMatch(/npx\s+sr-truenas-mcp/);
      // The claim form, which is prose rather than a command.
      expect(body, `${file} claims the package is published`).not.toMatch(
        /published\s+to\s+(the\s+)?npm/i,
      );
    }
  });

  it("no document pins a concrete version a reader should copy", () => {
    // A version written into a guide is right only on the day it is written,
    // and a reader who copies it pins something older than the release they
    // are reading about.
    for (const file of READER_DOCS) {
      const hits = [...read(file).matchAll(/:v\d+\.\d+\.\d+/g)].map((m) => m[0]);
      expect(hits, `${file} pins ${hits.join(", ")}`).toEqual([]);
    }
  });

  it("every document that shows port 444 says 443 is the default", () => {
    // 444 is the development system's port. A document that shows it without
    // saying so sends a reader to probe the wrong port and read the timeout as
    // a middleware fault.
    const shows444 = READER_DOCS.concat("CONTRIBUTING.md").filter((f) => read(f).includes(":444"));
    expect(shows444.length, "no document shows port 444 at all").toBeGreaterThan(2);
    for (const file of shows444) {
      expect(read(file), `${file} shows 444 without naming 443 as the default`).toMatch(
        /443 unless\s+(you have\s+|)changed/,
      );
    }
  });

  it("no document runs the server against closed stdin without a time limit", () => {
    // Measured: closing stdin does not end the process — it waits for an MCP
    // client. A command written without a bound hangs for whoever follows it.
    const SOURCES = [...READER_DOCS, "CONTRIBUTING.md", "docs/ARCHITECTURE.md"];
    const found: string[] = [];
    const bad: string[] = [];
    for (const file of SOURCES) {
      for (const line of read(file).split("\n")) {
        if (!/<\s*\/dev\/null/.test(line)) continue;
        if (!/\b(sr-truenas-mcp|dist\/cli\.js)\b/.test(line)) continue;
        found.push(`${file}: ${line.trim()}`);
        if (!/\btimeout\s+\d+/.test(line)) bad.push(`${file}: ${line.trim()}`);
      }
    }
    // POSITIVE CONTROL: the corpus contains such commands, so an empty `bad`
    // means they all carry a limit rather than that none were found.
    expect(found.length, "no document runs the server at all").toBeGreaterThan(2);
    expect(bad, "commands with no time limit").toEqual([]);
  });

  it("INSTALL.md does not call 444 the TrueNAS default port", () => {
    // 444 is the port of the system this was developed against. TrueNAS serves
    // the middleware on the web UI's port, 443 unless changed, so a reader
    // told that 444 is the default probes the wrong port and reads the
    // timeout as a middleware problem.
    const body = read("docs/INSTALL.md");
    expect(body).not.toMatch(/By default, this is on TCP port 444/);
    expect(body).toContain("443 unless you have changed it");
  });
});
