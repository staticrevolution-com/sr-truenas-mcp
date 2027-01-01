# Tool Surface Evaluation — Dispatcher vs Flat Tools

**Status:** Evaluation / not scheduled · **Opened:** 2026-05-18 · **Origin:** gateway-federation planning

A tracking note (it predates GitHub Issues being enabled on this repo, 2026-08-21). It records a design question
raised while planning how this server would be federated behind an MCP gateway. No change is committed here; this
is the analysis and the recommended position.

> **Read this as a dated document; its body is deliberately unedited.**
> Every "270" below is the surface **as of 2026-05-18**; the dispatcher
> registers **279 actions** today, and that figure is asserted against `src/`
> by the test suite. Nothing in the argument turns on the exact figure.
>
> One premise is worth re-checking rather than inheriting: §2 argues that a
> single tool makes a per-token grant all-or-nothing by tool name. The gateway
> has since gained finer controls than tool-name allowlisting, so **verify what
> it enforces today before citing that paragraph** — if a narrower grant is now
> expressible, the strongest argument against the dispatcher is weaker than it
> reads here. The recommended position has not been re-derived against that.

## The question

`sr-truenas-mcp` exposes **one** MCP tool — `truenas` — a dispatcher whose `category` / `action` /
`params` schema covers **270 actions across 17 categories**, surfaced through 3 modes (list
categories, list actions, execute). The question: does collapsing 270 operations behind one tool
work against MCP's purpose of letting an LLM select and call tools efficiently — and should the
tool surface be redesigned?

## Analysis

Separate the kinds of "efficiency":

- **Runtime call cost** — no difference. A `tools/call` on the dispatcher is one JSON-RPC
  round-trip, identical to a call on a flat tool.
- **Context-window cost** — the dispatcher is the *efficient* choice. Every entry in `tools/list`
  carries its name, description, and full input schema into the model's context every turn. 270
  flat tools would be tens of thousands of tokens of schema; one dispatcher is a single schema.
- **Tool-selection accuracy** — the dispatcher wins. LLM tool-selection degrades sharply across
  hundreds of flat tools; the comfortable range is dozens. The 3-mode hierarchical discovery
  (categories → actions → execute) is a sound mitigation.

The dispatcher design is therefore **deliberate and defensible** — it is the standard answer to
MCP's large-surface scaling problem, not a defeat of MCP's purpose.

Two genuine costs remain:

1. **Per-action input schema is not exposed.** 270 real tools would each carry a precise schema;
   the dispatcher's `params` is a looser object the model populates from descriptions. Mitigated
   by the discovery modes, but it is a real difference in protocol-level guidance and validation.
2. **RBAC granularity in a federated gateway.** A gateway that enforces a per-token tool
   allowlist can only see one `truenas` tool, so a token gets **all 270 actions or none** — no
   "read-only" or "storage-category-only" grant is expressible by tool name alone.

## Where this is being solved

Cost (2) belongs to the gateway, **not here**. A gateway that supports *argument-scoped grants*
can constrain a grant of the `truenas` tool by argument — `category ∈ {storage, reporting}`, say,
or to read-only (tier-3) actions — which keeps the dispatcher's context-window win while restoring
per-operation access control. If you federate this server, that is the mechanism to look for.

Crucially, the metadata that feature needs **already exists in this repo**: `src/safety.ts`
classifies every action into tiers 0–3, and the registry groups actions into 17 categories. A
gateway can build argument constraints from `category` and tier today.

## Recommended position

**No tool-surface redesign.** Exploding `truenas` into 270 flat tools — or even ~17 per-category
tools — trades a solvable RBAC gap for a worse context-window and selection-accuracy problem, and
the RBAC gap is being closed in the gateway anyway.

The only concrete, low-cost improvement worth considering **in this repo** is to make the
category + tier metadata cleanly machine-readable for a consuming gateway.

**Verified 2026-05-18 (current state):** the discovery modes return **formatted text, not
structured data**. `Registry.listCategories()` and `Registry.listActions()` in `src/registry.ts`
build human/LLM-readable strings; per-action destructiveness is surfaced as inline `[destructive:
…]` text tags (see the tool description in `src/mcp-adapter.ts`). The `category` and `tier`
information is all present, but a consuming gateway would have to **parse prose** to extract it.

### Follow-up item — structured discovery output (deferred)

A small, additive, non-breaking enhancement: give the discovery modes a structured form so a
consuming gateway can enumerate the constraint vocabulary without scraping text. Concretely, one
of:

- a `format: "json"` (or similar) option on the `truenas` tool's discovery modes that returns,
  per action, `{ name, category, tier, destructive, params }`; or
- an additional structured MCP Resource listing every action with its `category` and `tier`.

**Why it matters:** where a gateway implements *argument-scoped RBAC grants* — a token granted
the `truenas` tool but restricted to `category ∈ {storage, reporting}`, or to read-only (tier-3)
actions — building and validating those constraints is far cleaner against structured metadata
than against parsed prose.

**When to do it:** not now, and not blocking. It becomes relevant when a gateway in front of this
server grows argument-scoped authorization, at which point the exact shape it wants is known. Until
then the category and tier vocabulary can be handed over by hand. A
per-category tool split (~17 tools) remains the heavier middle-ground option if finer
protocol-level schemas are ever genuinely needed; it is not justified now.

## Decision

Keep the dispatcher design as-is — no tool-surface redesign. One follow-up is on record (above):
add a structured discovery output for category and tier metadata, deferred until a gateway needs
it. There is **no mandatory work** in this repo arising from this evaluation.
