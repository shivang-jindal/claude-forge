# Migration: Claude Forge to Anvil

Anvil is the neutral product name for the provider-independent orchestration project formerly called Claude Forge. The current package is `@shivang-jindal/anvil`, the executable is `anvil`, the configuration file is `anvil.config.json`, and local runtime state is stored in `.anvil/`.

## Before you migrate

1. Make a backup or commit your current project changes.
2. Keep API keys in your existing environment or secret manager. Do not copy them into workflow JSON or the repository.
3. Record your Node version. The current minimum is Node 24.
4. Review the current security boundaries in [ARCHITECTURE.md](./ARCHITECTURE.md).

## Rename an existing checkout

The rename helper rewrites tracked text references and package metadata. Review its changes before committing:

```bash
node scripts/rename.ts anvil --pkg @yourhandle/anvil --bin anvil --owner yourhandle --dir .anvil
git diff
```

For this maintained checkout, the intended identity is `@shivang-jindal/anvil`, repository `shivang-jindal/anvil`, and CLI `anvil`. The helper does not migrate old run state or guarantee that every external reference has changed; review search results and release settings manually.

## Configuration and state

- Rename a legacy `forge.config.json` to `anvil.config.json`. Keep a copy of the original until the new config passes validation.
- Existing workflow JSON is intended to stay CLI-executable. Validate each workflow, then run it with the mock provider before using a paid provider.
- Agent, skill, hook and rule files can remain under `configs/` if their frontmatter and hook phases still match the current parser.
- Local `.forge/` history is not automatically converted to `.anvil/`. Keep it as an archive; do not rename it and assume the stored formats are compatible.
- Checkpoints are versioned and workflow-hash-bound. A checkpoint from a changed workflow is rejected rather than silently resumed.
- Benchmark reports are historical records. Re-run a dataset to create an Anvil baseline; do not compare old reports unless their schema and dataset hash are compatible.

## Install and check

From a clone:

```bash
node src/cli.ts validate workflows/example-feature.json
node src/cli.ts ci
```

For the scoped package:

```bash
npm install -g @shivang-jindal/anvil
anvil --help
```

The package uses Node's type loader for the shipped TypeScript. If your environment cannot use Node 24+, use the source only after adapting and verifying the runtime; that configuration is not supported by this release.