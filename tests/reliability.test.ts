import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";

import { Engine } from "../src/core/engine.ts";
import { CheckpointStore, validateCheckpoint, hashWorkflow } from "../src/core/checkpoint.ts";
import {
  ProvenanceCollector, sha256, hashStepConfig, classifyFailure, PROVENANCE_VERSION,
} from "../src/core/provenance.ts";
import { abortableSleep, assertNotAborted, CancelledError } from "../src/core/cancel.ts";
import { installSigintCancel } from "../src/core/signals.ts";
import { runBenchmark, compareBenchmarks, formatBenchmark } from "../src/eval/benchmark.ts";
import { Permissions } from "../src/core/permissions.ts";
import { redactSecrets, redactObject, hasSecrets } from "../src/core/redact.ts";
import { MockProvider } from "../src/core/llm.ts";

// ------------------------------------------------------------ cancellation ----

test("cancel: abortableSleep resolves early and assertNotAborted throws", async () => {
  const c = new AbortController();
  let settled = false;
  const p = abortableSleep(10_000, c.signal).then(() => { settled = true; }, (e) => { if (e instanceof CancelledError) settled = true; });
  c.abort();
  await p;
  assert.equal(settled, true);
  assert.throws(() => assertNotAborted(c.signal), /cancelled/);
});

test("signals: first SIGINT cancels cooperatively, second forces exit, dispose unregisters", () => {
  const target = new EventEmitter();
  const controller = new AbortController();
  const notices: string[] = [];
  let forced = 0;
  const handle = installSigintCancel(controller, {
    target,
    write: (t) => notices.push(t),
    onForce: () => {
      forced += 1;
    },
  });

  target.emit("SIGINT");
  assert.equal(controller.signal.aborted, true);
  assert.equal(controller.signal.reason, "SIGINT");
  assert.equal(handle.count, 1);
  assert.match(notices.join(""), /cancel requested/);
  assert.equal(forced, 0, "one SIGINT must not kill a run that can still finish");

  target.emit("SIGINT");
  assert.equal(forced, 1);

  handle.dispose();
  target.emit("SIGINT");
  assert.equal(forced, 1);
  assert.equal(handle.count, 2);
});

test("cancel: engine records cancelled steps as skipped, never silently dropped", async () => {
  const controller = new AbortController();
  const res = await new Engine({ signal: controller.signal }).run({
    name: "cancel",
    steps: [
      { id: "a", run: () => { controller.abort(); return "done"; } },
      { id: "b", needs: ["a"], run: () => "should not run" },
      { id: "c", needs: ["b"], run: () => "should not run" },
    ],
  });
  assert.equal(res.steps[0].status, "success");
  assert.equal(res.steps[1].status, "skipped");
  assert.equal(res.steps[2].status, "skipped");
  assert.match(res.steps[1].error ?? "", /cancel/);
  assert.equal(res.steps[1].output, "");
  // A cancelled run must never be reported as a success.
  assert.equal(res.status, "cancelled");
});

test("cancel: abort during retry backoff marks the step skipped", async () => {
  const controller = new AbortController();
  const provider = {
    name: "flaky",
    async complete(): Promise<never> {
      controller.abort();
      throw new Error("provider down");
    },
  };
  const res = await new Engine({ provider, signal: controller.signal }).run({
    name: "retry-cancel",
    steps: [{ id: "s", prompt: "x", retries: 2, retryPolicy: { baseMs: 5000, jitter: 0 } }],
  });
  assert.equal(res.steps[0].status, "skipped");
  assert.match(res.steps[0].error ?? "", /cancel/);
  assert.equal(res.status, "cancelled");
});

// ------------------------------------------------------------ checkpoints ----

test("checkpoint: atomic save, schema validation, and workflow hash guard", () => {
  const dir = mkdtempSync(join(tmpdir(), "anvil-cp2-"));
  const store = new CheckpointStore(dir);
  const wf = { name: "wf", steps: [{ id: "a", prompt: "do it" }] };
  const cp = store.save(wf, {}, [{
    id: "a", status: "success", output: "done", attempts: 1, durationMs: 1,
  }]);

  assert.equal(cp.version, PROVENANCE_VERSION);
  assert.equal(cp.workflowHash, hashWorkflow(wf));
  assert.equal(validateCheckpoint(cp), true);
  assert.equal(validateCheckpoint({ ...cp, version: 99 }), false);
  assert.equal(validateCheckpoint({ ...cp, workflowHash: "short" }), false);
  assert.equal(validateCheckpoint({ ...cp, completed: { a: { id: "wrong", status: "success", output: "" } } }), false);

  // No leftover temp files — the write was atomic.
  assert.equal(readdirSync(dir).filter((f) => f.endsWith(".tmp")).length, 0);

  // A different workflow definition must not match the checkpoint.
  assert.equal(store.latestFor("wf", hashWorkflow({ name: "wf", steps: [{ id: "a", prompt: "OTHER" }] })), undefined);
  assert.ok(store.latestFor("wf", hashWorkflow(wf)));
});

test("checkpoint: corrupt files are ignored rather than trusted", () => {
  const dir = mkdtempSync(join(tmpdir(), "anvil-cp3-"));
  writeFileSync(join(dir, "broken.json"), "{ not json");
  writeFileSync(join(dir, "empty.json"), "{}");
  const store = new CheckpointStore(dir);
  assert.equal(store.list().length, 0);
});

// ------------------------------------------------------------- provenance ----

test("provenance: records real hashes, provider metadata and estimated cost flag", async () => {
  const p = new ProvenanceCollector();
  const wf = { name: "prov", steps: [{ id: "a", prompt: "add 2 and 3" }] };
  await new Engine({ provider: new MockProvider(), provenance: p }).run(wf);
  const record = p.get()!;

  assert.equal(record.schemaVersion, PROVENANCE_VERSION);
  assert.match(record.runId, /^run-/);
  assert.equal(record.workflow.name, "prov");
  assert.equal(record.workflow.hash, hashWorkflow(wf));
  assert.equal(record.provider.name, "mock");
  assert.equal(record.totals.costIsEstimate, true);
  assert.equal(record.totals.costUsd, 0); // mock reports 0 — not fabricated
  assert.equal(record.status, "success");
  assert.equal(record.steps.length, 1);
  assert.equal(record.steps[0].promptHash.length, 64);
  assert.equal(record.steps[0].outputHash, sha256("Result: 5"));
  assert.equal(record.steps[0].inputHash, sha256({}));
  assert.equal(record.steps[0].failureClass, "none");
  assert.ok(record.finishedAt);
});

test("provenance: failure classification is explicit, not guessed", () => {
  assert.equal(classifyFailure({ id: "x", status: "success", output: "", attempts: 1, durationMs: 0 }), "none");
  assert.equal(classifyFailure({ id: "x", status: "timeout", output: "", attempts: 1, durationMs: 0 }), "timeout");
  assert.equal(classifyFailure({ id: "x", status: "skipped", output: "", attempts: 1, durationMs: 0, error: "cancelled" }), "cancelled");
  assert.equal(classifyFailure({ id: "x", status: "failed", output: "", attempts: 1, durationMs: 0, error: "budget exceeded" }), "budget-exceeded");
  assert.equal(classifyFailure({ id: "x", status: "failed", output: "", attempts: 1, durationMs: 0, error: "policy denied" }), "policy-denied");
  assert.equal(classifyFailure({ id: "x", status: "failed", output: "", attempts: 1, durationMs: 0, error: "401 unauthorized" }), "provider-error");
});

test("provenance: config hashes are stable and ignore function bodies", () => {
  const a = hashStepConfig({ id: "a", prompt: "x", retries: 1 });
  const b = hashStepConfig({ id: "a", prompt: "x", retries: 1 });
  const c = hashStepConfig({ id: "a", prompt: "y", retries: 1 });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(hashStepConfig({ id: "a", prompt: () => "a" }), hashStepConfig({ id: "a", prompt: () => "b" }));
});

// --------------------------------------------------------------- security ----

test("permissions: default deny, explicit grants, and approval gates", () => {
  const p = Permissions.safeDefaults();
  const denied = p.check({ tool: "bash", action: "exec" });
  assert.equal(denied.allowed, false);
  assert.equal(denied.needsApproval, true);
  assert.match(denied.reason, /approval/);

  assert.equal(p.check({ tool: "fs", action: "read", resource: "./src/a.ts" }).allowed, true);
  assert.equal(p.check({ tool: "fs", action: "write", resource: "./x" }).allowed, false);
  assert.equal(p.check({ tool: "provider", action: "complete" }).allowed, true);
  assert.equal(p.check({ tool: "unknown", action: "x" }).allowed, false);

  const req = { tool: "bash", action: "exec" };
  p.approve(req);
  assert.equal(p.check(req).allowed, true);

  const open = new Permissions({ default: "allow" });
  assert.equal(open.check({ tool: "anything", action: "x" }).allowed, true);
});

test("redaction: credentials are removed from text and structured data", () => {
  const sample = [
    "key=sk-ant-abcdefghijklmnopqrstuvwxyz1234",
    "AWS AKIAIOSFODNN7EXAMPLE",
    "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghij",
    "password: hunter2secret",
  ].join("\n");
  const r = redactSecrets(sample);
  assert.ok(r.matched.length >= 4);
  assert.ok(!r.text.includes("sk-ant-abcdefghijklmnopqrstuvwxyz1234"));
  assert.ok(!r.text.includes("AKIAIOSFODNN7EXAMPLE"));
  assert.ok(r.text.includes("[REDACTED:"));
  assert.equal(hasSecrets("nothing to hide here"), false);

  const obj = redactObject({ nested: { command: "curl -H 'Authorization: Bearer abcdefghijklmnop'" } });
  assert.equal(obj.matched.length, 1);
  assert.ok(!JSON.stringify(obj.value).includes("abcdefghijklmnop"));
});

// -------------------------------------------------------------- benchmark ----

test("benchmark: reports pass rate, latency and labelled estimated cost", async () => {
  let now = 0;
  const report = await runBenchmark({
    dataset: [
      { id: "a", input: "1", expected: "1" },
      { id: "b", input: "2", expected: "2" },
    ],
    run: (input) => ({
      text: input,
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0,
      costIsEstimate: true,
    }),
    trials: 2,
    label: "mock",
    now: () => { now += 5; return now; },
  });
  assert.equal(report.passAt1, 1);
  assert.equal(report.totalInputTokens, 40);
  assert.equal(report.costIsEstimate, true);
  assert.equal(report.costUsd, 0);
  assert.match(formatBenchmark(report), /ESTIMATE/);
  assert.equal(report.reviewQueue.length, 0);
});

test("benchmark: flaky cases enter the human review queue", async () => {
  let n = 0;
  const report = await runBenchmark({
    dataset: [{ id: "flaky", input: "x", expected: "yes" }],
    run: () => ({ text: n++ === 0 ? "yes" : "no" }),
    trials: 4,
  });
  assert.equal(report.cases[0].passRate, 0.25);
  assert.equal(report.cases[0].needsReview, true);
  assert.equal(report.reviewQueue.length, 1);
  assert.match(report.reviewQueue[0].reason, /1\/4/);
});

test("benchmark: comparison reports regressions and deltas", async () => {
  const before = await runBenchmark({
    dataset: [{ id: "a", input: "x", expected: "x" }],
    run: () => ({ text: "x" }),
    label: "v1",
  });
  const after = await runBenchmark({
    dataset: [{ id: "a", input: "x", expected: "x" }],
    run: () => ({ text: "wrong" }),
    label: "v2",
  });
  const cmp = compareBenchmarks(before, after);
  assert.equal(cmp.before, "v1");
  assert.equal(cmp.after, "v2");
  assert.equal(cmp.passDelta, -1);
  assert.deepEqual(cmp.regressed, ["a"]);
  assert.deepEqual(cmp.improved, []);
});

test("provenance: tool calls are collected in order via the collector", () => {
  const p = new ProvenanceCollector();
  assert.equal(p.get(), undefined); // before begin
  p.begin({ runId: "r", wf: { name: "w", steps: [] }, workflowHash: "h", provider: "mock", model: "m", inputs: {} });
  p.addToolCall({ tool: "bash", at: "t1", ok: true });
  p.addToolCall({ tool: "bash", at: "t2", ok: false, detail: "exit 1" });
  assert.equal(p.get()?.toolCalls.length, 2);
  assert.equal(p.get()?.toolCalls[1].ok, false);
});
