# Architecture

## Product boundary

Anvil is a provider-independent workflow engine with a bundled library of agent and skill configuration. Provider adapters implement the shared `LLMProvider` interface; the workflow, evaluation, policy, and storage code depend on that interface rather than provider SDK packages. The package currently has no runtime dependencies and expects Node 24 or newer.

## Runtime path

1. The CLI loads and validates a JSON workflow and its input values.
2. The engine checks the dependency graph, starts eligible steps up to the configured concurrency, and provides prerequisite outputs to each step.
3. A step can call the selected provider or a custom executor. Retries, timeout handling, cancellation, conditional skips, budgets, hooks, and trace events run around step execution. Before each attempt the engine emits `tool:pre` with the step's declared action (`action`, or `exec`/`llm` by default), so the policy guard or any hook can veto it; `tool:post` reports the outcome.
4. The result includes per-step status, attempts, duration, token counts, and provider cost when supplied by the adapter.
5. Optional checkpoint and provenance records support resuming and auditing. Workflow and input/output hashes are derived from content. `anvil run` installs a SIGINT handler: the first Ctrl+C aborts the run cooperatively (in-flight steps finish, the rest are skipped as cancelled) and a checkpoint is saved; a second Ctrl+C exits immediately.

The scheduler uses dependency edges and bounded parallelism. Workflow validation detects duplicate IDs, missing dependencies, and cycles. Checkpoints are written atomically and are accepted only when their schema and workflow hash match. Resume skips successful steps recorded in a compatible checkpoint and restores the inputs saved with it (explicit CLI inputs still win).

## Main components

| Area | Location | Responsibility |
|---|---|---|
| CLI | `src/cli.ts` | Commands, provider selection, config loading, budgets, checkpoints and reports |
| Engine | `src/core/engine.ts` | DAG execution, retries, timeout, cancellation, hooks and result aggregation |
| Providers | `src/core/llm.ts` | Anthropic, OpenAI, Ollama and deterministic mock adapters |
| State | `src/core/store.ts`, `src/core/checkpoint.ts` | Local run summaries and versioned workflow checkpoints |
| Provenance | `src/core/provenance.ts` | Run metadata, hashes, reported usage/cost, duration and tool-call records |
| Evaluation | `src/eval/` | Dataset graders, benchmark reports, comparisons and review queue |
| Guardrails | `src/core/policy.ts`, `src/core/permissions.ts` | Rule checks and explicit permission decisions |
| Web editor | `src/web/`, `web/` | Local workflow editing, validation and execution interface |
| Config library | `configs/` | Agents, skills, commands, hooks and rules shipped with the project |

## Data and cost

Run state lives in `.anvil/` in the working project and is excluded from version control. Benchmark reports include the dataset hash and mark estimated costs. The mock provider is deterministic for offline checks and does not measure model quality. Real provider cost is only as accurate as the usage and pricing information returned or configured by the adapter; local token estimates are not provider billing records.

## Security and operational limits

- The visual editor binds to loopback (`127.0.0.1`) and only saves workflow JSON under `workflows/`.
- Secret redaction is applied by the logger and hook output paths. It cannot guarantee detection of every secret format or remove secrets from arbitrary files, provider requests, or user-defined executors.
- Policy checks and the permissions API provide deny/approval decisions, but this is not an operating-system sandbox. Hooks, custom executors, and test-command graders run with the current user's permissions. Approval-gated operations are blocked when no approval path is provided.
- Worktree helpers create and clean Git worktrees, but they do not isolate CPU, memory, network access, or credentials.
- Checkpointing is explicit for successful runs; a cancelled `anvil run` saves one automatically. A process crash between steps can leave a run incomplete; users must resume from a compatible saved checkpoint. The engine does not promise exactly-once execution for external side effects. Cancellation is cooperative: a step that ignores its abort signal runs to completion, and a second Ctrl+C force-exits. A step's `timeoutMs` deadline is exposed to executors as `ctx.signal` and forwarded to provider HTTP calls, but a custom executor that ignores the signal can still keep running after the step is reported as timed out.
- The editor starts runs in the background and polls their progress events; it can cancel a run cooperatively. In-flight run records are in-memory: restarting the server forgets them (finished runs are persisted to `.anvil/state.json`), and cancellation stops the run between steps, not inside one.
- Provider calls and any network transfer depend on the configured adapter and user credentials. Mock mode is offline.

These limits are part of the current release status; see [RELEASE.md](./RELEASE.md).