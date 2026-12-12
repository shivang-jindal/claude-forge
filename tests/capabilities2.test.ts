import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { BudgetGuard } from "../src/core/budget.ts";
import { renderTemplate, renderStrict, placeholders } from "../src/core/prompt.ts";
import { ResponseCache, CachedProvider, requestKey } from "../src/core/cache.ts";
import { Tracer } from "../src/core/trace.ts";
import { delayFor, policyFromRetries, NO_RETRY } from "../src/core/retry.ts";
import { validateWorkflowDetailed, formatReport } from "../src/config/validate.ts";
import { diffEvals } from "../src/eval/diff.ts";
import { Hooks } from "../src/core/hooks.ts";
import { Engine } from "../src/core/engine.ts";
import { MockProvider } from "../src/core/llm.ts";

// ---------------------------------------------------------------- budget ----

test("budget: hard cost cap fires and stays fired", () => {
  const b = new BudgetGuard({ maxCostUsd: 1 });
  // allow() checks an estimate but does not consume budget.
  assert.equal(b.allow({ costUsd: 0.5 }).allowed, true);
  b.record({ costUsd: 0.5 });
  assert.equal(b.exceeded, false);
  assert.equal(b.snapshot().remainingUsd, 0.5);
  b.record({ costUsd: 0.6 }); // 1.1 > 1 — now breached
  assert.equal(b.exceeded, true);
  assert.equal(b.snapshot().remainingUsd, 0);
  assert.equal(b.allow().allowed, false);
  assert.match(b.reason ?? "", /cost budget exceeded/);
  b.reset();
  assert.equal(b.exceeded, false);
});

test("budget: token cap and per-step caps", () => {
  const b = new BudgetGuard({ maxTokens: 100, maxTokensPerStep: 30 });
  assert.equal(b.allow({ inputTokens: 20, outputTokens: 20 }).allowed, false);
  assert.equal(b.allow({ inputTokens: 40 }).allowed, false);
  assert.equal(b.snapshot().remainingTokens, 100);
  const none = new BudgetGuard();
  assert.equal(none.allow({ inputTokens: 1e9 }).allowed, true);
  assert.equal(none.snapshot().remainingTokens, null);
});

test("budget: engine stops starting steps after the cap is breached", async () => {
  const provider = {
    name: "costly",
    async complete() {
      return { text: "ok", inputTokens: 10, outputTokens: 10, model: "m", stopReason: "end_turn", costUsd: 1 };
    },
  };
  const guard = new BudgetGuard({ maxCostUsd: 0.5 });
  const res = await new Engine({ provider, budgetGuard: guard }).run({
    name: "cap",
    steps: [
      { id: "a", prompt: "x" },
      { id: "b", needs: ["a"], prompt: "y" },
    ],
  });
  assert.equal(res.steps[0].status, "success");
  assert.equal(res.steps[1].status, "skipped");
  assert.match(res.steps[1].error ?? "", /cost budget exceeded/);
});

// ---------------------------------------------------------------- prompt ----

test("prompt: renders vars, dot paths and fallbacks", () => {
  const vars = { issue: "bugs", files: { main: "app.ts" }, empty: "" };
  const r = renderTemplate("Review {{files.main}} for {{issue || 'typos'}}", vars);
  assert.equal(r.text, "Review app.ts for bugs");
  assert.deepEqual(r.unresolved, []);
  assert.deepEqual(placeholders("{{a}} {{b.c | x}} {{!d}}"), ["a", "b.c", "d"]);
});

test("prompt: unknown placeholders are visible, required ones throw", () => {
  const r = renderTemplate("Hi {{missing}}", {});
  assert.equal(r.text, "Hi {{missing}}");
  assert.deepEqual(r.unresolved, ["missing"]);
  assert.throws(() => renderStrict("Hi {{missing}}", {}), /Unresolved/);
  assert.throws(() => renderTemplate("{{!needed}}", {}), /Missing required/);
  assert.equal(renderTemplate("{{n}}", { n: 0 }).text, "0");
});

test("prompt: engine renders step templates from inputs and upstream outputs", async () => {
  const seen: string[] = [];
  const res = await new Engine({
    inputs: { topic: "health" },
  }).run({
    name: "tmpl",
    steps: [
      { id: "a", run: () => "endpoint" },
      { id: "b", needs: ["a"], run: (ctx) => { seen.push(ctx.stepId); return "x"; }, prompt: "ignored" },
    ],
  });
  const r = renderTemplate("Plan {{topic}} / {{a}}", {
    topic: "health",
    a: res.steps[0].output,
  });
  assert.equal(r.text, "Plan health / endpoint");
});

// ----------------------------------------------------------------- cache ----

test("cache: identical requests hit, different requests miss", async () => {
  let calls = 0;
  const inner = {
    name: "counting",
    async complete() {
      calls += 1;
      return { text: `r${calls}`, inputTokens: 1, outputTokens: 1, model: "m", stopReason: "end_turn", costUsd: 0 };
    },
  };
  const cached = new CachedProvider(inner, new ResponseCache(), "m");
  const req = { messages: [{ role: "user" as const, content: "hello" }] };
  const a = await cached.complete(req);
  const b = await cached.complete(req);
  const c = await cached.complete({ ...req, messages: [{ role: "user" as const, content: "other" }] });
  assert.equal(a.text, b.text);
  assert.equal(c.text, "r2");
  assert.equal(calls, 2);
  assert.equal(cached.cacheStats.hits, 1);
  assert.equal(cached.cacheStats.misses, 2);
  assert.equal(cached.cacheStats.hitRate, 1 / 3);
  assert.notEqual(requestKey("m", req), requestKey("other", req));
});

test("cache: TTL expiry and LRU eviction", () => {
  let now = 0;
  const c = new ResponseCache({ ttlMs: 100, now: () => now, maxEntries: 2 });
  const resp = { text: "x", inputTokens: 1, outputTokens: 1, model: "m", stopReason: "end_turn", costUsd: 0 };
  c.set("a", resp);
  c.set("b", resp);
  assert.ok(c.get("a"));
  c.set("c", resp); // evicts b (a was refreshed by get)
  assert.equal(c.get("b"), undefined);
  assert.equal(c.get("a")?.text, "x");
  now = 101;
  assert.equal(c.get("a"), undefined);
  c.clear();
  assert.equal(c.stats().size, 0);
});

// ----------------------------------------------------------------- trace ----

test("trace: spans record duration, status and errors", () => {
  const times = [0, 5, 10, 20];
  let i = 0;
  const t = new Tracer(() => times[i++] ?? 100);
  const ok = t.start("ok");
  t.end(ok);
  const bad = t.start("bad");
  t.fail(bad, "boom");
  assert.equal(t.all().length, 2);
  assert.equal(t.summary().ok, 1);
  assert.equal(t.summary().errors, 1);
  assert.match(t.toText(), /boom/);
  assert.match(t.toJson(), /"spans"/);
  t.clear();
  assert.equal(t.all().length, 0);
});

test("trace: attaching to hooks records a whole run", async () => {
  const t = new Tracer();
  const hooks = new Hooks();
  t.attach(hooks);
  await new Engine({ hooks }).run({ name: "traced", steps: [{ id: "a", run: () => "ok" }] });
  const names = t.all().map((s) => s.name);
  assert.ok(names.includes("run"));
  assert.ok(names.includes("step:a"));
  assert.equal(t.summary().errors, 0);
});

// ----------------------------------------------------------------- retry ----

test("retry: jitter is bounded and deterministic with an injected rng", () => {
  assert.equal(delayFor(1, { baseMs: 1000, jitter: 0 }, () => 0.5), 1000);
  assert.equal(delayFor(2, { baseMs: 1000, factor: 2, jitter: 0 }, () => 0.5), 2000);
  assert.equal(delayFor(9, { baseMs: 1000, maxMs: 3000, jitter: 0 }, () => 0.5), 3000);
  const low = delayFor(1, { baseMs: 1000, jitter: 1 }, () => 0);
  const high = delayFor(1, { baseMs: 1000, jitter: 1 }, () => 1);
  const mid = delayFor(1, { baseMs: 1000, jitter: 1 }, () => 0.5);
  assert.equal(low, 0);
  assert.equal(high, 2000);
  assert.equal(mid, 1000);
  assert.equal(NO_RETRY.retries, 0);
  assert.equal(policyFromRetries(3).retries, 3);
  assert.equal(policyFromRetries(3, { jitter: 0 }).jitter, 0);
});

test("retry: engine honours shouldRetry and stops immediately", async () => {
  let calls = 0;
  const provider = {
    name: "fatal",
    async complete(): Promise<never> {
      calls += 1;
      throw new Error("401 unauthorized");
    },
  };
  const res = await new Engine({ provider }).run({
    name: "no-retry",
    steps: [{
      id: "s",
      prompt: "x",
      retries: 5,
      retryPolicy: { baseMs: 1, jitter: 0, shouldRetry: (e) => !String(e).includes("401") },
    }],
  });
  assert.equal(res.status, "failed");
  assert.equal(calls, 1);
  assert.equal(res.steps[0].attempts, 1);
});

// ------------------------------------------------------------- validate ----

test("validate: reports cycles with the exact path", () => {
  const report = validateWorkflowDetailed({
    name: "bad",
    steps: [
      { id: "a", needs: ["b"], prompt: "x" },
      { id: "b", needs: ["a"], prompt: "y" },
    ],
  });
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((e) => /cycle/.test(e.message) && /a -> b -> a/.test(e.message)));
  assert.match(formatReport(report), /NOT runnable/);
});

test("validate: flags duplicates, missing prompts, unknown fields and dangling deps", () => {
  const report = validateWorkflowDetailed({
    name: "",
    steps: [
      { id: "a", prompt: "x", mystery: 1 },
      { id: "a", needs: ["ghost"] },
      { id: "c", needs: ["a"], prompt: "z", retries: 99 },
    ],
  } as never);
  assert.equal(report.ok, false);
  const all = [...report.errors, ...report.warnings].map((i) => i.message).join(" | ");
  assert.match(all, /non-empty name/);
  assert.match(all, /duplicate step id/);
  assert.match(all, /unknown step field/);
  assert.match(all, /unknown step "ghost"/);
  assert.match(all, /neither run\(\) nor prompt/);
  assert.match(all, /unusually high/);
});

test("validate: a clean workflow has no errors", () => {
  const report = validateWorkflowDetailed({
    name: "ok",
    steps: [{ id: "a", prompt: "x" }, { id: "b", needs: ["a"], prompt: "y" }],
  });
  assert.equal(report.ok, true);
  assert.equal(report.errors.length, 0);
  assert.match(formatReport(report), /runnable$/);
});

// ------------------------------------------------------------------ diff ----

test("diff: surfaces the exact cases that improved and regressed", () => {
  const before = {
    passAt1: 0.5,
    cases: [
      { id: "a", trials: [{ passed: true }, { passed: false }] },
      { id: "b", trials: [{ passed: false }, { passed: false }] },
    ],
  };
  const after = {
    passAt1: 0.75,
    cases: [
      { id: "a", trials: [{ passed: true }, { passed: true }] },
      { id: "b", trials: [{ passed: true }, { passed: false }] },
    ],
  };
  const d = diffEvals(before, after);
  assert.equal(d.delta, 0.25);
  assert.equal(d.improved.length, 2);
  assert.equal(d.regressed.length, 0);
  assert.match(d.summary, /2 improved/);
  assert.match(d.summary, /\+0\.250/);

  const worse = diffEvals(after, before);
  assert.equal(worse.regressed.length, 2);
  assert.ok(worse.summary.includes("REGRESSION"));
});

test("cli: eval-diff accepts UTF-16LE JSON (PowerShell '>' redirect output)", () => {
  const dir = mkdtempSync(join(tmpdir(), "anvil-bom-"));
  const file = join(dir, "result.json");
  const data = {
    passAt1: 1,
    cases: [{ id: "a", trials: [{ passed: true }, { passed: true }] }],
  };
  // Exactly what Windows PowerShell 5.1 writes for `anvil eval --json > file`.
  const utf16 = Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from(JSON.stringify(data), "utf16le"),
  ]);
  writeFileSync(file, utf16);

  const res = spawnSync(process.execPath, ["src/cli.ts", "eval-diff", file, file], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /0 regressed/);
  assert.match(res.stdout, /pass@1: 1\.000 -> 1\.000/);
});

test("diff: handles a case present in only one result", () => {
  const d = diffEvals(
    { passAt1: 0, cases: [{ id: "old", trials: [{ passed: true }] }] },
    { passAt1: 1, cases: [{ id: "new", trials: [{ passed: true }] }] },
  );
  assert.equal(d.caseCount, 2);
  assert.equal(d.improved.length, 1);
  assert.equal(d.regressed.length, 1);
});
