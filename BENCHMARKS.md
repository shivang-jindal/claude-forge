# Benchmark results

**Date:** 2026-12-09 (re-run) · **Build:** anvil 0.3.0 · **Node:** v24.20.0 (LTS) · **OS:** Windows_NT 10.0.26300

## How to reproduce

```bash
node src/cli.ts benchmark evals/feature.dataset.json --trials 5
node src/cli.ts benchmark evals/feature.dataset.json --trials 5 \
  --label baseline --compare .anvil/benchmarks/<baseline>.json
```

The runner records a `BenchmarkReport` per run under `.anvil/benchmarks/`.
Datasets are checked in; reports contain the dataset hash so a result can be
tied to the exact inputs that produced it.

## Measured results — deterministic mock provider

| Case | Trials | Passed | pass@1 | Avg latency |
|---|---:|---:|---:|---:|
| `add-basic` | 5 | 5 | 1.000 | ~0 ms |
| `add-negative` | 5 | 5 | 1.000 | ~0 ms |
| `add-many` | 5 | 5 | 1.000 | ~0 ms |
| `add-zero` | 5 | 5 | 1.000 | ~1 ms |
| **aggregate** | **20** | **20** | **1.000** | **< 1 ms** |

Tokens: 80 input / 60 output across all 20 trials.
Cost: **$0.0000 — ESTIMATE**, not a measured price. The mock reports no monetary
cost; the report labels `costIsEstimate: true` and the CLI prints
`(ESTIMATE — not a billed amount)`. **No dollar figure is invented.**

### What this result means

It proves the **harness works**: dataset loading, fan-out over trials, grader
application, pass-rate aggregation, token accounting, provenance hashing, and
the human-review queue. It is **not** a claim about model quality — the mock
derives its output from the input, so a perfect score is expected.

## Human review queue

No cases were flagged: no case had a pass rate strictly between 0 and 1. The
review path is exercised by tests with a deliberately flaky runner (1/4 passes
→ 1 pending item with reason `inconsistent: 1/4 trials passed`), and items are
decided with `anvil review approve|reject <caseId>`.

## Real-provider results

No benchmark was run against Anthropic, OpenAI or Ollama for this release —
there was no API credential available in the environment, and fabricating one
would violate the brief.

When you run with `--provider anthropic` (or `openai`/`ollama`), token usage
comes from the provider, but the dollar figure is computed locally from the
pricing table in `src/core/tokens.ts`. It is therefore still labelled
`costIsEstimate: true` and printed as `(ESTIMATE — not a billed amount)`. The
APIs do not return a billed total, so claiming a "provider-reported" price
would be inaccurate. Only an adapter that receives real billing data could set
the flag to `false`.

To produce a real provider benchmark:

```bash
export ANTHROPIC_API_KEY=...
node src/cli.ts benchmark evals/feature.dataset.json \
  --provider anthropic --agent planner --trials 5 --label claude-sonnet
```

## Regression comparison

`anvil benchmark --compare <earlier-report.json>` reports `passDelta`,
`latencyDeltaMs`, `costDelta`, and exact `improved`/`regressed` case ids, and
exits 1 if any case regressed. It is designed to gate a prompt or model change.

## Verification of the runner itself

`tests/reliability.test.ts` covers: pass-rate aggregation, labelled estimated
cost, latency measurement with an injected clock, flaky-case review queueing,
and comparison deltas. These tests use injected runners, so they are fully
reproducible offline.
