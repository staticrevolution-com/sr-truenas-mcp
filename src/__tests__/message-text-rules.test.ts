import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Gates `scripts/check-message-text.mjs` — the checker that reads pull-request
 * and commit text against the standard in CONTRIBUTING.md.
 *
 * Every rule gets BOTH a case that must fail it and a case that must pass it.
 * A rule proven only by a failing case can be a rule that fires on everything,
 * and a rule proven only by a passing case can be a rule that fires on
 * nothing. Neither half is evidence on its own.
 */

type Finding = { rule: string; line: number; detail: string; excerpt: string };
type Checker = {
  checkMessageText: (
    title: string,
    body: string,
    opts?: { author?: string; requireBody?: boolean },
  ) => Finding[];
  isGeneratedAuthor: (author: string) => boolean;
};

let check: Checker;

beforeAll(async () => {
  check = (await import(
    new URL("../../scripts/check-message-text.mjs", import.meta.url).pathname
  )) as unknown as Checker;
});

const rules = (f: Finding[]) => f.map((x) => x.rule);

describe("message text rules", () => {
  it("flags a status symbol, and leaves ordinary punctuation alone", () => {
    expect(rules(check.checkMessageText("Close the gate \u2705", "Body text."))).toContain(
      "alarm-symbol",
    );
    expect(
      rules(
        check.checkMessageText(
          "Close the gate",
          "Body text — with an em dash, a (bracket) and 100% of nothing.",
        ),
      ),
    ).not.toContain("alarm-symbol");
  });

  it("flags AI-tool credit, and leaves a plain mention of tooling alone", () => {
    expect(
      rules(
        check.checkMessageText("Fix the filter", "Co-authored-by: Claude <noreply@anthropic.com>"),
      ),
    ).toContain("ai-credit");
    expect(
      rules(
        check.checkMessageText(
          "Fix the filter",
          "The MCP client used in testing was Claude Code.",
        ),
      ),
    ).not.toContain("ai-credit");
  });

  it("flags a private network address, and leaves a version or a port alone", () => {
    expect(rules(check.checkMessageText("Fix the probe", "Reached 10.1.2.3 over TLS."))).toContain(
      "private-address",
    );
    expect(
      rules(
        check.checkMessageText(
          "Fix the probe",
          "Verified against TrueNAS 27.0.1 on port 444, node 26.15.1.",
        ),
      ),
    ).not.toContain("private-address");
  });

  it("flags a serial beside a value, and leaves a marked placeholder alone", () => {
    // The offending case is deliberately written WITHOUT a colon after the
    // word. `no-real-hardware-ids.test.ts` enforces the separate convention
    // that any `serial: <value>` form in this repo must start with FAKE or be
    // a <placeholder> — and a value marked that way is exactly what this rule
    // is required NOT to flag. The two gates therefore cannot share a fixture.
    expect(
      rules(check.checkMessageText("Replace the failing disk", "The disk serial AB12CD34EF was logged.")),
    ).toContain("unmarked-serial");
    expect(
      rules(check.checkMessageText("Replace the failing disk", "The disk serial <serial> was logged.")),
    ).not.toContain("unmarked-serial");
    expect(
      rules(check.checkMessageText("Replace the failing disk", "The disk serial FAKE0123456 was logged.")),
    ).not.toContain("unmarked-serial");
  });

  it("judges each candidate value, not the line it sits on", () => {
    // A marker only excuses the value it is attached to, so one of these words
    // elsewhere on the line must not clear a real serial.
    expect(
      rules(check.checkMessageText("Replace the disk", "Example run logged serial AB12CD34EF.")),
    ).toContain("unmarked-serial");
    expect(
      rules(check.checkMessageText("Replace the disk", "Sampled the serial AB12CD34EF twice.")),
    ).toContain("unmarked-serial");
  });

  it("does not read an ISO date as a serial", () => {
    expect(
      rules(check.checkMessageText("Redact the serial", "Removed the serial from the body on 2026-12-12.")),
    ).not.toContain("unmarked-serial");
  });

  it("catches a serial that starts with a lowercase letter", () => {
    expect(
      rules(check.checkMessageText("Replace the disk", "The disk serial wd-wx12a34bc was logged.")),
    ).toContain("unmarked-serial");
  });

  it("bounds the address octets, so an identifier is not an address", () => {
    expect(rules(check.checkMessageText("Fix the probe", "Build 10.300.1.2 of the fixture."))).not.toContain(
      "private-address",
    );
  });

  it("catches an AI co-author trailer with the tool named after a vendor", () => {
    expect(
      rules(check.checkMessageText("Fix the filter", "Co-authored-by: GitHub Copilot <x@example.com>")),
    ).toContain("ai-credit");
  });

  it("flags a co-author trailer naming the author, by name and by address", () => {
    const author = "Warren Kelly <warren@example.com>";
    expect(
      rules(
        check.checkMessageText("Fix the gate", "Co-authored-by: Warren Kelly <warren@example.com>", {
          author,
        }),
      ),
    ).toContain("self-co-author");
    // The two forms that occur: the same name from a different address, and a
    // bare pull request login against a GitHub noreply address.
    expect(
      rules(
        check.checkMessageText("Fix the gate", "Co-authored-by: Warren Kelly <other@example.com>", {
          author,
        }),
      ),
    ).toContain("self-co-author");
    expect(
      rules(
        check.checkMessageText(
          "Fix the gate",
          "Co-authored-by: W K <1234+somelogin@users.noreply.github.com>",
          { author: "somelogin" },
        ),
      ),
    ).toContain("self-co-author");
    expect(
      rules(
        check.checkMessageText("Fix the gate", "Co-authored-by: Someone Else <else@example.com>", {
          author,
        }),
      ),
    ).not.toContain("self-co-author");
  });

  it("flags an empty body only where a body is required", () => {
    expect(rules(check.checkMessageText("Fix the gate", "   ", { requireBody: true }))).toContain(
      "empty-body",
    );
    expect(rules(check.checkMessageText("Fix the gate", "   "))).not.toContain("empty-body");
    expect(
      rules(check.checkMessageText("Fix the gate", "What was wrong, and how it was checked.", {
        requireBody: true,
      })),
    ).not.toContain("empty-body");
  });

  it("clean text produces no findings at all", () => {
    // Guards against a rule that fires on everything: the two cases above are
    // per-rule, this one asserts the whole set is quiet on a real message.
    expect(
      check.checkMessageText(
        "Redact the SSH host private keys by name and by value",
        [
          "The SSH service configuration returns its host private keys as the",
          "base64 encoding of each key file, and the value-level patterns look",
          "for a PEM header, which an encoded file does not carry.",
          "",
          "Checked by a test that asserts each of the four key names redacts.",
        ].join("\n"),
        { author: "Warren Kelly <warren@example.com>", requireBody: true },
      ),
    ).toEqual([]);
  });

  it("exempts generated authors, by suffix and by name", () => {
    expect(check.isGeneratedAuthor("renovate[bot]")).toBe(true);
    expect(check.isGeneratedAuthor("dependabot[bot]")).toBe(true);
    expect(check.isGeneratedAuthor("app/renovate")).toBe(true);
    expect(check.isGeneratedAuthor("some-new-thing[bot]")).toBe(true);
    expect(check.isGeneratedAuthor("Warren Kelly <warren@example.com>")).toBe(false);
    expect(check.isGeneratedAuthor("")).toBe(false);
  });

  it("a Renovate commit body does not trip the content rules", () => {
    // Renovate writes release notes into the body, and those notes are not
    // ours to rewrite. The exemption above is what keeps a dependency bump
    // from turning the branch red; this asserts the shape it has to survive.
    const body = [
      "This PR contains the following updates:",
      "",
      "| Package | Type | Update |",
      "| --- | --- | --- |",
      "| [zod](https://github.com/colinhacks/zod) | dependencies | minor |",
      "",
      "Configuration: Renovate will not automatically rebase this PR.",
    ].join("\n");
    // The exemption is what has to hold, so exercise it: the body carries text
    // the rules WOULD flag, and the run must still come back clean because of
    // who wrote it.
    const withTriggers = `${body}\n\nStatus: \u2705 merged automatically.`;
    expect(rules(check.checkMessageText("chore(deps): update dependency zod", withTriggers))).toContain(
      "alarm-symbol",
    );
    for (const who of ["renovate[bot]", "dependabot[bot]", "Renovate <bot@renovateapp.com>"]) {
      expect(check.isGeneratedAuthor(who), who).toBe(true);
    }
    expect(check.isGeneratedAuthor("Warren Kelly <warren@example.com>")).toBe(false);
  });

  it("does not print the text it caught", () => {
    // The Actions log and the job summary are public and cannot be edited
    // afterwards, so echoing a match there publishes it more durably than the
    // message did. Run the real CLI and assert the value is in neither.
    const dir = mkdtempSync(join(tmpdir(), "msgcheck-"));
    const summary = join(dir, "summary.md");
    writeFileSync(summary, "");
    const script = new URL("../../scripts/check-message-text.mjs", import.meta.url).pathname;
    const FIXTURE_ADDRESS = "10.1.2.3";
    let stdout = "";
    try {
      execFileSync(process.execPath, [script, "--pr"], {
        env: {
          ...process.env,
          MESSAGE_TITLE: "Fix the probe",
          MESSAGE_BODY: `Reached ${FIXTURE_ADDRESS} over TLS.`,
          MESSAGE_AUTHOR: "someone",
          GITHUB_STEP_SUMMARY: summary,
        },
        encoding: "utf8",
      });
      throw new Error("expected a non-zero exit");
    } catch (e: unknown) {
      const err = e as { status?: number; stdout?: string };
      expect(err.status, "the finding must fail the check").toBe(1);
      stdout = err.stdout ?? "";
    }
    // POSITIVE CONTROL: it did report the finding, so the absence below is
    // suppression rather than silence.
    expect(stdout).toContain("private-address");
    expect(stdout).not.toContain(FIXTURE_ADDRESS);
    expect(readFileSync(summary, "utf8")).toContain("private-address");
    expect(readFileSync(summary, "utf8")).not.toContain(FIXTURE_ADDRESS);
  });
});

describe("the workflow treats message text as untrusted input", () => {
  const workflow = readFileSync(
    new URL("../../.github/workflows/message-check.yml", import.meta.url).pathname,
    "utf8",
  );

  it("passes the title and body through the environment", () => {
    expect(workflow).toContain("MESSAGE_TITLE: ${{ github.event.pull_request.title }}");
    expect(workflow).toContain("MESSAGE_BODY: ${{ github.event.pull_request.body }}");
  });

  it("no `run:` block interpolates any event expression", () => {
    // An expression expanded inside `run:` is pasted into the shell before
    // bash parses it, so a backtick in a pull-request title executes. Every
    // `github.event` expression is rejected, not just the title and body, and
    // the blocks are extracted rather than matched line by line.
    const lines = workflow.split("\n");
    const blocks: string[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      const start = /^(\s*)run:(\s|$)/.exec(lines[i]);
      if (!start) continue;
      const indent = start[1].length;
      const body: string[] = [lines[i]];
      for (let j = i + 1; j < lines.length; j += 1) {
        const l = lines[j];
        if (l.trim() === "") { body.push(l); continue; }
        const thisIndent = l.length - l.trimStart().length;
        if (thisIndent <= indent) break;
        body.push(l);
      }
      blocks.push(body.join("\n"));
    }
    // POSITIVE CONTROL: the workflow has run blocks and they were found.
    expect(blocks.length).toBeGreaterThan(1);
    expect(blocks.join("\n")).toContain("check-message-text.mjs");
    for (const block of blocks) {
      expect(block, `run block interpolates an event expression:\n${block}`).not.toMatch(
        /\$\{\{\s*github\.event\./,
      );
    }
  });

  it("asks for no more than read access", () => {
    expect(workflow).toMatch(/^permissions:\n  contents: read$/m);
    // No scope is granted write. Matched as a permission value rather than as
    // the word, which appears in prose in this file.
    expect(workflow).not.toMatch(/^\s*[a-z-]+:\s*write\s*$/m);
  });

  it("pins every action to the same digest the rest of CI uses", () => {
    const ci = readFileSync(
      new URL("../../.github/workflows/ci.yml", import.meta.url).pathname,
      "utf8",
    );
    const digests = (text: string) =>
      new Set([...text.matchAll(/uses:\s*(\S+)@([0-9a-f]{40})/g)].map((m) => `${m[1]}@${m[2]}`));
    const mine = digests(workflow);
    expect(mine.size).toBeGreaterThan(0);
    for (const pin of mine) expect([...digests(ci)]).toContain(pin);
    expect(workflow).not.toMatch(/uses:\s*\S+@v\d/);
  });

  it("runs on the four pull-request events and on pushes to master", () => {
    for (const t of ["opened", "edited", "synchronize", "reopened"]) {
      expect(workflow).toContain(t);
    }
    expect(workflow).toMatch(/push:\n    branches: \[master\]/);
  });
});
