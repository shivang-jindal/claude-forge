#!/usr/bin/env node
/**
 * Consumer-installation verification.
 *
 * Packs, installs into a clean temp project, runs the documented CLI
 * commands, and checks the published manifest. Nothing is simulated.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, existsSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Invoke npm's JS entry point with node directly. A .cmd shim would need a
// shell, and shell quoting breaks paths with spaces (this project lives under
// "Shivang Jindal Files -- VibeCode").
const NPM_CLI = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
const npmRun = (args, cwd, env) => run(process.execPath, [NPM_CLI, ...args], cwd, env);
const results = [];

function run(cmd, args, cwd, env = {}) {
  return spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, ...env },
    // .cmd shims need a shell; direct executables must NOT use one because
    // paths containing spaces would be split into separate arguments.
    shell: cmd.endsWith(".cmd"),
  });
}

function check(step, ok, detail) {
  results.push({ step, ok, detail });
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${step}${detail ? ` — ${detail}` : ""}`);
}

function main() {
  console.log("\n== anvil package verification ==\n");

  // 1. Source tree is green.
  const testFiles = readdirSync(join(ROOT, "tests")).filter((f) => f.endsWith(".test.ts")).map((f) => join("tests", f));
  const tests = run(process.execPath, ["--test", ...testFiles], ROOT);
  const passCount = (tests.stdout.match(/ℹ pass (\d+)/) ?? [])[1] ?? "?";
  const testDetail = tests.status === 0 ? `${passCount} passed` : `exit ${tests.status}; ${(tests.stderr || tests.stdout).slice(-1000)}`;
  check("unit tests", tests.status === 0, testDetail);

  // 2. Pack.
  const pack = npmRun(["pack", "--json"], ROOT);
  if (pack.status !== 0) {
    check("npm pack", false, (pack.stderr || "").slice(-200));
    return finish();
  }
  const start = pack.stdout.indexOf("[");
  const pkgs = start >= 0 ? JSON.parse(pack.stdout.slice(start)) : [];
  const tarball = pkgs[0]?.filename;
  check("npm pack", !!tarball, tarball);
  if (!tarball) return finish();

  // 3. Verify the tarball manifest before installing.
  const scratch = mkdtempSync(join(process.env.ANVIL_SCRATCH || tmpdir(), "anvil-verify-"));
  spawnSync("tar", ["-xzf", join(ROOT, tarball), "-C", scratch], { stdio: "ignore" });
  const dirs = readdirSync(scratch);
  const pkgDir = join(scratch, dirs.find((d) => existsSync(join(scratch, d, "package.json"))) ?? "package");
  const manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
  const binValues = Object.values(manifest.bin ?? {});
  check("published bin points at JS bootstrap",
    binValues.length > 0 && binValues.every((v) => String(v).endsWith(".js")),
    JSON.stringify(manifest.bin));
  check("published files include src, bin, configs, web",
    ["src/", "bin/", "configs/", "web/"].every((d) => (manifest.files ?? []).includes(d)));

  // 4. Clean consumer install.
  const project = join(scratch, "consumer");
  mkdirSync(project, { recursive: true });
  const init = npmRun(["init", "-y"], project);
  check("npm init", init.status === 0);
  const install = npmRun(["install", join(ROOT, tarball), "--no-audit", "--no-fund"], project);
  check("clean install", install.status === 0, (install.stderr || "").slice(-120));

  // Invoke the installed JS entry point directly with node. Going through a
  // .cmd shim would break on paths containing spaces on Windows.
  const installedPkg = join(project, "node_modules", ...manifest.name.split("/"));
  const entry = join(installedPkg, Object.values(manifest.bin)[0]);
  check("installed entry point exists", existsSync(entry), entry);
  const cli = (args, cwd) => run(process.execPath, [entry, ...args], cwd);

  // 5. Execute every offline-safe documented example from the installed package.
  const examples = [
    ["--help", ["--help"], false],
    ["config list", ["config", "list"], false],
    ["policy list", ["policy", "list"], false],
    ["policy check", ["policy", "check", "--command", "npm test"], false],
    ["hooks list", ["hooks", "list"], false],
    ["status", ["status"], false],
    ["init", ["init", "demo"], false],
    ["run", ["run", "workflows/example-feature.json"], true],
    ["validate", ["validate", "workflows/example-feature.json"], true],
    ["eval", ["eval", "evals/feature.dataset.json", "--trials", "1"], true],
    ["benchmark", ["benchmark", "evals/feature.dataset.json", "--trials", "1"], true],
    ["graph", ["graph", "workflows/example-feature.json"], true],
    ["compare", ["compare", "evals/feature.dataset.json", "--agent-a", "planner", "--agent-b", "implementer", "--trials", "1"], true],
    ["review list", ["review", "list"], true],
    ["permissions list", ["permissions", "list"], true],
    ["checkpoint list", ["checkpoint", "list"], true],
    ["skill list", ["skill", "list"], true],
    ["ci", ["ci"], true],
  ];
  const demo = join(project, "demo");
  for (const [name, args, inDemo] of examples) {
    const cwd = inDemo && existsSync(demo) ? demo : project;
    const r = cli(args, cwd);
    check(`example: ${name}`, r.status === 0, r.status !== 0 ? (r.stderr || r.stdout || "").slice(-120) : undefined);
  }

  const saved = join(demo, "workflows", "example-feature.json");
  check("scaffold is CLI-executable", existsSync(saved));

  // Keep a copy of the verified report next to the project.
  const report = {
    at: new Date().toISOString(),
    package: `${manifest.name}@${manifest.version}`,
    checks: results.length,
    failed: results.filter((r) => !r.ok).length,
    results,
  };
  mkdirSync(join(ROOT, ".anvil"), { recursive: true });
  writeFileSync(join(ROOT, ".anvil", "package-verification.json"), JSON.stringify(report, null, 2) + "\n", "utf8");

  rmSync(join(ROOT, tarball), { force: true });
  rmSync(scratch, { recursive: true, force: true });
  finish();
}

function finish() {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) {
    console.log("\nFailures:");
    for (const f of failed) console.log(`  - ${f.step}${f.detail ? `: ${f.detail}` : ""}`);
    process.exit(1);
  }
  console.log("Package verification PASSED\n");
}

main();
