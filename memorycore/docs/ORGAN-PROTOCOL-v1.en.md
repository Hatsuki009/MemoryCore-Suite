# MemoryCore Inter-Organ System Call Protocol (Organ Protocol v1.0)

[中文](./ORGAN-PROTOCOL-v1.md) | **English**

> `memory-core` is the **foundational memory core** (OS kernel analogy) of a modular digital life. All external organs (perception, emotion, decision, relationship, etc.) must interact with it strictly through this frozen protocol — never by parsing `nodes/*.jsonl` or importing private internal files.

---

## 1. Two Equivalent Integration Surfaces

| Surface | Best For | Entrypoint |
| :--- | :--- | :--- |
| **In-Process ESM SDK** | Node.js (≥18) organs | `import { openMemoryOrgan } from 'memory-core/organ'` |
| **Versioned Local HTTP API** | Python / Rust / Go / any language | `http://127.0.0.1:3737/api/v1/organ/*` (started with `npx memory-core` / `mem-ui`, loopback only) |

Both share `apiVersion: "1.0"` semantics and a single `memoryRoot` source of truth.

---

## 2. Frozen Endpoints (`/api/v1/organ/*`)

### `GET /api/v1/organ/meta`
Returns frozen contract metadata: `apiVersion`, `fidelityLevels`, `orderModes`, `events`, and `salienceLevels`.

### `POST /api/v1/organ/remember`
Writes a memory node through the single authoritative write pipeline (validation + 3-gate guard + lock + write audit + trace):
```json
{
  "text": "Apollo-9 stayed stable for 24h under load after PSU replacement",
  "kind": "work",
  "tags": ["Apollo-9"],
  "personaId": "default",
  "organ": "decision",
  "evidenceRefs": [{ "sessionId": "s1", "rawFile": "raw/202612/s1.jsonl", "line": 12 }]
}
```

### `POST /api/v1/organ/recall`
Unified recall and fidelity-budgeted evidence drill-down:
```json
{
  "query": "Apollo-9 troubleshooting",
  "personaId": "default",
  "since": "7d",
  "until": null,
  "minScore": 0.25,
  "orderBy": "time_desc",
  "fidelity": "verbatim",
  "limit": 8
}
```
- `since` / `until`: relative shorthands (`'7d'`, `'24h'`, `'30m'`), ISO-8601 strings, or epoch milliseconds.
- `orderBy`: `'relevance'` (default) | `'time_desc'` | `'time_asc'`.
- `fidelity`:
  - `'essence'`: distilled nodes only, zero `raw/` reads (`evidenceBlocks` is always `[]`).
  - `'balanced'` (default): drills into `raw/` only when the query asks for exact quotes/details.
  - `'verbatim'`: always expands `evidenceBlocks` along `evidenceRefs`/`rawRef`.

### `POST /api/v1/organ/evidence`
Reads a verbatim transcript window directly from a single `evidenceRef` anchor:
```json
{ "ref": { "rawFile": "raw/202612/s1.jsonl", "line": 12 }, "window": 1, "maxChars": 320 }
```

### `POST /api/v1/organ/salience` (or `POST /api/v1/organ/annotate`)
**Mechanism in kernel, policy in external organs**: appends an auditable `salience` annotation (`-2..+2` or aliases `error`/`irrelevant`/`normal`/`important`/`core`) that gently adjusts ranking (`±0.06` per level, capped at `±0.12`) and protects `salience >= 1` memories from automated zombie archival:
```json
{ "id": "n42", "salience": "important", "note": "Critical baseline", "organ": "amygdala" }
```

### `POST /api/v1/organ/tombstone`
Append-only archival (never physically mutates or deletes historical JSONL lines):
```json
{ "id": "n42" }
```

### `GET /api/v1/organ/audit/traces` & `/audit/traces/:traceId` & `/audit/health`
Read-only runtime trace replay and immune health diagnostics.

---

## 3. Minimal Dogfooding Examples

- **Standalone Node.js salience organ**: [examples/amygdala-organ.mjs](../examples/amygdala-organ.mjs)
- **Zero-dependency Python HTTP client**: [examples/organ_client.py](../examples/organ_client.py)

---

## 4. `1.x` Backward-Compatibility Guarantee & Dependency Boundaries

> Enforced in CI by `test/organ-contract.test.mjs` and `test/v18-salience-organ-http.test.mjs`. Breaking changes require a major version bump (`2.0`).

### ✅ Safe to Depend On (`1.x` Guaranteed Stable)
1. Public entrypoint `memory-core/organ` (`ORGAN_API_VERSION === '1.0'`) and `/api/v1/organ/*` HTTP endpoints.
2. Minimum ESSENCE write fields: required `text`; optional `kind`, `tags[]`, `scope`, `stability`, `evidence`, `evidenceRefs[]`, `rawRef`, `supersedes`, `personaId`.
3. `evidenceRefs[]` anchor schema `{ sessionId?, rawFile?, line?, ts?, personaId? }` (1-based `line`), with graceful `{ ok: false, missing: true }` fallback if old `raw/` files are pruned.
4. `fidelity` boundaries (`essence` / `balanced` / `verbatim`) and append-only `salience` (`-2..+2`) semantics.

### ⛔ Do NOT Depend On (Private Internals — Subject to Change)
- Raw line layout of `nodes/nodes.jsonl`, `nodes/tombstones.jsonl`, `nodes/annotations.jsonl`, or `index/*`.
- Any internal `src/*.mjs` module other than `memory-core/organ`.
- Host-specific Cordis bindings under `plugin/`.
- Private Studio UI endpoints outside `/api/v1/organ/*`.

---

## 5. Dependent Scenario Coverage Matrix

Every **✅ Covered** row is locked by an executable CI contract test:

| Dependent Organ Scenario | Status | Public Call | CI Contract Test |
| :--- | :--- | :--- | :--- |
| **Decision organ**: last 7 days, entity-relevant, score ≥ Y, newest first, verbatim evidence | ✅ Covered | `organ.recall(q, { since: '7d', minScore: Y, orderBy: 'time_desc', fidelity: 'verbatim' })` | `test/organ-contract.test.mjs` |
| **Emotion organ (amygdala)**: subscribe to writes, score salience, boost ranking & protect from zombie archival | ✅ Covered | `organ.subscribe('write', fn)` + `organ.setSalience(id, 'core')` | `test/v18-salience-organ-http.test.mjs` |
| **Cross-language organ (Python/Rust/Go)**: remember, salience, recall, evidence read & trace replay over loopback HTTP | ✅ Covered | `POST /api/v1/organ/{remember,salience,recall,evidence}` + `GET /audit/traces/:id` | `test/v18-salience-organ-http.test.mjs` |
| **Audit / debugger**: replay per-step timing & failure attribution by `traceId` | ✅ Covered | `organ.audit.traceById(id)` / `mem explain --trace <id>` | `test/trace.test.mjs` |
| **Fine-grained cross-persona shared-fact authorization** | ⏳ Planned | Currently persona-level `shareFacts` boolean; audited sharing rules planned for later | — |
| **Multimodal binary hosting / relationship graph reasoning / autonomous planning** | ⛔ Out of Scope | Stay a foundational memory core; external organs may store text descriptions + `evidenceRefs` pointers | — |

---

## 6. `assemble_request` Contract

### `POST /api/v1/organ/assemble_request`

Assembles one conversation turn into a stable prefix and a mutable suffix so an upper-layer orchestrator can place a KV-cache breakpoint. The SDK equivalent is `organ.assembleRequest(input)`.

#### Frozen Scope and Downstream Handoff

- This endpoint is the frozen handoff surface for downstream request assemblers. Its top-level response always carries `apiVersion`, `ok`, `session_id`, `fidelity_budget`, `trace_id`, `cache_breakpoint_at`, `stable_prefix`, `mutable_suffix`, and `decisions`; existing fields are additive-only.
- `stable_prefix` carries `items`, `text`, `content`, and `cache_breakpoint_at`. `mutable_suffix` carries `items`, `text`, `content`, and `evidence_refs`. `text` is the compatibility alias of `content` and must remain byte-for-byte identical.
- `fidelity_budget` is a granularity hint (`essence`, `balanced`, `verbatim`). It may change evidence-anchor count and fidelity only; it may not change top-level field names, breakpoint conventions, or empty-result degradation semantics.
- `trace_id` is the observability handle and must resolve through the Organ Trace audit API. `mutable_suffix.evidence_refs` contains EVIDENCE anchors, never callback handles to host objects.
- Empty storage, weak recall, or fully filtered results return `ok: true` with empty `items`, empty `content`, and `cache_breakpoint_at: 0`. Consumers treat this as a valid turn with no stable prefix. Only invalid requests return `ok: false`.
- Peripheral red line: external organs may use only `memory-core/organ` or `/api/v1/organ/*`; they must not parse `nodes/*.jsonl` or call back into host internals. If a peripheral is unavailable, slow, or returns an unusable payload, the orchestrator must silently fall back to a no-memory prefix and keep the conversation online.

Request body:

```json
{
  "session_id": "s1",
  "turn": "Apollo-9 troubleshooting conclusion",
  "fidelity_budget": "balanced"
}
```

`session_id` must be a non-empty string and is echoed back unchanged. `turn` accepts a finite number or a non-empty string; numbers are normalized to strings. `fidelity_budget` must be one of `essence` / `balanced` / `verbatim`.

Response body:

```json
{
  "apiVersion": "1.0",
  "ok": true,
  "session_id": "s1",
  "fidelity_budget": "balanced",
  "trace_id": "trace-...",
  "cache_breakpoint_at": 1,
  "stable_prefix": {
    "items": [
      { "id": "n1", "kind": "work", "text": "Apollo-9 fixed troubleshooting flow", "stability": "stable" }
    ],
    "text": "- [work] Apollo-9 fixed troubleshooting flow",
    "content": "- [work] Apollo-9 fixed troubleshooting flow",
    "cache_breakpoint_at": 1
  },
  "mutable_suffix": {
    "items": [
      { "id": "n2", "kind": "work", "text": "Apollo-9 temporary troubleshooting note", "stability": "volatile" }
    ],
    "text": "- [work] Apollo-9 temporary troubleshooting note",
    "content": "- [work] Apollo-9 temporary troubleshooting note",
    "evidence_refs": [
      { "sessionId": "s1", "rawFile": "raw/202612/s1.jsonl", "line": 12 }
    ]
  },
  "decisions": [
    { "id": "n1", "decision": "include", "bucket": "stable_prefix", "reason": "stable-essence" },
    { "id": "n1", "decision": "exclude", "bucket": "mutable_suffix", "reason": "already-in-stable-prefix" },
    { "id": "n2", "decision": "include", "bucket": "mutable_suffix", "reason": "mutable-recall" }
  ]
}
```

- `stable_prefix` is taken only from ESSENCE-plane recall results; every included item must have `stability: "stable"`. This endpoint never reads `raw/` content, and external organs must not call back into host internals.
- Top-level `cache_breakpoint_at` and `stable_prefix.cache_breakpoint_at` share 1-based semantics: the first N items are stable and the breakpoint sits at the end of item N. Zero stable items yields `0`.
- `stable_prefix.content` is ready-to-inject stable text; `text` remains as a compatibility alias. `mutable_suffix.content` is the mutable-suffix text; `mutable_suffix.evidence_refs` are anchor references only, capped by `fidelity_budget`.
- The `trace_id` audit record includes `savedTokens`; context assembly that adds tokens records a negative value so orchestrators report the true net without clamping to `0`.
- `decisions` records every `include` / `exclude` with an auditable `reason`. Stable items are included in the stable prefix and excluded from the mutable suffix to prevent duplicate injection.
