/**
 * Integration tests for the visual-builder server.
 *
 * Each test starts the real HTTP server on an ephemeral port with its own
 * temp project directory, then talks to it over HTTP exactly like the browser
 * does. Nothing is mocked except the model (the deterministic mock provider).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import type { Server } from "node:http";
import { startUiServer } from "../src/web/server.ts";

async function withServer(fn: (base: string, root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "anvil-web-"));
  mkdirSync(join(root, "workflows"), { recursive: true });
  const server: Server = startUiServer(0, "mock", root);
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, root);
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
    rmSync(root, { recursive: true, force: true });
  }
}

function post(base: string, path: string, body: unknown): Promise<Response> {
  return fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** Poll a background run like the editor does. */
async function waitForRun(base: string, id: string, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await fetch(`${base}/api/run?id=${encodeURIComponent(id)}`);
    assert.equal(res.status, 200);
    const run = await res.json() as { status: string; events: Array<{ type: string }>; result?: Record<string, unknown>; error?: string };
    if (run.status !== "running") return run;
    if (Date.now() > deadline) throw new Error("run did not finish in time");
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("ui: serves the editor and rejects path traversal", async () => {
  await withServer(async (base) => {
    const page = await fetch(base + "/");
    assert.equal(page.status, 200);
    assert.match(await page.text(), /visual workflow builder/);

    const css = await fetch(base + "/style.css");
    assert.equal(css.status, 200);
    assert.match(css.headers.get("content-type") ?? "", /text\/css/);

    for (const name of ["../package.json", "..%2Fpackage.json", "sub/dir.json", "no-extension"]) {
      const res = await fetch(`${base}/api/workflow?name=${encodeURIComponent(name)}`);
      assert.equal(res.status, 404, `${name} must not resolve`);
    }
  });
});

test("ui: runs a workflow in the background with progress events and provenance", async () => {
  await withServer(async (base) => {
    const wf = {
      name: "ui-run",
      steps: [
        { id: "a", prompt: "add 2 and 3" },
        { id: "b", needs: ["a"], prompt: "summarize the result" },
      ],
    };
    const start = await post(base, "/api/run", wf);
    assert.equal(start.status, 202);
    const { runId } = await start.json() as { runId: string };
    assert.match(runId, /^ui-/);

    const run = await waitForRun(base, runId);
    const result = run.result as {
      status: string;
      steps: Array<{ id: string; status: string }>;
      provenance: { runId: string; totals: { costIsEstimate: boolean } };
      trace: string;
    };
    assert.equal(result.status, "success");
    assert.deepEqual(result.steps.map((s) => s.status), ["success", "success"]);
    assert.match(result.provenance.runId, /^run-/);
    // Nothing in the current adapters returns a billed amount.
    assert.equal(result.provenance.totals.costIsEstimate, true);
    assert.match(result.trace, /step:a/);
    const types = new Set(run.events.map((e) => e.type));
    for (const expected of ["run:start", "step:start", "step:end", "run:end"]) {
      assert.ok(types.has(expected), `missing ${expected} event`);
    }

    // Incremental polling: `since` returns only the tail of the event list.
    const total = run.events.length;
    const tail = await (await fetch(`${base}/api/run?id=${runId}&since=${total - 1}`)).json() as {
      events: unknown[]; eventCount: number;
    };
    assert.equal(tail.events.length, 1);
    assert.equal(tail.eventCount, total);

    // The run is recorded in the same history the CLI writes, so the history
    // panel and `anvil status` see editor runs too.
    const history = await (await fetch(base + "/api/runs")).json() as {
      runs: Array<{ id: string; workflow: string; status: string; inputTokens: number; steps: Array<{ id: string }> }>;
    };
    assert.equal(history.runs.length, 1);
    assert.equal(history.runs[0].workflow, "ui-run");
    assert.equal(history.runs[0].status, "success");
    assert.ok(history.runs[0].inputTokens > 0);
    assert.deepEqual(history.runs[0].steps.map((s) => s.id), ["a", "b"]);
  });
});

test("ui: cancel aborts a long run without losing completed steps", async () => {
  await withServer(async (base) => {
    // A long dependency chain: the mock path is fast, so the run must be big
    // enough to still be running when the cancel request arrives.
    const steps: Array<{ id: string; prompt: string; needs?: string[] }> = [];
    for (let i = 0; i < 6000; i++) {
      steps.push({ id: `s${i}`, prompt: "add 1 and 1", ...(i ? { needs: [`s${i - 1}`] } : {}) });
    }
    const start = await post(base, "/api/run", { name: "long", steps });
    assert.equal(start.status, 202);
    const { runId } = await start.json() as { runId: string };

    const cancel = await post(base, "/api/cancel", { id: runId });
    assert.equal(cancel.status, 200);
    assert.equal(((await cancel.json()) as { cancelRequested: boolean }).cancelRequested, true);

    const run = await waitForRun(base, runId);
    const result = run.result as { status: string; steps: Array<{ status: string; error?: string }> };
    // A cancelled run is never reported as success.
    assert.equal(result.status, "cancelled");
    const skipped = result.steps.filter((s) => s.status === "skipped");
    assert.ok(skipped.length > 0, "unfinished steps are recorded as skipped, not dropped");
    assert.ok(skipped.every((s) => /cancel/i.test(s.error ?? "")), "skipped steps carry a cancellation reason");

    // Cancelling again is harmless and reports that nothing was running.
    const again = await post(base, "/api/cancel", { id: runId });
    assert.equal(((await again.json()) as { cancelRequested: boolean }).cancelRequested, false);

    // History must record the cancellation honestly, never as success.
    const history = await (await fetch(base + "/api/runs")).json() as { runs: Array<{ status: string }> };
    assert.equal(history.runs.length, 1);
    assert.equal(history.runs[0].status, "cancelled");
  });
});

test("ui: validates input and saves workflows that stay CLI-executable", async () => {
  await withServer(async (base, root) => {
    const invalid = await post(base, "/api/validate", { name: "x", steps: [] });
    assert.equal(invalid.status, 400);
    const report = await invalid.json() as { ok: boolean; errors: unknown[] };
    assert.equal(report.ok, false);
    assert.ok(report.errors.length > 0);

    const wf = { name: "saved", steps: [{ id: "a", prompt: "hello" }] };
    const save = await post(base, "/api/save", { name: "saved.json", workflow: wf });
    assert.equal(save.status, 200);
    const saved = await save.json() as { saved: string; cli: string };
    assert.equal(saved.saved, "saved.json");
    assert.equal(saved.cli, "anvil run workflows/saved.json");

    const file = join(root, "workflows", "saved.json");
    assert.ok(existsSync(file));
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), wf);

    const list = await (await fetch(base + "/api/workflows")).json() as { files: string[] };
    assert.ok(list.files.includes("saved.json"));

    const loaded = await (await fetch(base + "/api/workflow?name=saved.json")).json();
    assert.deepEqual(loaded, wf);

    // A name that could escape the workflows directory is refused.
    const evil = await post(base, "/api/save", { name: "../evil.json", workflow: wf });
    assert.equal(evil.status, 400);
  });
});

test("ui: a corrupt benchmark report is skipped, not fatal", async () => {
  await withServer(async (base, root) => {
    const dir = join(root, ".anvil", "benchmarks");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "good.json"), JSON.stringify({ label: "good" }), "utf8");
    writeFileSync(join(dir, "bad.json"), "{ not json", "utf8");

    const res = await fetch(base + "/api/benchmarks");
    assert.equal(res.status, 200);
    const body = await res.json() as { reports: Array<{ label: string }>; skipped: string[] };
    assert.deepEqual(body.reports.map((r) => r.label), ["good"]);
    assert.deepEqual(body.skipped, ["bad.json"]);
  });
});

test("ui: unknown run ids are a 404", async () => {
  await withServer(async (base) => {
    assert.equal((await fetch(base + "/api/run?id=nope")).status, 404);
    assert.equal((await post(base, "/api/cancel", { id: "nope" })).status, 404);
  });
});
