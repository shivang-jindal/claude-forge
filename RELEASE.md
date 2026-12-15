# Release report

**Prepared:** 2026-12-05 · **last re-verified:** 2026-12-15  
**Project:** Anvil 0.3.0  
**Package identity:** `@shivang-jindal/anvil`  
**CLI:** `anvil`

## Delivered in this checkout

The current source includes a provider interface with mock, Anthropic, OpenAI and Ollama adapters; DAG scheduling; bounded concurrency; retries and per-step timeouts; cancellation; explicit checkpoints; provenance and hashes; evaluation and benchmark reports; human review commands; policy/permission helpers; secret redaction; a loopback visual editor; and a zero-dependency npm package bootstrap.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the component map and the boundaries that remain.

## Verification record

On 2026-12-15, after the review fixes below, `node src/cli.ts ci` passed all 146 tests and all three offline eval gates. The evals used the mock provider. `node scripts/verify-package.mjs` passed 26/26 checks: source tests, `npm pack`, clean local consumer install, and all documented offline-safe CLI examples. The generated report is stored in ignored runtime state at `.anvil/package-verification.json`. Test temp files and npm cache were redirected to E: for these runs.

The separate `BENCHMARKS.md` records an offline mock benchmark: 20/20 mock trials passed. That checks the deterministic harness path, not model quality. Its zero dollar cost is explicitly marked as an estimate. No paid-provider benchmark is recorded.

The working tree already contained a broad Anvil conversion with local changes when this continuation began. Those changes have been preserved. Earlier continuation work fixed the package-name mismatch in documentation and release text, added `.anvil/` to `.gitignore`, and wrote the architecture, migration, and release documents.

### Review fixes on 2026-12-09

- CLI provider selection: `--provider openai|ollama` silently used the mock; an unknown provider also fell back to mock. Both now fail loudly, so a typo can no longer produce fake "real provider" results.
- Cost labelling: the adapters compute cost from a local pricing table, but output said "provider-reported". It is now labelled as an estimate in the CLI, benchmark report, web UI and docs.
- Visual builder: added the missing action that starts a dependency link, with cycle and duplicate checks; loading a workflow now syncs its description/concurrency/token budget into the editor, so Save no longer overwrites them with stale defaults; drag no longer triggers an accidental link.
- Secret redaction extended to model output, hook failure details, checkpoint output, review output and trace output printed by the CLI.
- Package verifier now creates `.anvil/` before writing its report (needed on a fresh clone).
- Permission decisions under `default: allow` no longer combine `allowed: true` with `needsApproval: true`.
- Checkpoint hashes use the same canonical function for name-only and full-workflow saves.
- Benchmark dataset hashes use SHA-256; dataset input now rejects non-array JSON.
- Documentation: the new audit/benchmark/UI/permission commands are now in the README, and the published package includes the architecture, benchmark, migration and release docs.

### Review fixes on 2026-12-15

- Visual builder: run progress and cancellation are now real. Runs start in the background, the editor polls progress events, and Cancel aborts the run cooperatively. The run status is reported honestly as `cancelled`.
- Visual builder: edges now share the node coordinate space (they were offset by the canvas padding and clipped outside the viewport); adding a node after a delete can no longer create a duplicate id; untrusted run output is escaped before display; dragging no longer rebuilds the whole canvas on every frame; nodes are keyboard-operable.
- Engine: a cancelled run was reported as `SUCCESS`. Run status is now `cancelled`, and the CLI exits non-zero for failed, partial or cancelled runs.
- Engine: the scheduler now yields to the event loop periodically, so long runs cannot starve timers, sockets, the abort signal, or the UI's poll/cancel requests.
- Web server: corrupt benchmark reports are skipped instead of failing the endpoint; background run records are bounded and pruned; the server is testable on an ephemeral port with an explicit project root.
- New `tests/web.test.ts` (6 tests) covers the editor endpoints, background runs, cancellation, save/validate, traversal rejection and corrupt-report handling.

## Release gates still requiring account or environment access

- The prior chat reports that pushing was blocked by GitHub email verification. That external account step is still unresolved here.
- npm publication needs a valid maintainer login and the required one-time verification or configured trusted publishing. It has not been attempted.
- The GitHub Actions release workflow has not been exercised from a version-matching tag.
- Provider-specific benchmarks require the user's own credentials and incur provider usage costs. None were available for this report.
- Review the workflow and trusted-publishing settings in GitHub after account and repository access is ready.

## Known gaps against the original phase brief

- There is no operating-system process sandbox for custom executors, hooks, or shell graders.
- Checkpoint recovery is opt-in and does not provide exactly-once semantics for side effects.
- The visual editor keeps in-flight run records in server memory: restarting the server forgets them (completed runs are still in `.anvil/state.json`). Cancellation is cooperative, so a step that is already executing finishes before the run stops.
- Permission decisions are not a general OS-enforced capability boundary.

These are listed so the release status does not describe planned or partial behavior as a completed guarantee.