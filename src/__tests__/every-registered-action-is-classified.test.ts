/**
 * The gate that catches an action nobody classified.
 *
 * `src/__tests__/safety.test.ts` compares the tier map against the registered
 * set and asserts they match. That is the right check for drift between two
 * records, and it is structurally blind to the defect it looks like it would
 * catch: registration is where an unclassified action is dropped, so such an
 * action is in neither population, and comparing the two populations to each
 * other returns equal. Measured before this file existed — a handler added to
 * a tool module with no entry in the tier map left all 1045 tests green.
 *
 * What is missing is the third population: the actions the modules ATTEMPT to
 * register. The modules reach the registry through a single method, so
 * capturing the attempts needs nothing more than a stand-in that records the
 * names and does nothing else. The registry is not involved, so this cannot
 * be fooled by a change in how the registry drops things.
 *
 * Deliberately not a change to production code. A recorder that lived in the
 * registry would be a second thing to keep in step with the first, and the
 * defect is precisely a name that one population has and another does not.
 */

import { describe, it, expect } from "vitest";
import { readdirSync } from "node:fs";
import { ACTION_TIERS } from "../safety.js";
import { ACTION_ACCESS } from "../access.js";

import { register as registerSystem } from "../tools/system.js";
import { register as registerStorage } from "../tools/storage.js";
import { register as registerSharing } from "../tools/sharing.js";
import { register as registerNetwork } from "../tools/network.js";
import { register as registerVm } from "../tools/vm.js";
import { register as registerAlert } from "../tools/alert.js";
import { register as registerReplication } from "../tools/replication.js";
import { register as registerFilesystem } from "../tools/filesystem.js";
import { register as registerJobs } from "../tools/jobs.js";

/**
 * Every module that registers actions. A name missing from here is a whole
 * module's worth of actions going unchecked, so it is asserted against the
 * directory rather than kept by hand: see "covers every tool module" below.
 */

const MODULES = {
  system: registerSystem,
  storage: registerStorage,
  sharing: registerSharing,
  network: registerNetwork,
  vm: registerVm,
  alert: registerAlert,
  replication: registerReplication,
  filesystem: registerFilesystem,
  jobs: registerJobs,
};

/**
 * Every name the modules hand to the registry, with the module that handed it
 * over. Nothing is filtered: a blocked action and an unclassified one both
 * appear here, which is the whole point — the registry is what distinguishes
 * them, and the registry is what this file declines to ask.
 */
function recordAttemptedRegistrations(): Map<string, string> {
  const attempted = new Map<string, string>();
  const client = { call: async () => ({}) } as never;

  for (const [moduleName, register] of Object.entries(MODULES)) {
    const recorder = {
      tool(name: string) {
        attempted.set(name, moduleName);
      },
    };
    register(recorder as never, client);
  }

  return attempted;
}

/**
 * Memoised, and called from inside each test rather than in the describe body.
 * Work in a describe body runs at collection, so anything it throws takes the
 * whole file down as a collection error: the run does fail, loudly and with a
 * non-zero exit, but it fails as a bare TypeError with `Tests  no tests` and
 * none of the named assertions below ever run. Reading that line as "this file
 * has nothing in it" is a mistake somebody will make, and a file that can
 * report having no tests is a file that can stop checking without saying so.
 */
let memo: Map<string, string> | undefined;
function attemptedRegistrations(): Map<string, string> {
  memo ??= recordAttemptedRegistrations();
  return memo;
}

describe("Every action a tool module registers is classified", () => {

  it("covers every tool module", () => {
    // `index.ts` wires the registry; every other module in the directory
    // registers actions, so each must appear above. Derived from the
    // directory, because a hand-kept list does not fail when a module is
    // added — it just stops covering it.
    const onDisk = readdirSync(new URL("../tools/", import.meta.url))
      .filter((f) => f.endsWith(".ts") && f !== "index.ts")
      .map((f) => f.replace(/\.ts$/, ""))
      .sort();
    expect(onDisk.length).toBeGreaterThan(5);
    expect(Object.keys(MODULES).sort()).toEqual(onDisk);
  });

  /**
   * The population check, and it is not a formality. A negative assertion over
   * an empty set passes, so a recorder that silently captured nothing — a
   * renamed method, a module that stopped calling it, a signature change —
   * would report this suite green forever while checking no action at all.
   * The floor is well below the real count (the tier map holds 287) so
   * that ordinary growth does not touch it, and far enough above zero that a
   * broken recorder cannot clear it.
   */
  it("captured the registration attempts at all", () => {
    const attempted = attemptedRegistrations();
    expect(
      attempted.size,
      "the recorder captured no registration attempts; it is no longer seeing what the modules do, and every assertion below passes vacuously",
    ).toBeGreaterThan(250);

    for (const moduleName of Object.keys(MODULES)) {
      expect(
        [...attempted.values()].filter((m) => m === moduleName).length,
        `no action was captured from the ${moduleName} module`,
      ).toBeGreaterThan(0);
    }
  });

  it("gives every attempted action a tier", () => {
    const attempted = attemptedRegistrations();
    const unclassified = [...attempted.entries()]
      .filter(([name]) => !Object.hasOwn(ACTION_TIERS, name))
      .map(([name, moduleName]) => `${name} (src/tools/${moduleName}.ts)`);

    expect(
      unclassified,
      "these actions are registered by a tool module and carry no entry in ACTION_TIERS. Each one is silently dropped at registration, so it is absent from the registry too, and the suite that compares the tier map against the registry cannot see it. Classify each in src/safety.ts",
    ).toEqual([]);
  });

  /**
   * The same hole one table over. Read-only mode reads effect from the access
   * table, and an action absent from it counts as a write, so the failure mode
   * there is a silent withholding rather than a silent exposure — safe, but
   * still wrong, and nothing else reports it.
   */
  it("gives every attempted action an effect classification", () => {
    const attempted = attemptedRegistrations();
    const unclassified = [...attempted.entries()]
      .filter(([name]) => !Object.hasOwn(ACTION_ACCESS, name))
      .map(([name, moduleName]) => `${name} (src/tools/${moduleName}.ts)`);

    expect(
      unclassified,
      "these actions are registered by a tool module and carry no entry in ACTION_ACCESS. Each counts as a write, so read-only mode withholds it whatever it does. Classify each in src/access.ts",
    ).toEqual([]);
  });
});
