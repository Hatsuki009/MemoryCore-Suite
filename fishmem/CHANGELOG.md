# Changelog

All notable changes to **MemoryCore** (formerly `memorycore-memorycore`) are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and Semantic Versioning.

## [1.8.2] - 2026-12-08

### Fixed (Temporal Metadata Recall)
- **Prevented false-empty recalls on explicit year/month queries (`src/retrieve.mjs`, `test/date-anchor-recall.test.mjs`)**: when a query specifies an explicit year/month (e.g., `"January 2023"`, `"2023年1月"`, `"in 2023"`) that lives in node `created` metadata rather than literal body text, the year token is no longer rejected as a missing hard token, and candidates matching the target year/month receive a bounded date-anchor boost (`+0.16` exact month, `+0.07` year; zero effect on non-dated queries).

## [1.8.1] - 2026-12-08

### Added (3-Second Anti-Hallucination Demo & Bilingual Docs)
- **`npx memory-core demo [--en]` (`src/demo.mjs`, `bin/memory-core.mjs`, `test/demo.test.mjs`)**: zero-API-key, isolated 4-act interactive terminal demo showcasing grounded `evidenceRefs` exact-line verification vs `[UNGROUNDED]` orphan isolation, kernel `salience` re-ranking, and structured runtime trace replay.
- **Synchronized English Docs**: added `README.en.md` and `docs/ORGAN-PROTOCOL-v1.en.md` (with `1.x` compatibility contract, non-dependency boundaries, and dependent scenario coverage matrix), packaged in `package.json.files`.

## [1.8.0] - 2026-12-08

### Added (Kernel Salience Mechanism & Cross-Language Organ HTTP Protocol)
- **Auditable Kernel Salience Mechanism (`src/store.mjs`, `src/retrieve.mjs`, `src/sleep-consolidate.mjs`, `src/organ.mjs`)**: following "mechanism in kernel, policy in external organs", added append-only `salience` annotations (`-2..+2` or aliases `error`/`irrelevant`/`normal`/`important`/`core`) with bounded ranking adjustment (`±0.06` per level, zero impact when unset), automatic protection of high-salience (`>= 1`) memories from zombie auto-archival (`skipped-high-salience` in sleep decision logs), and `organ.setSalience()` convenience primitive.
- **Cross-Language Organ HTTP API (`src/organ-http.mjs`, `/api/v1/organ/*`)**: 1:1 local loopback HTTP exposure of the frozen `memory-core/organ` v1.0 contract (`meta`, `remember`, `recall`, `evidence`, `annotate`, `salience`, `tombstone`, `audit/traces`, `audit/health`) with `@ts-check` static typing and zero line-count growth in `src/studio.mjs`.
- **Protocol Spec & Dogfooding Examples**: added `docs/ORGAN-PROTOCOL-v1.md`, standalone Node.js salience organ sample `examples/amygdala-organ.mjs`, zero-dependency Python client `examples/organ_client.py`, and end-to-end regression suite `test/v18-salience-organ-http.test.mjs`.

## [1.7.0] - 2026-12-08

### Added (Foundational Core — Frozen Organ Syscall Contract v1.0)
- **Public Organ Entrypoint (`memory-core/organ`, `src/organ.mjs`)**: officially exported via `package.json.exports` with frozen `ORGAN_API_VERSION = '1.0'` and `@ts-check` static type gate, exposing 5 minimal-complete syscall primitives (`remember`, `recall`, `readEvidence`, `annotate`/`tombstone`, `audit`) so external organs never touch `nodes.jsonl` or internal files.
- **Complete Retrieval Primitives & Fidelity Budget**: `organ.recall(query, opts)` now supports time-window filtering (`since` / `until`, including relative shorthands like `'7d'`), explicit score threshold (`minScore`), sorting modes (`orderBy: 'relevance' | 'time_desc' | 'time_asc'`), and 3-tier fidelity budgeting (`fidelity: 'essence' | 'balanced' | 'verbatim'`).
- **Minimal Inter-Organ Protocol v1**: added fault-isolated event subscription (`organ.subscribe('write' | 'tombstone' | 'annotate' | 'sleep' | '*', handler)`) and memory type registration (`registerType` / `listRegisteredTypes`), locked by contract tests in `test/organ-contract.test.mjs`.
- **Precision `@ts-check` Type Ratchet**: switched `tsconfig.typecheck.json` to opt-in `// @ts-check` per locked module (`organ`, `trace`, `time`, `lock`, `session-flags`, `write-guard`) so new public contracts stay strictly type-checked without forcing premature full-repo rewrites.
- **Docs & README Entrypoints**: updated `docs/PROJECT-EVOLUTION.md` and `docs/ARCHITECTURE.md` with the "Foundational Core (OS Kernel analogy)" constitution and added direct links + quick `memory-core/organ` integration example to `README.md`.

## [1.6.0] - 2026-12-08

### Added (Engineering Governance & Production Observability)
- **Runtime Structured Trace & Replay (`src/trace.mjs`)**: append-only monthly trace logs (`logs/trace-YYYYMM.jsonl`) wired into `write` (`src/store.mjs`), `recall` & evidence `drill` (`src/context.mjs`), and `sleep` / `heal` (`src/sleep-consolidate.mjs`) with zero-impact sidecar fallback; added CLI replay (`mem explain --traces` / `--trace <id>`), Studio API (`GET /api/traces`, `GET /api/traces/:id`), and Bento Studio Trace replay panel.
- **Automated Tag-to-npm Release Pipeline (`.github/workflows/release.yml`)**: pushing `v*` tags verifies version match, runs the 4-way CI matrix (`typecheck`, plugin selftest, full unit tests, `npm run repro`), publishes to npm with `--provenance --access public` (when `NPM_TOKEN` is configured), and creates the GitHub Release automatically.
- **Zero-Build Typecheck Gate (`npm run typecheck`)**: added `tsconfig.typecheck.json` (`checkJs` + `noEmit`, `typescript` & `@types/node` in `devDependencies` only — zero new runtime dependencies) and integrated into CI blocking checks; fixed stale JSDoc contracts in `src/lock.mjs` and `src/write-guard.mjs`.
- **Three-Rule Mechanical Architecture Fitness Gate (`test/architecture.test.mjs`)**: enforces zero file-level import cycles (with synthetic cycle negative self-test), zero upward imports from the infrastructure layer, and non-increasing line-count ratchets for the 4 largest entry files.
- **Frozen Lexical Tuning Gold Set (`eval/tuning-gold-20.json`)**: checked-in 20-node / 10-query benchmark regression (`test/tuning-gold.test.mjs`) locking BM25, tag weighting, hard-token boost, temporal tie-breaking, and noise rejection.
- **Configurable Extraction Prompts (`plugin/lib/extract.js`)**: supports `opts.promptTemplate`, `opts.promptFile`, and `<memoryRoot>/prompts/extract[-<mode>].md` hot overrides with path-traversal protection and zero-breaking default fallback (`test/extract-prompt-config.test.mjs`).
- **Vector-Disabled Lexical Parity Lock (`test/vector-lexical-parity.test.mjs`)**: guarantees `retrieveEnhanced` and `assembleContextAsync` produce identical rankings to pure `retrieve()` with zero network calls when embedding/enhancer are disabled.
- **Architecture Baseline & Evolution Docs**: added `docs/ARCHITECTURE.md` (with `memory-core × ModelHub` dual-repo boundaries and privacy invariants) and `docs/PROJECT-EVOLUTION.md` (documenting the hippocampal memory-organ constitution, full version history, and governance consensus); explicitly stated host-binding boundaries at the top of `plugin/README.md`.

## [1.5.1] - 2026-12-08

### Fixed (External QA Audit)
- **P0-1 `mem onboard` self-contained**: replaced missing external `tools/cif-from-dsh.mjs` dependency with built-in session scanner in `src/onboard.mjs` and switched to `fileURLToPath`, making `mem onboard` work out-of-the-box on npm installs and non-ASCII paths.
- **P0-2 Privacy-safe sync defaults**: `readSyncConfig()` now defaults to `autoSync: false` and `includeSubagents: false` (no silent ingestion of local private chats or subagent UUID logs on first Studio launch); added `--no-auto-sync` flag to `bin/mem-ui.mjs`.
- **P1-1 Windows `pnpm pack` CRLF fix**: added `.gitattributes` enforcing `eol=lf` for `bin/*` and `*.mjs`, and normalized all `bin/*.mjs` shebangs to LF.
- **P1-2 Reproducible benchmark packaging**: updated `eval/BENCHMARKS.md` with exact `--window --bridge` flags for 67.90% Step 1b reproduction; included `eval/*.mjs` in `package.json.files`; clarified `normalizeQuery` status.
- **P1-3 Non-ASCII / space install paths**: replaced all remaining `new URL(..., import.meta.url).pathname` calls with `fileURLToPath` across `src/` and `test/`.
- **P2-1 & P2-2**: added `--persona <id>` support to `mem exemplar list`; tightened `searchRaw` whole-token gate for single hard-identifier queries (e.g., UUID / unique codewords) to prevent unrelated substring hits.
- **Clean-clone CI & audit**: tracked `memory.example` skeleton files (`nodes/*.jsonl`, `index/`, `raw/`, `logs/`), added GitHub Actions 4-way CI (Ubuntu/Windows × Node 22/24), `npm run repro`, `CONTRIBUTING.md`, and `logs/sleep-decisions-YYYYMM.jsonl` consolidation feature audit logs.

## [1.5.0] - 2026-12-07

### Added
- **Scheduled Nightly Consolidation & Tiered Autonomy**: configurable 24h background consolidation (`memory/sleep-policy.json`, `GET/POST /api/sleep/policy`) with strict safety boundaries — high-risk actions (habits / pinned memory) always require human approval, while high-confidence unused entries (≥5 injections, 0 references) can optionally be archived automatically.
- **Visual Evidence Drill-Down & Historical Backfill**: inline raw transcript preview (`POST /api/evidence/read`) directly in Studio, plus batch backfill / manual verify / tombstone cleanup (`POST /api/immune/orphans/heal`) for legacy ungrounded auto-extracted nodes.
- **Autobiographical Growth Rings**: per-persona isolated growth timelines (`biography.jsonl`) grounded with `evidenceRefs[]`, human-approved before on-demand wakeup/narrative recall (`GET/POST/DELETE /api/biography`).
- **Progressive Disclosure UX**: removed internal milestone codes from Studio UI and README first screen; folded advanced maintenance and audit panels for lower cognitive load.

### Changed & Verified
- **Core Architecture Refactor**: extracted `src/context.mjs` (shared context assembly engine) and `src/proxy-commands.mjs` (0-Token `/persona` `/model` `/skill` slash commands), eliminating inverted `proxy -> studio` dependency (`studio.mjs` -486 lines, `proxy.mjs` -214 lines).
- **LoCoMo E2E QA Re-Benchmark (25 questions, same model)**: improved end-to-end accuracy from **40.0% → 64.0% (+24.0 pt)** using 0-vector 2-turn + neighbor-turn expansion (995 avg tokens, **-92.55% vs 13,365-token full-context** while outperforming full-context's 52.0% by +12.0 pt).

## [1.4.0] - 2026-12-07

### Added
- **Rebranded to `memory-core`** with `main` (stable) / `dev` (experimental) dual-branch workflow and one-command `npx github:Hatsuki009/memory-core` entry (`bin/memory-core.mjs`).
- **ESSENCE ↔ EVIDENCE Dual-Plane Contract**: `appendRawTurn` now returns 1-based line anchors (`rawFile` + `line`), stored in `evidenceRefs[]`; queries asking for exact quotes automatically drill down into `raw/` with graceful degradation when old logs are pruned.
- **Write-Side Audit & Immune Health**: append-only write decision log (`logs/write-YYYYMM.jsonl`), zero-reference unused node detection, and ungrounded auto-extract isolation.
- **Sleep Consolidation Engine**: 0-Token consolidation (`mem sleep`, `/api/sleep/*`) producing human-reviewable habit, supersede, and narrative draft suggestions in `review/sleep-YYYYMMDD.json`.
- **Proxy Session-Level Model Switching**: real-time upstream `/v1/models` sync (`GET/POST /api/proxy/models`) and 0-Token `/model` chat slash commands (`/model status`, `/model list`, `/model <id>`, `/model reset`).
- **Bento Studio Redesign**: high-frequency control hub on homepage, 3 switchable themes (Obsidian Amber / Warm Paper / Pine Mist), and unified `client-workspace-title-sessionId` naming.

## [1.3.0] - 2026-12-07

### Added
- **Evidence Capsules & Lineage**: compact verbatim quotes (`evidence` ≤180 chars), `rawRef`, and `supersedes` tombstones.
- **Volatility-Aware Temporal Scoring**: `stability` (`stable` / `normal` / `volatile`) with temporal intent curve adjustment.
- **English Light Stemming & RRF Hybrid Fusion**: `TOKENIZER_VERSION=6` + local `bge-m3` RRF (0.50/0.50) achieving **78.91% Recall@5** on full ACL LoCoMo (1,536 questions, 0 cloud tokens).

## [1.2.1] - 2026-12-06

### Fixed & Added
- Transparent passthrough for host internal compaction engine requests (zero memory pollution).
- Compatibility with trailing harness `<system-reminder>` padding and chat timestamp prefixes.
- Hot-swapping proxy personas from Studio (`mtimeMs` reload) and drag-and-drop 0-Token local card splitting (`/api/import-card`).

## [1.2.0] - 2026-12-06

### Added
- Per-persona physically isolated raw transcript channel (`personas/<id>/raw/`).
- Three-tier distillation granularity (`distillMode`: `strict` / `narrative` / `verbatim`).
- 1-hop entity bridge, dual-speed deep recall, LoRA dataset kit, and hot-swappable skill cortex (`/skill`).
