import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { TrueNASClient } from "../client.js";
import { ASYNC_JOB_HINT, awaitJobResult, describeAsyncJob } from "../job-utils.js";

/**
 * Normalize a VM `cpu_mode` to the hyphenated form the TrueNAS middleware
 * enum expects (`CUSTOM` / `HOST-MODEL` / `HOST-PASSTHROUGH`). Callers
 * routinely copy the underscore spelling (`HOST_MODEL`) from older docs and
 * get `[EINVAL] cpu_mode: Input should be 'CUSTOM','HOST-MODEL',
 * 'HOST-PASSTHROUGH'`. Upper-casing and mapping `_`→`-` cannot corrupt a valid
 * value — no real cpu_mode contains an underscore.
 */
function normalizeCpuMode(mode: unknown): unknown {
  return typeof mode === "string" ? mode.toUpperCase().replace(/_/g, "-") : mode;
}

export function register(server: McpServer, client: TrueNASClient): void {
  // ---------------------------------------------------------------------------
  // Virtual Machines
  // ---------------------------------------------------------------------------

  server.tool(
    "vm_list",
    "List all virtual machines on the TrueNAS system, including their configuration and status.",
    {},
    async () => {
      const result = await client.call("vm.query");
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "vm_get",
    "Get detailed information about a specific VM by its numeric ID.",
    {
      id: z.number().describe("Numeric ID of the VM"),
    },
    async ({ id }) => {
      const result = await client.call("vm.get_instance", [id]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "vm_create",
    "Create a new virtual machine. At minimum provide a name and memory (in MiB). Other fields have sensible defaults.",
    {
      name: z
        .string()
        .min(1)
        .max(255)
        .regex(
          /^[A-Za-z0-9_]+$/,
          "VM name must contain only letters, digits, and underscores — no hyphens, spaces, or punctuation",
        )
        .describe("Name of the VM (letters, digits, and underscores only — no hyphens or spaces)"),
      description: z.string().optional().describe("Description of the VM"),
      vcpus: z.number().int().min(1).max(64).optional().describe("Number of virtual CPUs (1-64)"),
      cores: z.number().int().min(1).optional().describe("Number of cores per virtual CPU"),
      threads: z.number().int().min(1).optional().describe("Number of threads per core"),
      memory: z.number().int().min(256).describe("Memory in MiB (minimum 256)"),
      bootloader: z.enum(["UEFI", "UEFI_CSM"]).optional().describe("Bootloader type"),
      autostart: z.boolean().optional().describe("Whether to start the VM automatically on boot"),
      time: z.enum(["LOCAL", "UTC"]).optional().describe("System time setting for the VM"),
      shutdown_timeout: z.number().optional().describe("Timeout in seconds for graceful shutdown"),
      cpu_mode: z
        .string()
        .optional()
        .describe("CPU mode: CUSTOM, HOST-MODEL, or HOST-PASSTHROUGH (hyphens, not underscores)"),
      cpu_model: z.string().optional().describe("CPU model when cpu_mode is CUSTOM"),
      machine_type: z.string().optional().describe("Machine type (e.g. q35, i440fx)"),
      hide_from_msr: z.boolean().optional().describe("Hide the hypervisor from MSR (useful for GPU passthrough)"),
      ensure_display_device: z.boolean().optional().describe("Ensure a display device is added"),
      arch_type: z.string().optional().describe("Architecture type (e.g. x86_64, aarch64)"),
      hyperv_enlightenments: z.boolean().optional().describe("Enable Hyper-V enlightenments for Windows guests"),
    },
    async (params) => {
      const body: Record<string, unknown> = { name: params.name, memory: params.memory };
      if (params.description !== undefined) body.description = params.description;
      if (params.vcpus !== undefined) body.vcpus = params.vcpus;
      if (params.cores !== undefined) body.cores = params.cores;
      if (params.threads !== undefined) body.threads = params.threads;
      if (params.bootloader !== undefined) body.bootloader = params.bootloader;
      if (params.autostart !== undefined) body.autostart = params.autostart;
      if (params.time !== undefined) body.time = params.time;
      if (params.shutdown_timeout !== undefined) body.shutdown_timeout = params.shutdown_timeout;
      if (params.cpu_mode !== undefined) body.cpu_mode = normalizeCpuMode(params.cpu_mode);
      if (params.cpu_model !== undefined) body.cpu_model = params.cpu_model;
      if (params.machine_type !== undefined) body.machine_type = params.machine_type;
      if (params.hide_from_msr !== undefined) body.hide_from_msr = params.hide_from_msr;
      if (params.ensure_display_device !== undefined) body.ensure_display_device = params.ensure_display_device;
      if (params.arch_type !== undefined) body.arch_type = params.arch_type;
      if (params.hyperv_enlightenments !== undefined) body.hyperv_enlightenments = params.hyperv_enlightenments;
      const result = await client.call("vm.create", [body]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "vm_update",
    "Update an existing VM's configuration. Provide the VM ID and any fields to change. Only provided fields are updated.",
    {
      id: z.number().describe("Numeric ID of the VM to update"),
      name: z
        .string()
        .regex(
          /^[A-Za-z0-9_]+$/,
          "VM name must contain only letters, digits, and underscores — no hyphens, spaces, or punctuation",
        )
        .optional()
        .describe("New name for the VM (letters, digits, and underscores only — no hyphens or spaces)"),
      description: z.string().optional().describe("New description"),
      vcpus: z.number().int().min(1).max(64).optional().describe("Number of virtual CPUs (1-64)"),
      cores: z.number().int().min(1).optional().describe("Number of cores per virtual CPU"),
      threads: z.number().int().min(1).optional().describe("Number of threads per core"),
      memory: z.number().int().min(256).optional().describe("Memory in MiB (minimum 256)"),
      bootloader: z.enum(["UEFI", "UEFI_CSM"]).optional().describe("Bootloader type"),
      autostart: z.boolean().optional().describe("Whether to start the VM automatically on boot"),
      time: z.enum(["LOCAL", "UTC"]).optional().describe("System time setting for the VM"),
      shutdown_timeout: z.number().optional().describe("Timeout in seconds for graceful shutdown"),
      cpu_mode: z
        .string()
        .optional()
        .describe("CPU mode: CUSTOM, HOST-MODEL, or HOST-PASSTHROUGH (hyphens, not underscores)"),
      cpu_model: z.string().optional().describe("CPU model when cpu_mode is CUSTOM"),
      machine_type: z.string().optional().describe("Machine type"),
      hide_from_msr: z.boolean().optional().describe("Hide the hypervisor from MSR"),
      ensure_display_device: z.boolean().optional().describe("Ensure a display device is added"),
      arch_type: z.string().optional().describe("Architecture type"),
      hyperv_enlightenments: z.boolean().optional().describe("Enable Hyper-V enlightenments"),
    },
    async ({ id, ...params }) => {
      const body: Record<string, unknown> = {};
      if (params.name !== undefined) body.name = params.name;
      if (params.description !== undefined) body.description = params.description;
      if (params.vcpus !== undefined) body.vcpus = params.vcpus;
      if (params.cores !== undefined) body.cores = params.cores;
      if (params.threads !== undefined) body.threads = params.threads;
      if (params.memory !== undefined) body.memory = params.memory;
      if (params.bootloader !== undefined) body.bootloader = params.bootloader;
      if (params.autostart !== undefined) body.autostart = params.autostart;
      if (params.time !== undefined) body.time = params.time;
      if (params.shutdown_timeout !== undefined) body.shutdown_timeout = params.shutdown_timeout;
      if (params.cpu_mode !== undefined) body.cpu_mode = normalizeCpuMode(params.cpu_mode);
      if (params.cpu_model !== undefined) body.cpu_model = params.cpu_model;
      if (params.machine_type !== undefined) body.machine_type = params.machine_type;
      if (params.hide_from_msr !== undefined) body.hide_from_msr = params.hide_from_msr;
      if (params.ensure_display_device !== undefined) body.ensure_display_device = params.ensure_display_device;
      if (params.arch_type !== undefined) body.arch_type = params.arch_type;
      if (params.hyperv_enlightenments !== undefined) body.hyperv_enlightenments = params.hyperv_enlightenments;
      const result = await client.call("vm.update", [id, body]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "vm_delete",
    "Delete a virtual machine. This is a DESTRUCTIVE operation. The 'confirm' parameter must be true to proceed. Optionally delete associated zvols and force deletion.",
    {
      id: z.number().describe("Numeric ID of the VM to delete"),
      confirm: z.boolean().describe("Must be true to confirm deletion"),
      zvols: z.boolean().optional().default(false).describe("Also delete associated zvols"),
      force: z.boolean().optional().default(false).describe("Force deletion even if the VM is running"),
    },
    async ({ id, confirm, zvols, force }) => {
      if (!confirm) {
        return {
          content: [{ type: "text", text: "VM deletion aborted: 'confirm' must be set to true." }],
        };
      }
      const result = await client.call("vm.delete", [id, { zvols, force }]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "vm_start",
    "Start a virtual machine by its ID. Optionally allow memory overcommit.",
    {
      id: z.number().describe("Numeric ID of the VM to start"),
      overcommit: z.boolean().optional().default(false).describe("Allow memory overcommit"),
    },
    async ({ id, overcommit }) => {
      const result = await client.call("vm.start", [id, { overcommit }]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "vm_stop",
    "Stop a running virtual machine by its ID. Optionally force-stop (power off) instead of graceful shutdown. " + ASYNC_JOB_HINT,
    {
      id: z.number().describe("Numeric ID of the VM to stop"),
      force: z.boolean().optional().default(false).describe("Force stop (power off) instead of graceful shutdown"),
    },
    async ({ id, force }) => {
      const result = describeAsyncJob(await client.call("vm.stop", [id, { force }]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "vm_restart",
    "Restart a running virtual machine by its ID.",
    {
      id: z.number().describe("Numeric ID of the VM to restart"),
    },
    async ({ id }) => {
      const result = await awaitJobResult(client, await client.call("vm.restart", [id]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "vm_status",
    "Get the current status of a virtual machine (running, stopped, etc.).",
    {
      id: z.number().describe("Numeric ID of the VM"),
    },
    async ({ id }) => {
      const result = await client.call("vm.status", [id]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "vm_clone",
    "Clone an existing VM, creating a copy with a new name.",
    {
      id: z.number().describe("Numeric ID of the VM to clone"),
      name: z.string().optional().describe("Name for the cloned VM"),
    },
    async ({ id, name }) => {
      const result = await client.call("vm.clone", name !== undefined ? [id, name] : [id]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  // ---------------------------------------------------------------------------
  // VM Devices
  // ---------------------------------------------------------------------------

  server.tool(
    "vm_device_list",
    "List VM devices. Optionally filter by VM ID to see devices attached to a specific VM.",
    {
      vm_id: z.number().optional().describe("Optional VM ID to filter devices for a specific VM"),
    },
    async ({ vm_id }) => {
      const result = await client.call("vm.device.query");
      if (vm_id !== undefined) {
        const devices = Array.isArray(result) ? result.filter((d: any) => d.vm === vm_id) : result;
        return { content: [{ type: "text", text: JSON.stringify(devices, null, 2) }] };
      }
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "vm_device_create",
    "Create a device and attach it to a VM. Pass the device type as the top-level 'dtype'; the server folds it into the upstream 'attributes' object — do NOT also put dtype inside 'attributes'. The 'attributes' fields vary by dtype:\n" +
      "  DISK (attach an existing zvol): { path: '/dev/zvol/<pool>/<zvol>', type: 'VIRTIO'|'AHCI', logical_sectorsize?, physical_sectorsize?, iotype? }\n" +
      "  DISK (create a new zvol): { create_zvol: true, zvol_name: '<pool>/<name>', zvol_volsize: <bytes>, type: 'VIRTIO'|'AHCI' }\n" +
      "  NIC: { type: 'VIRTIO'|'E1000', nic_attach, mac? }\n" +
      "  CDROM: { path }\n" +
      "  DISPLAY: { resolution, port, bind, type: 'VNC'|'SPICE', password?, web? }\n" +
      "  PCI: { pptdev }   RAW: { path, type, ... }   USB: { device, controller_type? }",
    {
      vm: z.number().describe("VM ID to attach the device to"),
      dtype: z
        .enum(["NIC", "DISK", "CDROM", "PCI", "DISPLAY", "RAW", "USB"])
        .describe("Device type — folded into attributes.dtype by the server"),
      attributes: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Device-specific attributes (see the action description). Do NOT include dtype here — it is added from the top-level field."),
      order: z.number().optional().describe("Boot order for the device"),
    },
    async (params) => {
      // Current TrueNAS middleware nests dtype inside `attributes` and rejects
      // a top-level `dtype` ("Extra inputs are not permitted"). Fold the
      // validated top-level dtype into attributes (it wins over any stray
      // nested copy) and send no top-level dtype.
      const attributes: Record<string, unknown> = {
        ...(params.attributes as Record<string, unknown> | undefined),
        dtype: params.dtype,
      };
      const body: Record<string, unknown> = { vm: params.vm, attributes };
      if (params.order !== undefined) body.order = params.order;
      const result = await client.call("vm.device.create", [body]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "vm_device_update",
    "Update an existing VM device by its ID. Provide any fields to change. As with vm_device_create, pass the device type as top-level 'dtype' — the server folds it into attributes.dtype; do not put dtype inside 'attributes'.",
    {
      id: z.number().describe("Numeric ID of the VM device to update"),
      dtype: z
        .enum(["NIC", "DISK", "CDROM", "PCI", "DISPLAY", "RAW", "USB"])
        .optional()
        .describe("Device type — folded into attributes.dtype by the server"),
      attributes: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Device-specific attributes (see vm_device_create). Do NOT include dtype here."),
      order: z.number().optional().describe("Boot order for the device"),
      vm: z.number().optional().describe("VM ID to attach the device to"),
    },
    async ({ id, ...params }) => {
      const body: Record<string, unknown> = {};
      // Mirror vm_device_create: dtype lives inside attributes on current
      // middleware. Fold a provided dtype in and never send a top-level copy.
      if (params.attributes !== undefined || params.dtype !== undefined) {
        const attributes: Record<string, unknown> = {
          ...(params.attributes as Record<string, unknown> | undefined),
        };
        if (params.dtype !== undefined) attributes.dtype = params.dtype;
        body.attributes = attributes;
      }
      if (params.order !== undefined) body.order = params.order;
      if (params.vm !== undefined) body.vm = params.vm;
      const result = await client.call("vm.device.update", [id, body]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "vm_device_delete",
    "Delete a VM device by its ID. Optionally delete the associated zvol or raw file.",
    {
      id: z.number().describe("Numeric ID of the VM device to delete"),
      zvol: z.boolean().optional().default(false).describe("Also delete the associated zvol"),
      raw_file: z.boolean().optional().default(false).describe("Also delete the associated raw file"),
      force: z.boolean().optional().default(false).describe("Force deletion"),
    },
    async ({ id, zvol, raw_file, force }) => {
      const result = await client.call("vm.device.delete", [id, { zvol, raw_file, force }]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "vm_available_memory",
    "Get the amount of memory available for allocating to VMs, in bytes.",
    {},
    async () => {
      const result = await client.call("vm.get_available_memory");
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "vm_display_uri",
    "Get the web display URI (VNC/SPICE) for a running VM. Useful for connecting to the VM console.",
    {
      id: z.number().describe("Numeric ID of the VM"),
      host: z.string().optional().describe("Host to use in the URI (defaults to system hostname)"),
      protocol: z.string().optional().describe("Protocol to use (http or https)"),
    },
    async ({ id, host, protocol }) => {
      // vm.get_display_web_uri(id, host, options) — empty host means "use the
      // request host". Only include protocol when provided so we don't send
      // { protocol: undefined }.
      const options: Record<string, unknown> = {};
      if (protocol !== undefined) options.protocol = protocol;
      const result = await client.call("vm.get_display_web_uri", [id, host ?? "", options]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  // ---------------------------------------------------------------------------
  // Apps / Docker
  // ---------------------------------------------------------------------------

  server.tool(
    "app_list",
    "List all installed apps (Docker containers) on the TrueNAS system.",
    {},
    async () => {
      const result = await client.call("app.query");
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "app_get",
    "Get detailed information about a specific installed app by its ID (app name).",
    {
      id: z.string().describe("App ID (name) of the installed app"),
    },
    async ({ id }) => {
      const result = await client.call("app.get_instance", [id]);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "app_create",
    "Install a new app from the catalog. Provide the app_name (desired installation name), catalog_app (app from catalog), and optionally train, version, and configuration values. " + ASYNC_JOB_HINT,
    {
      app_name: z.string().describe("Name for the installed app instance"),
      catalog_app: z.string().describe("Name of the app in the catalog"),
      train: z.string().optional().describe("Catalog train (e.g. 'stable', 'community')"),
      version: z.string().optional().describe("Specific version to install"),
      values: z.record(z.string(), z.unknown()).optional().describe("App-specific configuration values"),
    },
    async (params) => {
      const body: Record<string, unknown> = {
        app_name: params.app_name,
        catalog_app: params.catalog_app,
      };
      if (params.train !== undefined) body.train = params.train;
      if (params.version !== undefined) body.version = params.version;
      if (params.values !== undefined) body.values = params.values;
      const result = describeAsyncJob(await client.call("app.create", [body]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "app_update",
    "Update an installed app's configuration values. " + ASYNC_JOB_HINT,
    {
      id: z.string().describe("App ID (name) of the installed app"),
      values: z.record(z.string(), z.unknown()).describe("Updated configuration values"),
    },
    async ({ id, values }) => {
      const result = describeAsyncJob(await client.call("app.update", [id, { values }]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "app_delete",
    "Delete/uninstall an app. This is a DESTRUCTIVE operation. The 'confirm' parameter must be true to proceed.",
    {
      id: z.string().describe("App ID (name) of the app to delete"),
      confirm: z.boolean().describe("Must be true to confirm deletion"),
    },
    async ({ id, confirm }) => {
      if (!confirm) {
        return {
          content: [{ type: "text", text: "App deletion aborted: 'confirm' must be set to true." }],
        };
      }
      const result = await awaitJobResult(client, await client.call("app.delete", [id]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "app_start",
    "Start an installed app by its ID.",
    {
      id: z.string().describe("App ID (name) of the app to start"),
    },
    async ({ id }) => {
      const result = await awaitJobResult(client, await client.call("app.start", [id]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "app_stop",
    "Stop a running app by its ID.",
    {
      id: z.string().describe("App ID (name) of the app to stop"),
    },
    async ({ id }) => {
      const result = await awaitJobResult(client, await client.call("app.stop", [id]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "app_redeploy",
    "Redeploy an app, recreating its containers with the current configuration. " + ASYNC_JOB_HINT,
    {
      id: z.string().describe("App ID (name) of the app to redeploy"),
    },
    async ({ id }) => {
      const result = describeAsyncJob(await client.call("app.redeploy", [id]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "app_upgrade",
    "Upgrade an app to a newer version. " + ASYNC_JOB_HINT,
    {
      id: z.string().describe("App ID (name) of the app to upgrade"),
      app_version: z.string().optional().describe("Target version to upgrade to (latest if omitted)"),
    },
    async ({ id, app_version }) => {
      const body: Record<string, unknown> = {};
      if (app_version !== undefined) body.app_version = app_version;
      const result = describeAsyncJob(await client.call("app.upgrade", [id, body]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "app_rollback",
    "Rollback an app to a previous version. This is a DESTRUCTIVE operation. The 'confirm' parameter must be true to proceed. " + ASYNC_JOB_HINT,
    {
      id: z.string().describe("App ID (name) of the app to rollback"),
      app_version: z.string().describe("Version to rollback to"),
      confirm: z.boolean().describe("Must be true to confirm rollback"),
    },
    async ({ id, app_version, confirm }) => {
      if (!confirm) {
        return {
          content: [{ type: "text", text: "App rollback aborted: 'confirm' must be set to true." }],
        };
      }
      const result = describeAsyncJob(await client.call("app.rollback", [id, { app_version }]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "app_available",
    "List all available apps from the catalog. Returns apps that can be installed.",
    {},
    async () => {
      const result = await client.call("app.available");
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "app_categories",
    "List all app categories available in the catalog.",
    {},
    async () => {
      const result = await client.call("app.categories");
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "app_outdated_images",
    "List outdated Docker images used by installed apps.",
    {},
    async () => {
      const result = await client.call("app.outdated_docker_images");
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "app_pull_images",
    "Pull the latest Docker images for a specific app. " + ASYNC_JOB_HINT,
    {
      app_name: z.string().describe("Name of the app to pull images for"),
    },
    async ({ app_name }) => {
      const result = describeAsyncJob(await client.call("app.pull_images", [app_name]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  // ---------------------------------------------------------------------------
  // Docker Configuration
  // ---------------------------------------------------------------------------

  server.tool(
    "docker_config",
    "Get the current Docker/container runtime configuration, including pool and image update settings.",
    {},
    async () => {
      const result = await client.call("docker.config");
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "docker_config_update",
    "Update Docker/container runtime configuration. All fields are optional — only provide what you want to change. " + ASYNC_JOB_HINT,
    {
      pool: z.string().optional().describe("Storage pool to use for Docker"),
      enable_image_updates: z.boolean().optional().describe("Whether to automatically check for image updates"),
      address_pools: z
        .array(
          z.object({
            base: z.string().describe("Base CIDR for the address pool"),
            size: z.number().describe("Subnet size to allocate from the pool"),
          })
        )
        .optional()
        .describe("Docker address pools configuration"),
    },
    async (params) => {
      const body: Record<string, unknown> = {};
      if (params.pool !== undefined) body.pool = params.pool;
      if (params.enable_image_updates !== undefined) body.enable_image_updates = params.enable_image_updates;
      if (params.address_pools !== undefined) body.address_pools = params.address_pools;
      const result = describeAsyncJob(await client.call("docker.update", [body]));
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "docker_status",
    "Get the current status of the Docker/container runtime service.",
    {},
    async () => {
      const result = await client.call("docker.status");
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );
}
