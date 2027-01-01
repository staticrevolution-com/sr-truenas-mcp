import { describe, it, expect } from "vitest";
import { validateDatasetName, validateHomeDirectory, validateTrueNASPath } from "../validation.js";

describe("validateTrueNASPath", () => {
  it("accepts valid /mnt/ paths", () => {
    expect(validateTrueNASPath("/mnt/tank/data")).toBe("/mnt/tank/data");
    expect(validateTrueNASPath("/mnt/pool/dataset/folder")).toBe("/mnt/pool/dataset/folder");
  });

  it("normalizes multiple slashes", () => {
    expect(validateTrueNASPath("/mnt//tank///data")).toBe("/mnt/tank/data");
  });

  it("rejects path traversal with ..", () => {
    expect(() => validateTrueNASPath("/mnt/tank/../etc/passwd")).toThrow("..");
    expect(() => validateTrueNASPath("/mnt/tank/data/../../etc")).toThrow("..");
    expect(() => validateTrueNASPath("../../etc/passwd")).toThrow("..");
    expect(() => validateTrueNASPath("/mnt/..")).toThrow("..");
    expect(() => validateTrueNASPath("/mnt/tank/..")).toThrow("..");
  });

  it("rejects a backslash-separated traversal", () => {
    // A backslash is a legal character in a Linux filename, so it is not a
    // separator to the middleware. An SMB share path is read by software
    // whose client protocol does treat it as one, so the traversal check
    // splits on it too — which KEEPS these refusals rather than adding them:
    // the substring rule this replaced refused any string containing "..".
    expect(() => validateTrueNASPath("/mnt/tank/..\\etc")).toThrow("..");
    expect(() => validateTrueNASPath("/mnt/tank/sub\\..\\etc")).toThrow("..");
  });

  it("accepts `..` inside a path component", () => {
    // Only a whole `..` component traverses. "backup..2026" is a directory
    // name, and one a pool accepts, so refusing it blocked a real path.
    expect(validateTrueNASPath("/mnt/tank/backup..2026")).toBe("/mnt/tank/backup..2026");
    expect(validateTrueNASPath("/mnt/tank/a..b/c..d")).toBe("/mnt/tank/a..b/c..d");
    expect(validateTrueNASPath("/mnt/tank/...")).toBe("/mnt/tank/...");
  });

  it("does not decode an encoded traversal, because nothing downstream does", () => {
    // `%2e%2e` reaches the middleware as those six literal characters: a path
    // travels inside a JSON-RPC parameter list, and the two file-transfer
    // actions send it in a multipart body rather than in a URL, so no layer
    // between here and the syscall percent-decodes it. Decoding here would
    // refuse a legal, if odd, filename and protect nothing.
    expect(validateTrueNASPath("/mnt/tank/%2e%2e/etc")).toBe("/mnt/tank/%2e%2e/etc");
  });

  it("applies the same component rule to a home directory", () => {
    expect(() => validateHomeDirectory("/mnt/tank/../etc")).toThrow("..");
    expect(() => validateHomeDirectory("/mnt/tank/..\\etc")).toThrow("..");
    expect(validateHomeDirectory("/mnt/tank/home..2026")).toBe("/mnt/tank/home..2026");
  });

  it("rejects paths not starting with /mnt/", () => {
    expect(() => validateTrueNASPath("/etc/shadow")).toThrow("/mnt/");
    expect(() => validateTrueNASPath("/var/log")).toThrow("/mnt/");
    expect(() => validateTrueNASPath("/root/.ssh")).toThrow("/mnt/");
    expect(() => validateTrueNASPath("mnt/tank")).toThrow("/mnt/");
  });

  it("rejects null bytes", () => {
    expect(() => validateTrueNASPath("/mnt/tank/data\0")).toThrow("null bytes");
    expect(() => validateTrueNASPath("/mnt/tank\0/data")).toThrow("null bytes");
  });

  it("rejects empty or non-string input", () => {
    expect(() => validateTrueNASPath("")).toThrow("required");
    expect(() => validateTrueNASPath(null as unknown as string)).toThrow("required");
    expect(() => validateTrueNASPath(undefined as unknown as string)).toThrow("required");
  });
});

describe("validateDatasetName", () => {
  it("accepts simple dataset names", () => {
    expect(validateDatasetName("tank")).toBe("tank");
    expect(validateDatasetName("tank/data")).toBe("tank/data");
    expect(validateDatasetName("pool/datasets/mydata")).toBe("pool/datasets/mydata");
  });

  it("accepts allowed special characters", () => {
    expect(validateDatasetName("tank/my_data")).toBe("tank/my_data");
    expect(validateDatasetName("tank/my-data")).toBe("tank/my-data");
    expect(validateDatasetName("tank/snap:1")).toBe("tank/snap:1");
    expect(validateDatasetName("tank/v1.0")).toBe("tank/v1.0");
  });

  it("rejects path traversal", () => {
    expect(() => validateDatasetName("tank/../other")).toThrow("..");
    expect(() => validateDatasetName("../tank")).toThrow("..");
    expect(() => validateDatasetName("..")).toThrow("..");
    expect(() => validateDatasetName("tank/..")).toThrow("..");
  });

  it("rejects null bytes", () => {
    expect(() => validateDatasetName("tank\0/data")).toThrow("null bytes");
    expect(() => validateDatasetName("tank/data\0")).toThrow("null bytes");
  });

  it("rejects empty or non-string input", () => {
    expect(() => validateDatasetName("")).toThrow("required");
    expect(() => validateDatasetName(null as unknown as string)).toThrow("required");
    expect(() => validateDatasetName(undefined as unknown as string)).toThrow("required");
  });

  it("rejects names exceeding 255 characters", () => {
    const longName = "tank/" + "a".repeat(251); // 256 total
    expect(() => validateDatasetName(longName)).toThrow("255");
    const okName = "tank/" + "a".repeat(250); // 255 total
    expect(validateDatasetName(okName)).toBe(okName);
  });

  it("rejects disallowed characters", () => {
    // A space is NOT one of these: ZFS accepts it inside a component, and a
    // name containing one is asserted to be accepted below, against the
    // middleware's own test cases.
    expect(() => validateDatasetName("tank/data;rm -rf")).toThrow("alphanumerics");
    expect(() => validateDatasetName("tank/data*")).toThrow("alphanumerics");
    expect(() => validateDatasetName("tank/data?foo")).toThrow("alphanumerics");
    expect(() => validateDatasetName("tank/$INJECTED")).toThrow("alphanumerics");
    expect(() => validateDatasetName("tank/data\nfoo")).toThrow("alphanumerics");
  });
  /**
   * The rules below come from the source, not from the names that happen to
   * exist on any one system: `valid_char()` in OpenZFS
   * `module/zcommon/zfs_namecheck.c`, and TrueNAS's
   * `truenas_pylibzfs.name_is_valid(type=ZFS_TYPE_FILESYSTEM)`, which is
   * `zfs_name_valid()` plus `name[strlen(name) - 1] != ' '`. Read 2026-12-31.
   *
   * The first two cases are copied from that project's own test suite
   * (`tests/test_name_is_valid.py`), where they are asserted as the expected
   * results — so these two are not our reading of the rule, they are the
   * rule's own fixtures.
   */
  it("accepts an interior space, as the middleware does", () => {
    expect(validateDatasetName("pool/dataset with spaces")).toBe(
      "pool/dataset with spaces",
    );
    expect(validateDatasetName("tank/My Media")).toBe("tank/My Media");
  });

  it("rejects a TRAILING space, as the middleware does", () => {
    expect(() => validateDatasetName("pool/dataset ")).toThrow("space");
    expect(() => validateDatasetName("tank ")).toThrow("space");
  });

  it("accepts a leading space, because nothing in the middleware checks one", () => {
    // Stated rather than assumed: the extra condition reads the LAST
    // character only. Pinned so that narrowing it later is a deliberate act.
    expect(validateDatasetName(" pool/dataset")).toBe(" pool/dataset");
  });

  it("rejects '..' only as a whole component, not as two characters", () => {
    // ZFS refuses a component that IS "..", not a name that contains it.
    // entity_namecheck compares the component's length and contents; it does
    // not search the string. So a dataset legitimately called
    // "tank/backup..2026" was refused here, and could not be read at all.
    expect(validateDatasetName("tank/backup..2026")).toBe("tank/backup..2026");
    expect(() => validateDatasetName("tank/../etc")).toThrow("component");
    expect(() => validateDatasetName("tank/..")).toThrow("component");
  });

  it("rejects '.' as a whole component", () => {
    expect(() => validateDatasetName("tank/.")).toThrow("component");
    expect(() => validateDatasetName("./tank")).toThrow("component");
    // But a leading dot in a longer component is ordinary — the pool's own
    // internal datasets are named this way.
    expect(validateDatasetName("data-pool/.ix-virt/images")).toBe(
      "data-pool/.ix-virt/images",
    );
  });

  it("rejects the delimiters and the reserved character", () => {
    expect(() => validateDatasetName("pool/ds@snap")).toThrow("snapshot");
    expect(() => validateDatasetName("pool/ds#mark")).toThrow("bookmark");
    expect(() => validateDatasetName("pool/ds%clone")).toThrow("reserved");
  });

  it("rejects a slash-shaped name that is not a dataset name", () => {
    expect(() => validateDatasetName("/tank/ds")).toThrow("not a path");
    expect(() => validateDatasetName("tank/ds/")).toThrow("end with '/'");
    expect(() => validateDatasetName("tank//ds")).toThrow("empty component");
  });

  it("rejects non-ASCII, as the middleware does", () => {
    // Also from their suite, both cases.
    expect(() => validateDatasetName("pool/donn\u00e9es")).toThrow("alphanumerics");
    expect(() => validateDatasetName("pool/\u6570\u636e\u96c6")).toThrow("alphanumerics");
  });
});
