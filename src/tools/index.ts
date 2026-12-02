import { TrueNASClient } from "../client.js";
import { ToolRegistry, type ToolRegistryOptions } from "../registry.js";
import { makeStateBinder } from "../fingerprints.js";

import { register as registerSystem } from "./system.js";
import { register as registerStorage } from "./storage.js";
import { register as registerSharing } from "./sharing.js";
import { register as registerNetwork } from "./network.js";
import { register as registerVm } from "./vm.js";
import { register as registerAlert } from "./alert.js";
import { register as registerReplication } from "./replication.js";
import { register as registerFilesystem } from "./filesystem.js";
import { register as registerJobs } from "./jobs.js";

export function buildRegistry(
  client: TrueNASClient,
  options: ToolRegistryOptions = {},
): ToolRegistry {
  // The fingerprinter is built here because this is where the client lives.
  // `options.fingerprint` still wins, so a test can supply its own (or none).
  const registry = new ToolRegistry({
    stateBinder: makeStateBinder(client),
    ...options,
  });

  // All register() functions call registry.tool() which captures definitions
  registerSystem(registry as any, client);
  registerStorage(registry as any, client);
  registerSharing(registry as any, client);
  registerNetwork(registry as any, client);
  registerVm(registry as any, client);
  registerAlert(registry as any, client);
  registerReplication(registry as any, client);
  registerFilesystem(registry as any, client);
  registerJobs(registry as any, client);

  return registry;
}
