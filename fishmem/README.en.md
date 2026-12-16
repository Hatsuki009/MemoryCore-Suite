# MemoryCore (formerly `memorycore-memorycore`)

[![CI](https://github.com/Hatsuki009/memory-core/actions/workflows/ci.yml/badge.svg)](https://github.com/Hatsuki009/memory-core/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/memory-core)](https://www.npmjs.com/package/memory-core)
[![Release](https://img.shields.io/github/v/release/Hatsuki009/memory-core)](https://github.com/Hatsuki009/memory-core/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-amber.svg)](./LICENSE)

[中文](./README.md) | **English**

> **Author's note (verbatim from the publisher)**: Work prior to Dec 2 was ~99% implemented by DeepSeek v4.1 Flash; after Dec 2, Gemini 4 Neon coordinated architecture and releases, while the author directed overall vision and trade-offs. The companion project `ModelHub` is an auxiliary local gateway. All other implementation and docs were AI-assisted.

A local-first, plain-file, git-friendly **auditable foundational memory core** for long-term AI companions and agents — *"it writes, and later it searches by itself."*

Node.js 18+. The entire memory store is just a handful of append-only `.jsonl` and `.md` files: `grep`-able, `diff`-able, and `git`-trackable. Switch models, switch frontends, or move machines while keeping the exact same memory and soul.

---

## ⚡ 30-Second Quickstart

Published on npm ([`memory-core`](https://www.npmjs.com/package/memory-core)) with Sigstore provenance. No database, no Docker, no client code changes:

```bash
# 3-second zero-API-key "Anti-Hallucination Proof" demo (runs in an isolated temp dir):
npx memory-core demo --en

# Option 1: Zero-install launch (Studio on :3737 + transparent proxy on :3739, data in ~/.memory-core/memory)
npx memory-core

# Option 2: Global install (registers memory-core, mem, mem-ui, mem-proxy, mem-mcp)
npm install -g memory-core
memory-core

# Option 3: One-command MCP setup for Claude Code / Cursor / Windsurf / Cline
npx memory-core connect claude --write
```

- Open local Studio hub: `http://127.0.0.1:3737/`
- Connect any OpenAI-compatible client (SillyTavern, Cherry Studio, ChatBox, OpenWebUI, etc.): point Base URL to `http://127.0.0.1:3739/v1` and keep your existing API key and model name.

### 🖼️ Local Studio Preview (Bento Hub & Structured Trace Replay)

| Bento Studio Hub (0-Token Persona & Model Hot-Switch) | Runtime Trace Replay (Per-Step Timing & Plane Attribution) |
| :---: | :---: |
| ![Bento Studio Hub](./docs/assets/studio-hub.png) | ![Runtime Trace Replay](./docs/assets/studio-trace.png) |

> **Branches, Verification & Docs**: `main` is the stable release branch, `dev` is the experimental branch. See **[CHANGELOG.md](./CHANGELOG.md)**, **[docs/PROJECT-EVOLUTION.md](./docs/PROJECT-EVOLUTION.md)**, **[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)**, and **[docs/ORGAN-PROTOCOL-v1.en.md](./docs/ORGAN-PROTOCOL-v1.en.md)**. Run `npm run repro` to verify core benchmarks offline. Contributions welcome via **[CONTRIBUTING.md](./CONTRIBUTING.md)**.

---

## 🧩 Integrate as a Foundational Memory Core (`memory-core/organ` v1.0)

Building an independent upper-layer organ (perception, emotion, decision, relationship)? Never parse `nodes.jsonl` or import internal files. Use the frozen `v1.0` Node ESM SDK or the 1:1 cross-language local HTTP API (`/api/v1/organ/*` — full spec in **[docs/ORGAN-PROTOCOL-v1.en.md](./docs/ORGAN-PROTOCOL-v1.en.md)**, with Node & Python examples in [examples/](./examples/)):

```js
import { openMemoryOrgan } from 'memory-core/organ';

const organ = openMemoryOrgan('./memory');

// Decision organ one-line query: last 7 days, entity-relevant, score >= 0.25, newest first, verbatim raw evidence
const res = organ.recall('Apollo-9 troubleshooting', {
  since: '7d',
  minScore: 0.25,
  orderBy: 'time_desc',
  fidelity: 'verbatim',
});

// Mechanism in kernel, policy in external organs: append-only salience gently boosts ranking & protects core memories
organ.setSalience(res.items[0].id, 'core', { organ: 'amygdala', note: 'Critical root cause' });
```

---

## 🧩 Modular Organ Ecosystem

`memory-core` intentionally stays a lean foundational memory kernel (hippocampus). Upper-layer organs live in separate repositories and interact strictly via the frozen `memory-core/organ` v1.0 contract or `/api/v1/organ/*` HTTP API:

| Organ / Companion | Role | Key Capabilities | Repository |
| :--- | :--- | :--- | :--- |
| **`memory-core`** (this repo) | Hippocampus Kernel | Long-term memory, verbatim raw-line audit, append-only `salience`, sleep `stable` promotion, `init` wizard | [Hatsuki009/memory-core](https://github.com/Hatsuki009/memory-core) |
| **`context-governor`** | Prefrontal Context Layer | Static prefix locking for KV Cache, sliding window, tool-output dedupe/pruning, 3-tier hard token budget, MCP working memory | [Hatsuki009/context-governor](https://github.com/Hatsuki009/context-governor) |
| **`affect-organ`** | Amygdala Peripheral | Append-only mood & relationship trajectory, automatic `salience` feedback, compact mood prompt block | [Hatsuki009/affect-organ](https://github.com/Hatsuki009/affect-organ) |
| **`corpus-organ`** | External Corpus Organ | Isolated document index, 3-tier granularity (`exclude`/`summary`/`full`), dormant by default, line-referenced citations | [Hatsuki009/corpus-organ](https://github.com/Hatsuki009/corpus-organ) |
| **`ModelHub`** | Local Model Router | Multi-upstream alias routing & failover (HTTP-only decoupling) | [Hatsuki009/ModelHub](https://github.com/Hatsuki009/ModelHub) |

---

## Five Entrypoints (One Shared `memoryRoot`)

| Entrypoint | What it is | How to run |
| :--- | :--- | :--- |
| **`memory-core/organ`** | **Frozen Organ Syscall Contract (`v1.0`)**: in-process ESM SDK + cross-language loopback HTTP API (`/api/v1/organ/*`) with time windows, score thresholds, sorting, 3-tier `fidelity` drill-down, append-only `salience`, and fault-isolated event subscriptions ([spec](./docs/ORGAN-PROTOCOL-v1.en.md)) | `import { openMemoryOrgan } from 'memory-core/organ'` |
| **`mem-mcp`** | **MCP Server** (10 tools: recall, remember, raw search, habits, skill cortex, session flags + server-side persona lock) | `node bin/mem.mjs connect claude --write` |
| **`mem-proxy`** | **Transparent OpenAI Proxy** (`127.0.0.1:3739/v1`): streaming/non-streaming, path isolation, 0-token `/persona` `/model` `/skill` hot-switching, exact-line evidence drill-down. API keys never touch disk | `node bin/mem-proxy.mjs --upstream https://api.deepseek.com/v1` |
| **`mem`** | **CLI**: search, write, `explain --traces/--trace <id>` runtime trace replay, sleep consolidation, habits, skills, card splitting, LoRA export, and snapshots | `node bin/mem.mjs search --dir ./memory "denoise"` |
| **`mem-ui`** | **Bento Studio (`127.0.0.1:3737`)**: 3 themes, live persona/model/session controls, drag-and-drop 0-token card splitting, runtime trace replay, nightly consolidation review, and one-click snapshot rollback | `node bin/mem-ui.mjs --dir ./memory` |

All five read and write the same `<memoryRoot>` with zero split state, bound strictly to `127.0.0.1` by default.

> **Codex Responses API Adapter**: To keep using the OpenAI Responses API in Codex with zero-token `/persona` interception, one-click setup, self-check, and rollback, see **[adapters/codex-memorycore-adapter/](./adapters/codex-memorycore-adapter/README.md)** (listens on `127.0.0.1:3741` by default, bundled with `setup-codex-config.ps1`, `check-adapter.ps1`, and `config.example.toml`).

---

## What It Is (and Explicitly Is Not)

**It is** a **foundational memory core** (hippocampal memory organ / OS kernel analogy) built on an **ESSENCE ↔ EVIDENCE dual-plane architecture**:
- **ESSENCE plane** (`nodes/nodes.jsonl`): append-only distilled nodes with BM25F-lite lexical index (English stemming + CJK 2-gram + 2x tag weighting), volatility-aware temporal scoring (`stable`/`normal`/`volatile`), optional local `bge-m3` RRF hybrid fusion, append-only `salience` (`-2..+2`), and 1-based line anchors (`evidenceRefs[]`).
- **EVIDENCE plane** (`raw/` and per-persona physically isolated `personas/<id>/raw/`): archived verbatim transcripts with zero default context cost; drilled down on demand when exact quotes or numbers are requested (graceful degradation if old raw logs are pruned).
- **Anti-poisoning & Auditability**: 3-gate write guard, append-only tombstones & `supersedes`, structured runtime traces (`logs/trace-YYYYMM.jsonl`), human-reviewed nightly sleep consolidation, and one-click snapshots.

**It explicitly is NOT**:
- Not a language generator, tool executor, general planner, or all-in-one agent framework.
- Not a black-box cloud vector database; never sacrifices raw evidence via lossy single-block summarization.

---

## Benchmarks & Honest Limitations

All commands are reproducible offline via `npm run repro` (full methodology in [eval/BENCHMARKS.md](./eval/BENCHMARKS.md)):

- **Retrieval (full ACL LoCoMo, 1,536 questions, 0 cloud tokens)**: **78.91% Recall@5** using local `bge-m3` + lexical RRF (67.90% pure lexical with 2-turn window + entity bridge).
- **End-to-End QA (25-question LoCoMo subset, same model)**: **64.0%** at ~995 avg tokens — **92.55% fewer tokens** than full-context (13,365 tokens) while outperforming full-context's 52.0% (+12.0 pt).
- **Multidim offline regression (synthetic, 2026-12-14)**: 6/6 recall (3/3 key facts, 2/2 explicit years, 1/1 state changes), byte-identical `stable_prefix` across turns with 1-based `cache_breakpoint_at: 5` (310 UTF-8 bytes, SHA-256 `c8003a…43ab07`), ~180 chars / ~89 estimated tokens per stable prefix, graceful budget degradation rate `1.0` (verbatim 2 → balanced 1 → essence 0 evidence refs), and 2.0 ms median / 2.6 ms p95 local assembly latency. Run `npm run bench:multidim`.
- **Known limitation**: on a paired freeze against Mem0 OSS, E2E QA trails by **−3.7 pt (67.5% vs 71.1%)**; dense narrative detail recall remains our primary gap.
- **Verification**: 480 unit/contract tests (`npm test`), 294 plugin assertions, 3 static architecture fitness gates (zero import cycles, infra layer boundary, file-line ratchets), `@ts-check` type gate (`npm run typecheck`), and 4-way GitHub Actions CI (Ubuntu/Windows × Node 22/24).

---

## Contributing & Design Partners

We are actively looking for **1–2 external design partners** (SillyTavern long-form RP users, Claude Code / Cursor developers, or external organ builders) to test `v1.8.0` in real workflows and report failure modes:
- Design Partner Feedback Thread: [Issue #3](https://github.com/Hatsuki009/memory-core/issues/3)
- Good First Issues: [Issue #1](https://github.com/Hatsuki009/memory-core/issues/1) · [Issue #2](https://github.com/Hatsuki009/memory-core/issues/2)

License: [MIT](./LICENSE).
