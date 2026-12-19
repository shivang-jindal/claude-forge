# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **`ctx.signal` for step executors** (`src/core/engine.ts`, `src/core/llm.ts`) - a step's
  `timeoutMs` deadline is now an `AbortSignal` handed to `run()`/`prompt()` functions, and
  provider HTTP calls (`AnthropicProvider`, `OpenAIProvider`, `OllamaProvider`) forward it
  to `fetch`. Work that honours it stops at the deadline instead of running invisibly after
  the engine has given up on it. A step that returns right as the deadline fires is still
  reported as `timeout`, not success.
- **`continueOnError` step option** - a best-effort step (notification, report) can fail
  without blocking its dependents. The failure is still recorded, and the run status stays
  honest (`partial`/`failed`).

### Fixed

- **A timed-out step no longer lets its dependents run.** Timeout is a terminal failure, but
  the scheduler only blocked dependents of `failed` steps, so downstream steps ran with an
  empty upstream output. They are now skipped with `upstream timeout`.
- **`CircuitBreaker` half-open state admitted unlimited concurrent probes.** The comment
  promised "exactly one trial"; now the first `allow()` claims the probe and further calls
  are refused until `recordSuccess`/`recordFailure` resolves it.

- **Visual builder progress and cancellation** (`src/web/server.ts`, `web/app.js`) - runs
  start in the background, the editor polls progress events, and Cancel aborts the run
  cooperatively. Unfinished steps are recorded as skipped with a reason, never lost.
- **Keyboard access in the canvas** - nodes are focusable and can be selected or linked
  with Enter/Space; Esc cancels a pending link.
- **`tests/web.test.ts`** - six integration tests for the editor server: static assets,
  traversal rejection, background runs with progress and provenance, cancellation of a
  long run, validate/save round-trip, corrupt benchmark reports, and unknown run ids.
- **`tool:pre` / `tool:post` in the engine** (`src/core/engine.ts`, `src/core/policy.ts`) -
  steps can declare a policy-checkable `action` (`{ tool, command, path, content }`); the
  engine emits `tool:pre` before every attempt and `tool:post` with the outcome. A policy
  denial now actually blocks the step during a run (and is never retried). The visual
  builder registers the same guard, and provenance records the tool-call history.
- **Memory context assembly** (`MemoryStore.contextFor`) - `anvil run` exposes relevant
  memories to prompt templates as `{{memory}}` and `anvil agent` prepends them to the
  system prompt; every recalled entry bumps its usage recency.
- **Cooperative SIGINT cancellation for `anvil run`** (`src/core/signals.ts`) - the first
  Ctrl+C lets in-flight steps finish, skips the rest as cancelled and saves a checkpoint;
  a second Ctrl+C exits immediately. Cancelled runs exit with code 130.

### Fixed

- `--resume` now restores the inputs saved with the checkpoint (explicit `--input` flags
  still win) instead of only the completed step outputs.
- Memory search's usage-recency boost could turn a previously-used entry into a match for
  an unrelated query; recency now only ranks entries with real keyword/tag overlap.

- A cancelled run was reported as `SUCCESS`. Run status is now `cancelled`, and
  `anvil run` exits non-zero for failed, partial or cancelled runs.
- DAG edges were offset by the canvas padding and clipped when a node was dragged past
  the viewport; the edge layer now shares the node coordinate space and grows with them.
- Adding a node after deleting one could create a duplicate step id.
- Untrusted run output (step errors, trace text) was injected into the editor as raw HTML.
- Dragging a node rebuilt the entire canvas on every mousemove; only the edges redraw now.
- `--provider openai|ollama` silently ran the mock provider, and an unknown provider
  fell back to mock instead of failing.
- Cost computed from the local pricing table was labelled provider-reported.
- The scheduler could starve the event loop on long runs, delaying cancel and poll
  requests; it now yields periodically.
- A corrupt benchmark report made the editor's benchmark endpoint fail; it is skipped.
- Runs started in the visual builder were never persisted, so they vanished from
  the history panel and `anvil status`. Completed (and cancelled or failed) editor
  runs are now recorded in the same `.anvil/state.json` history as CLI runs.
- Loading a workflow did not sync description/concurrency/budget into the editor form.
- `scripts/verify-package.mjs` failed on a fresh clone because `.anvil/` did not exist.
- `ContextManager.maybeCompact()` returned a `Promise` cast to `CompactionReport | null`, so a
  caller reading `report.tokensSaved` off it got `undefined`. It is now honestly async and
  resolves to the real report (the README example awaits it).
- `EngineEvent.status` was typed as `StepStatus`, but `run:end` carries the overall run status,
  which can be `cancelled`. The new `RunStatus` type is shared by `RunResult` and the event, so
  `tsc --noEmit` is clean.

### Changed

- The visual builder was redesigned as a dense developer-tool UI: consistent spacing and
  type scale, one amber accent, semantic status colors, full hover/focus/disabled/empty/
  loading/error states, a responsive layout, reduced-motion support, and ARIA state on
  tabs and nodes.

## [0.3.0] - 2026-11-21

### Added

- **Hard budget enforcement** (`src/core/budget.ts`) — token and dollar ceilings that
  stop the engine from *starting* new steps once breached, with a remaining-budget
  snapshot. `anvil run --max-cost <usd> --max-tokens <n>`.
- **Prompt templating** (`src/core/prompt.ts`) — `{{var}}`, dot paths, `{{var | fallback}}`
  and required `{{!var}}` placeholders, resolved from run inputs and upstream step
  outputs. Unknown placeholders stay visible rather than silently becoming empty.
- **Response cache** (`src/core/cache.ts`) — content-addressed, TTL-aware, LRU-bounded
  cache with a `CachedProvider` wrapper. `anvil run --cache` reports hit/miss stats.
- **Zero-dependency tracing** (`src/core/trace.ts`) — OpenTelemetry-style spans attached
  to the existing hook runtime. `anvil run --trace` prints a span tree.
- **Jittered retries** (`src/core/retry.ts`) — decorrelated backoff with a cap and a
  `shouldRetry` error filter, so a fleet of workers doesn't retry in lockstep.
- **Detailed workflow validation** (`src/config/validate.ts`) — errors *and* warnings
  with paths, cycle paths, duplicate ids, dangling deps, and unknown fields.
  New command: `anvil validate <workflow.json>` (exit 1 on errors).
- **Eval diff** (`src/eval/diff.ts`) — per-case improved/regressed deltas between two
  saved eval results. New command: `anvil eval-diff before.json after.json`.
- **Eighteen new tests** covering all of the above, including engine integration for
  budget stops, template rendering, and retry vetoes.

### Fixed

- The CLI could not read files written by Windows PowerShell's `>` redirect (UTF-16LE
  with a BOM), so `anvil eval --json > out.json` could not be fed back into
  `anvil eval-diff out.json`. All CLI file reads now auto-detect UTF-8/UTF-16 BOMs.

### Documentation / currency

- Verified against the current Node release schedule: **Node 24 "Krypton" is LTS**,
  Node 26 is the newest LTS, and Node 27 has entered Alpha with an annual release
  cycle. The documented minimum remains Node 24 (the version actually verified).
- `everything-claude-code` is at 6,723 GitHub stars but its last push was January 2026
  — the comparison in the README remains accurate: a large static library, not a runtime.

## [0.2.0] - 2026-10-20

### Added

- **npm package** — published as `@shivang-jindal/anvil`. Node blocks type stripping inside
  `node_modules`, so the package ships the same TypeScript source as the repository and
  registers a loader hook (`bin/loader.js`) that strips types at load time. No build step,
  no compiler, no dependencies. `tests/packaging.test.ts` verifies every module still
  loads through that loader.
- **`anvil init` now scaffolds a complete project** — configs, an example workflow, an eval
  dataset, a `anvil.config.json` gate, and a sample session log — so `run`, `eval`, `ci`,
  and `learn` all work immediately after init.
- **Hook runtime** (`src/core/hooks.ts`) — 14 lifecycle phases; handlers can observe
  events or veto a step.
- **Config-driven hooks** (`src/core/hookconfig.ts`) — shell commands in
  `configs/hooks/*.json`, wired to the run via `ANVIL_*` environment variables.
- **Policy engine** (`src/core/policy.ts`) — enforceable guardrails with `deny` and
  `require-approval` effects, seven safe defaults, and integration with the hook
  runtime as a `tool:pre` guard.
- **Persistent memory** (`src/core/memory.ts`) — typed entries with keyword and tag
  retrieval plus usage-recency scoring.
- **Rate limiting and circuit breaking** (`src/core/ratelimit.ts`) — token bucket and
  circuit breaker with half-open probing; both accept an injectable clock.
- **Checkpoint and resume** (`src/core/checkpoint.ts`) — save a run's completed steps
  and resume without redoing them.
- **Saga compensation** (`src/orchestration/saga.ts`) — reverse-order rollback of
  completed steps when a later step fails.
- **DAG analysis and rendering** (`src/orchestration/graph.ts`) — levels, critical
  path, max parallelism, Mermaid and ASCII output.
- **A/B comparison with bootstrap significance** (`src/eval/compare.ts`).
- **Six new graders** — `contains-all`, `not-contains`, `similarity` (Levenshtein),
  `json-valid`, `json-path`, `schema`.
- **Pattern clustering** (`src/learning/cluster.ts`) — groups near-duplicate
  corrections so one skill proposal covers a family of them.
- **Six new CLI commands** — `graph`, `policy`, `memory`, `checkpoint`, `hooks`,
  `compare` — plus `--checkpoint` and `--resume` on `anvil run`.
- **Expanded config library** — 18 agents, 12 skills, 13 commands, 9 rules.
- **Agent system-prompt injection** — a step that names an `agent` now runs with that
  agent's instructions.

### Fixed

- `runEval` reported `costUsd` as a hardcoded `0`; it now aggregates the cost the
  runner reports.
- The `mode` option was accepted but had no effect; `checkpoint` now reports without
  persisting and `continuous` persists and tracks regressions.
- The `test-command` grader used POSIX single-quote escaping, which breaks on
  Windows. Output and expected are now passed as `ANVIL_OUTPUT` / `ANVIL_EXPECTED`
  environment variables.
- `makeProvider` did not read `OPENAI_BASE_URL`, despite the documentation claiming it did.
- `anvil run` named agents in workflows but never used their instructions.
- `CheckpointStore` read `stepId` from a `StepResult`, which has no such field, so no
  checkpoint was ever recorded; `remove()` also did not delete the file.
- JSON parsing failed on files with a UTF-8 BOM, which Windows tools write by default.
- Config-driven hook output was captured but never printed, so hooks ran silently.

### Changed

- The documented minimum Node version is now **24.0.0** — the version this project is
  actually verified against, rather than an untested lower bound.
- README examples are now executed as tests (`tests/readme.test.ts`).

## [0.1.0] - 2026-10-20

### Added

- Workflow engine with DAG dependencies, bounded parallelism, retries with backoff,
  timeouts, conditional skips, and branch routing.
- `ContextManager` with token and cost metering and automatic compaction.
- Provider abstraction with Anthropic, OpenAI, Ollama, and a deterministic mock.
- Eval harness with pass@k, pluggable graders, and regression detection.
- Bounded fan-out, git worktree orchestration, and cheap-model-first cascade.
- Self-improving loop: session-log parsing, pattern extraction, and versioned skill
  proposals behind a human approval gate.
- `anvil` CLI: `init`, `run`, `eval`, `agent`, `skill`, `learn`, `ci`, `config`, `status`.
- Atomic JSON state store under `.anvil/`.
