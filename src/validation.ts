/**
 * Path / dataset-name validation for TrueNAS operations.
 * Prevents path traversal and access outside /mnt/.
 */

/**
 * Whether a path contains a `..` path COMPONENT, which is the only form that
 * traverses.
 *
 * `..` between other characters is an ordinary filename: `backup..2026` is a
 * directory called "backup..2026", and every consumer of these paths resolves
 * them on the TrueNAS host, where that is all it can mean. Refusing the
 * substring rejected such names outright, and they are names a pool accepts.
 *
 * The split is on `\\` as well as `/`, which KEEPS a refusal rather than
 * adding one. A backslash is a legal character in a Linux filename, so it is
 * not a separator to the middleware — but an SMB share path is read by
 * software whose client protocol does treat it as one. Matching components on
 * `/` alone would start accepting `/mnt/tank/..\\etc`, which the substring rule
 * refused; splitting on `\\` holds that line. Everything this function refuses,
 * the substring rule refused too: the new rule is a strict subset, so no path
 * that worked before stops working.
 *
 * Encoded forms (`%2e%2e`) are deliberately NOT decoded: nothing downstream
 * decodes them either. Paths reach the middleware inside a JSON-RPC parameter
 * list, and the two file-transfer actions send them in a multipart body
 * rather than in a URL, so `%2e%2e` arrives as those six literal characters
 * and is an ordinary, if odd, filename component.
 */
function hasTraversalComponent(path: string): boolean {
  return path.split(/[\\/]/).includes("..");
}

/**
 * Validate and normalize a TrueNAS filesystem path.
 * Must start with /mnt/, no `..` path component, no null bytes.
 * Returns the normalized path or throws an error.
 */
export function validateTrueNASPath(path: string): string {
  if (!path || typeof path !== "string") {
    throw new Error("Path is required and must be a string");
  }

  // Reject null bytes
  if (path.includes("\0")) {
    throw new Error("Path must not contain null bytes");
  }

  // Normalize: collapse multiple slashes, resolve . but NOT ..
  const normalized = path.replace(/\/+/g, "/").replace(/\/\.$/, "").replace(/\/\.\//g, "/");

  // Reject path traversal: a `..` COMPONENT, not the substring.
  if (hasTraversalComponent(normalized)) {
    throw new Error("Path must not contain a '..' path component (path traversal)");
  }

  // Must start with /mnt/
  if (!normalized.startsWith("/mnt/")) {
    throw new Error("Path must start with /mnt/ — TrueNAS filesystem operations are restricted to mounted pools");
  }

  return normalized;
}

const DATASET_COMPONENT = /^[A-Za-z0-9_\-.: ]+$/;

const DELIMITER_REASON = {
  "@": "the snapshot delimiter",
  "#": "the bookmark delimiter",
  "%": "reserved by ZFS",
} as const;

/**
 * Validate a TrueNAS dataset name, e.g. "tank/data".
 *
 * A dataset name is not a filesystem path: it has no `/mnt/` prefix, and it is
 * passed to ZFS-side methods where a `..` component would address another
 * dataset rather than the host filesystem. Use `validateTrueNASPath` for a
 * path.
 *
 * The rule is TrueNAS's, not this server's. TrueNAS validates a dataset name
 * with `truenas_pylibzfs.name_is_valid(type=ZFS_TYPE_FILESYSTEM)`
 * (`plugins/zfs_/validation_utils.py`), which is libzfs's `zfs_name_valid()`
 * and one further condition, from `src/truenas_pylibzfs.c`:
 *
 *     valid = zfs_name_valid(name, (zfs_type_t)ztype);
 *     if (valid && (name[strlen(name) - 1] != ' ')) {
 *
 * Together with `entity_namecheck()` and `valid_char()` in OpenZFS
 * `module/zcommon/zfs_namecheck.c`, that gives:
 *
 *   - at most 255 characters (`ZFS_MAX_DATASET_NAME_LEN` is 256 and the
 *     check refuses a length of that or more);
 *   - each component drawn from letters, digits, `_`, `-`, `.`, `:` and
 *     SPACE, so "tank/My Media" is a valid name;
 *   - no component that is exactly "." or "..", which is a different rule
 *     from refusing those two characters anywhere: "tank/backup..2026" is
 *     valid;
 *   - no empty component, and no leading or trailing "/";
 *   - no trailing space. An interior space is accepted and nothing in the
 *     middleware examines a leading one, so " tank/ds" is accepted too.
 *
 * `@` and `#` are refused because they delimit a snapshot and a bookmark:
 * `zfs_validate_name()` refuses each for a filesystem. `%` is refused because
 * the same function refuses it whenever `modifying` is set; ZFS reserves it
 * for internal clones.
 *
 * Matching the middleware matters in both directions. A name this server
 * refuses cannot be reached at all, however valid it is on the pool; a name it
 * accepts and ZFS rejects merely fails one call, with a clear error. So the
 * rule is taken from the source above rather than from the names a given
 * system happens to hold, which can only ever show that something is valid.
 *
 * Returns the name unchanged, or throws.
 */
export function validateDatasetName(name: string): string {
  if (!name || typeof name !== "string") {
    throw new Error("Dataset name is required and must be a string");
  }
  if (name.includes("\0")) {
    throw new Error("Dataset name must not contain null bytes");
  }
  // ZFS_MAX_DATASET_NAME_LEN is 256 and entity_namecheck refuses a name whose
  // strlen is >= that, so 255 is the longest accepted.
  if (name.length > 255) {
    throw new Error("Dataset name must not exceed 255 characters");
  }
  for (const delimiter of ["@", "#", "%"] as const) {
    if (name.includes(delimiter)) {
      throw new Error(
        `Dataset name must not contain '${delimiter}' (${DELIMITER_REASON[delimiter]})`,
      );
    }
  }
  if (name.startsWith("/")) {
    throw new Error("Dataset name must not start with '/' — it is not a path");
  }
  if (name.endsWith("/")) {
    throw new Error("Dataset name must not end with '/'");
  }
  // Checked LAST character only, which is what the middleware checks. An
  // interior space is valid and a leading one is accepted; see the note above.
  if (name.endsWith(" ")) {
    throw new Error("Dataset name must not end with a space");
  }
  for (const component of name.split("/")) {
    if (component === "") {
      throw new Error("Dataset name must not contain an empty component");
    }
    if (component === "." || component === "..") {
      throw new Error(
        component === ".."
          ? "Dataset name must not contain '..' as a component (path traversal)"
          : "Dataset name must not contain '.' as a component",
      );
    }
    if (!DATASET_COMPONENT.test(component)) {
      throw new Error(
        "Dataset name may only contain alphanumerics, spaces and the " +
          "characters _, -, :, ., /",
      );
    }
  }
  return name;
}

/**
 * The home directory TrueNAS itself assigns when `home` is omitted. Service
 * accounts and SMB-only accounts keep this value — it is an empty, immutable
 * directory that deliberately lives outside `/mnt/`.
 *
 * Mirrors `DEFAULT_HOME_PATH` in the middleware
 * (`plugins/account_/constants.py`).
 */
export const DEFAULT_HOME_PATH = "/var/empty";

/**
 * Validate a user account's `home` directory.
 *
 * This is deliberately NOT `validateTrueNASPath`. That validator is correct for
 * dataset and share paths, which must live under a mounted pool — but applying
 * it to `home` rejected `/var/empty`, i.e. the value TrueNAS itself stores when
 * the caller omits `home` entirely. Creating a service account therefore
 * succeeded only by *not* naming the home directory the product was about to
 * use anyway.
 *
 * The rule enforced here is the middleware's own
 * (`account.validate_homedir_path`): the path must be `/var/empty`, or an
 * absolute path under `/mnt/` that is not the root of `/mnt` itself. Colons are
 * rejected upstream too. Traversal and NUL checks are kept from
 * `validateTrueNASPath`.
 *
 * Returns the (normalized) home path or throws.
 */
export function validateHomeDirectory(home: string): string {
  if (!home || typeof home !== "string") {
    throw new Error("Home directory is required and must be a string");
  }
  if (home.includes("\0")) {
    throw new Error("Home directory must not contain null bytes");
  }
  if (home === DEFAULT_HOME_PATH) return home;
  if (home.includes(":")) {
    throw new Error('Home directory must not contain colons (":")');
  }

  const normalized = home.replace(/\/+/g, "/").replace(/\/\.$/, "").replace(/\/\.\//g, "/");

  if (hasTraversalComponent(normalized)) {
    throw new Error("Home directory must not contain a '..' path component (path traversal)");
  }
  if (normalized === "/mnt" || normalized === "/mnt/") {
    throw new Error('Home directory cannot be the root of "/mnt"');
  }
  if (!normalized.startsWith("/mnt/")) {
    throw new Error(
      `Home directory must start with /mnt/ or be "${DEFAULT_HOME_PATH}" (the TrueNAS default for accounts without a home directory)`,
    );
  }
  return normalized;
}

/**
 * A UNIX permission mode as an octal string.
 *
 * ⚠ `parseInt(mode, 8)` STOPS AT THE FIRST INVALID DIGIT AND RETURNS WHAT IT HAS,
 * so it accepts a wrong answer rather than reporting one. Measured:
 *
 *   parseInt("649", 8)     -> 0o64   — the 9 is dropped, and 064 is not 0649
 *   parseInt("0755xyz", 8) -> 0o755  — the trailing text is ignored
 *
 * The first is the dangerous one: the caller asked for something invalid and the
 * file was created with a DIFFERENT, narrower permission, with nothing reported.
 * A range check cannot catch it, because the truncated value is in range.
 *
 * So the string is matched whole before it is parsed. Three or four octal
 * digits, nothing else — which also bounds the value to 0o7777 by construction.
 */
export function parseFileMode(mode: string): number {
  if (!/^[0-7]{3,4}$/.test(mode)) {
    throw new Error(
      `Invalid mode ${JSON.stringify(mode)} — expected three or four octal digits, such as '644' or '0644'. ` +
        `Each digit must be 0-7, and nothing else may appear in the string.`,
    );
  }
  return parseInt(mode, 8);
}
