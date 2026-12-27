# Roadmap — sr-truenas-mcp

Later work, nothing started. An entry moves to [`OPEN-PLAN.md`](./OPEN-PLAN.md)
when it does. Markers as in that file.

- [ ] Migrate to MCP SDK 2.0 once it is published — `src/mcp-adapter.ts` is the only runtime importer of SDK symbols, which exists to keep that a one-file change. There is no 2.x on npm yet.
- [ ] Replace `@yao-pkg/pkg` with Node's own single-executable-application build, once a Linux-on-Linux build host is the only build path.
- [x] Re-enable Sigstore artifact attestations in `release.yml`. Done and running: the 1.9.0 release attested the npm tarball, the binary tarball and the SBOM, all four steps green. Image attestation is still deliberately deferred, and the workflow says so where it is deferred.
- [ ] An optional dry-run mode on tier 1 and tier 2 actions, returning what would happen without executing. Significant scope; worth revisiting if people ask for it.
- [ ] An ARC class breakdown and a kernel-log read — the two halves of the ZFS-shaped gap that genuinely have no middleware path. Measured against TrueNAS 27.0 through the existing tier-3 reporting actions: **`arcsize` is available today**, alongside `arcfreememory`, `arcavailablememory`, `memory` and six L2ARC hit and miss graphs, so ARC size and available memory need no new handler — only a convenience action summarising what is already reachable. What is not reachable is the MFU, MRU, metadata and dnode breakdown, the kernel log (none of the 781 methods exposes the ring buffer; see [`docs/TROUBLESHOOTING.md`](../docs/TROUBLESHOOTING.md)) and swap, whose graph name the enum rejects.
- [ ] Narrow the entry above before building it. The graph enum contains 40 names including a **demand data versus metadata** split (`demanddataaccessespersecond`, `demandmetadataaccessespersecond` and their hit, I/O-hit and miss variants) — a class breakdown along an axis the entry above does not mention, so part of what it calls unreachable may already have a middleware path. It is not the MFU/MRU/dnode axis and none of it is raw `arcstats`. Compare these series against what the breakdown is actually wanted for first.
- [ ] **Parked: a VM serial console action.** Useful for operating-system installs and rescue, and parked rather than planned because it is arbitrary command execution inside the guest — the same class as the tier 0 cron and init/shutdown blocks, which exist precisely because "run this on the box" cannot be gated by a confirmation.
- [ ] Per-action MCP annotations, so a gateway can filter by read-only or destructive without parsing discovery output.
- [ ] Revisit the single-dispatcher design if a measured RBAC or schema-granularity need appears; the current recommendation is to keep it.
