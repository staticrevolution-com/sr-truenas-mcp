# Roadmap — sr-truenas-mcp

Later work, nothing started. An entry moves to [`OPEN-PLAN.md`](./OPEN-PLAN.md)
when it does. Markers as in that file.

- [ ] Phase C-1: migrate to MCP SDK 2.0 — `src/mcp-adapter.ts` exists to keep that a one-file change
- [ ] Replace `@yao-pkg/pkg` with Node's own single-executable-application build, once a Linux-on-Linux build host is the only build path
- [ ] An ARC **class breakdown** (MFU / MRU / metadata / dnode) and a kernel-log read — the two halves of the ZFS-NAS-shaped hole that genuinely have no middleware path. ⚠ **Corrected 2026-12-02:** this entry used to say "a memory/swap/ARC summary action, and a kernel-log read", which overstated the gap. Measured live against TrueNAS 27.0 through this server's existing tier-3 `reporting_graphs` / `reporting_get_data`: **`arcsize` is available today** (series `["time","size"]`, returning ~8.5 GB on the test system), alongside `arcfreememory`, `arcavailablememory`, `memory` (series `["time","available"]`) and six L2ARC hit/miss graphs. So ARC size and available memory need **no new handler at all** — only a convenience action that summarises what is already reachable, which is a different and much smaller piece of work. What is not reachable is the per-class breakdown (the middleware's graph enum has no such name) and the kernel log (enumerated: none of 781 methods exposes the ring buffer — see [`docs/TROUBLESHOOTING.md`](../docs/TROUBLESHOOTING.md)). There is also no `swap` graph; the enum rejects the name.
- [ ] **Parked: a VM serial console action.** Useful for OS installs and rescue, and the reason it is parked rather than planned is that it is arbitrary command execution inside the guest — the same class as the tier 0 cron and init/shutdown blocks, which exist precisely because "run this on the box" cannot be gated by a confirmation. To revisit after the approved safety work lands
- [ ] Per-action MCP annotations, so a gateway can filter by read-only or destructive without parsing discovery output
- [ ] Revisit the single-dispatcher design if a measured RBAC or schema-granularity need appears; the current recommendation is to keep it
