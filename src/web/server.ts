/**
 * Local UI server for the visual workflow builder.
 *
 * Zero dependencies (node:http). Binds to 127.0.0.1 only. Every saved
 * workflow is plain JSON in `workflows/` and remains executable via the CLI —
 * the UI is an editor, not a separate runtime.
 */

import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { Engine, type WorkflowDef } from "../core/engine.ts";
import { validateWorkflowDetailed } from "../config/validate.ts";
import { MockProvider, makeProvider } from "../core/llm.ts";
import { Hooks } from "../core/hooks.ts";
import { PolicyEngine, guardWithPolicy } from "../core/policy.ts";
import { Tracer } from "../core/trace.ts";
import { ProvenanceCollector } from "../core/provenance.ts";
import { Store, type RunRecord } from "../core/store.ts";

const WEB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "web");

function json(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolveBody, reject) => {
    let raw = "";
    let failed = false;
    req.on("data", (chunk) => {
      if (failed) return;
      raw += chunk;
      if (raw.length > 2_000_000) {
        failed = true;
        reject(new Error("request too large"));
      }
    });
    req.on("end", () => {
      if (failed) return;
      try {
        resolveBody(JSON.parse(raw || "{}"));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

/** Reject traversal: only a bare filename inside the workflows directory. */
function workflowPath(root: string, name: string): string | undefined {
  if (!/^[A-Za-z0-9._-]+\.json$/.test(name)) return undefined;
  return join(root, "workflows", basename(name));
}

interface UiRunEvent {
  at: number;
  type: string;
  stepId?: string;
  attempt?: number;
  status?: string;
  message?: string;
  ms?: number;
}

interface UiRun {
  id: string;
  startedAt: number;
  finishedAt?: number;
  events: UiRunEvent[];
  controller: AbortController;
  status: "running" | "done";
  result?: unknown;
  error?: string;
}

/** Keep finished runs for inspection, but bound memory. */
const MAX_RETAINED_RUNS = 50;

/**
 * Start the builder. `port` 0 picks an ephemeral port (tests), `root` is the
 * project directory whose `workflows/` and `.anvil/` are used.
 */
export function startUiServer(port = 7654, providerKind = "mock", root = process.cwd()): Server {
  const store = new Store(root);
  const uiRuns = new Map<string, UiRun>();
  let runSeq = 0;

  const pruneRuns = () => {
    const finished = [...uiRuns.values()].filter((r) => r.status === "done");
    if (finished.length <= MAX_RETAINED_RUNS) return;
    finished.sort((a, b) => a.startedAt - b.startedAt);
    for (const r of finished.slice(0, finished.length - MAX_RETAINED_RUNS)) uiRuns.delete(r.id);
  };

  const publicRun = (r: UiRun) => ({
    id: r.id,
    status: r.status,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    events: r.events,
    result: r.result,
    error: r.error,
  });

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      const path = url.pathname;

      // Static UI assets.
      if (path === "/" || path === "/index.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(readFileSync(join(WEB_DIR, "index.html")));
        return;
      }
      if (path === "/app.js" || path === "/style.css") {
        const ext = path.endsWith(".js") ? "javascript" : "css";
        res.writeHead(200, { "content-type": `text/${ext}; charset=utf-8` });
        res.end(readFileSync(join(WEB_DIR, basename(path))));
        return;
      }

      // List / load workflows.
      if (path === "/api/workflows" && req.method === "GET") {
        const dir = join(root, "workflows");
        const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
        json(res, 200, { files });
        return;
      }
      if (path === "/api/workflow" && req.method === "GET") {
        const file = workflowPath(root, url.searchParams.get("name") ?? "");
        if (!file || !existsSync(file)) return json(res, 404, { error: "workflow not found" });
        json(res, 200, JSON.parse(readFileSync(file, "utf8")));
        return;
      }

      // Validate without running.
      if (path === "/api/validate" && req.method === "POST") {
        const wf = await readBody(req) as WorkflowDef;
        const report = validateWorkflowDetailed(wf);
        json(res, report.ok ? 200 : 400, report);
        return;
      }

      // Save as executable CLI JSON.
      if (path === "/api/save" && req.method === "POST") {
        const body = await readBody(req) as { name?: string; workflow?: WorkflowDef };
        const file = workflowPath(root, body.name ?? "");
        if (!file || !body.workflow) return json(res, 400, { error: "invalid name or workflow" });
        const check = validateWorkflowDetailed(body.workflow);
        if (!check.ok) return json(res, 400, { error: "workflow has errors", report: check });
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify(body.workflow, null, 2) + "\n", "utf8");
        json(res, 200, { saved: basename(file), cli: `anvil run workflows/${basename(file)}` });
        return;
      }

      // Start a workflow run in the background so the UI can watch progress
      // and cancel it. Returns immediately with the run id.
      if (path === "/api/run" && req.method === "POST") {
        const wf = await readBody(req) as WorkflowDef;
        const check = validateWorkflowDetailed(wf);
        if (!check.ok) return json(res, 400, { error: "workflow has errors", report: check });
        const provider = providerKind === "mock" ? new MockProvider() : makeProvider(providerKind);
        const hooks = new Hooks();
        // Same guardrail as the CLI: a step's declared action is policy-checked
        // before it runs.
        guardWithPolicy(hooks, new PolicyEngine());
        const tracer = new Tracer();
        const provenance = new ProvenanceCollector();
        tracer.attach(hooks);
        runSeq += 1;
        const run: UiRun = {
          id: `ui-${Date.now().toString(36)}-${runSeq}`,
          startedAt: Date.now(),
          events: [],
          controller: new AbortController(),
          status: "running",
        };
        uiRuns.set(run.id, run);
        const engine = new Engine({
          provider,
          hooks,
          tracer,
          provenance,
          signal: run.controller.signal,
          onEvent: (e) => {
            if (run.events.length >= 2000) return; // bound one run's history
            run.events.push({
              at: Date.now(),
              type: e.type,
              stepId: e.stepId,
              attempt: e.attempt,
              status: e.status,
              message: e.message,
              ms: e.ms,
            });
          },
        });
        // Completed runs land in the same .anvil/state.json history as CLI
        // runs, so the editor's history panel and `anvil status` both see them.
        // History is best-effort: a failed write must not fail the run.
        const recordRun = (record: Omit<RunRecord, "startedAt">) => {
          try {
            store.addRun({ ...record, startedAt: new Date(run.startedAt).toISOString() });
          } catch {
            /* the run result is still returned to the client */
          }
        };
        // Not awaited: the run continues while the client polls.
        void engine.run(wf)
          .then((result) => {
            const prov = provenance.get();
            run.result = { ...result, provenance: prov, trace: tracer.toText() };
            recordRun({
              id: prov?.runId ?? run.id,
              workflow: result.workflow,
              status: result.status,
              durationMs: result.durationMs,
              inputTokens: result.totalInputTokens,
              outputTokens: result.totalOutputTokens,
              costUsd: result.totalCostUsd,
              steps: result.steps.map((s) => ({
                id: s.id,
                status: s.status,
                attempts: s.attempts,
                durationMs: s.durationMs,
              })),
            });
          })
          .catch((err) => {
            run.error = err instanceof Error ? err.message : String(err);
            recordRun({
              id: run.id,
              workflow: wf.name,
              status: "failed",
              durationMs: Date.now() - run.startedAt,
              inputTokens: 0,
              outputTokens: 0,
              costUsd: 0,
              steps: [],
            });
          })
          .finally(() => {
            run.status = "done";
            run.finishedAt = Date.now();
            pruneRuns();
          });
        json(res, 202, { runId: run.id });
        return;
      }

      // Poll a run's progress and result. `since=N` returns only events after
      // the first N, so a long run is not re-sent on every poll.
      if (path === "/api/run" && req.method === "GET") {
        const run = uiRuns.get(url.searchParams.get("id") ?? "");
        if (!run) return json(res, 404, { error: "run not found (the server may have restarted)" });
        const since = Math.max(0, Number(url.searchParams.get("since")) || 0);
        json(res, 200, { ...publicRun(run), events: run.events.slice(since), eventCount: run.events.length });
        return;
      }

      // Cooperative cancel of a running workflow.
      if (path === "/api/cancel" && req.method === "POST") {
        const body = await readBody(req) as { id?: string };
        const run = uiRuns.get(body.id ?? "");
        if (!run) return json(res, 404, { error: "run not found" });
        const wasRunning = run.status === "running";
        if (wasRunning) run.controller.abort("cancelled from the visual builder");
        json(res, 200, { id: run.id, cancelRequested: wasRunning });
        return;
      }

      // History and benchmark reports for run comparison / failure inspection.
      if (path === "/api/runs" && req.method === "GET") {
        json(res, 200, { runs: store.listRuns() });
        return;
      }
      if (path === "/api/benchmarks" && req.method === "GET") {
        const dir = join(root, ".anvil", "benchmarks");
        const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
        const reports: unknown[] = [];
        const skipped: string[] = [];
        for (const f of files) {
          // One corrupt or half-written report must not take down the list.
          try {
            reports.push(JSON.parse(readFileSync(join(dir, f), "utf8")));
          } catch {
            skipped.push(f);
          }
        }
        json(res, 200, { reports, skipped });
        return;
      }

      json(res, 404, { error: "not found" });
    } catch (err) {
      json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  server.listen(port, "127.0.0.1", () => {
    // Port 0 means an ephemeral port (tests): the caller resolves the URL
    // itself, so printing one here would be noise.
    if (port === 0) return;
    process.stdout.write(`\nanvil visual builder → http://127.0.0.1:${port}\n`);
    process.stdout.write(`Saved workflows stay CLI-executable: anvil run workflows/<name>.json\n\n`);
  });
  return server;
}
