/**
 * Local UI server for the visual workflow builder.
 *
 * Zero dependencies (node:http). Binds to 127.0.0.1 only. Every saved
 * workflow is plain JSON in `workflows/` and remains executable via the CLI —
 * the UI is an editor, not a separate runtime.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { Engine, type WorkflowDef } from "../core/engine.ts";
import { validateWorkflowDetailed } from "../config/validate.ts";
import { MockProvider, makeProvider } from "../core/llm.ts";
import { Hooks } from "../core/hooks.ts";
import { Tracer } from "../core/trace.ts";
import { ProvenanceCollector } from "../core/provenance.ts";
import { Store } from "../core/store.ts";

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
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 2_000_000) reject(new Error("request too large"));
    });
    req.on("end", () => {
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
function workflowPath(name: string): string | undefined {
  if (!/^[A-Za-z0-9._-]+\.json$/.test(name)) return undefined;
  return join(process.cwd(), "workflows", basename(name));
}

export function startUiServer(port = 7654, providerKind = "mock"): void {
  const store = new Store(process.cwd());
  const activeRuns = new Map<string, { status: string; events: string[]; result?: unknown }>();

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
        const dir = join(process.cwd(), "workflows");
        const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
        json(res, 200, { files });
        return;
      }
      if (path === "/api/workflow" && req.method === "GET") {
        const file = workflowPath(url.searchParams.get("name") ?? "");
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
        const file = workflowPath(body.name ?? "");
        if (!file || !body.workflow) return json(res, 400, { error: "invalid name or workflow" });
        const check = validateWorkflowDetailed(body.workflow);
        if (!check.ok) return json(res, 400, { error: "workflow has errors", report: check });
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify(body.workflow, null, 2) + "\n", "utf8");
        json(res, 200, { saved: basename(file), cli: `anvil run workflows/${basename(file)}` });
        return;
      }

      // Execute a workflow from the editor.
      if (path === "/api/run" && req.method === "POST") {
        const wf = await readBody(req) as WorkflowDef;
        const check = validateWorkflowDetailed(wf);
        if (!check.ok) return json(res, 400, { error: "workflow has errors", report: check });
        const provider = providerKind === "mock" ? new MockProvider() : makeProvider(providerKind);
        const hooks = new Hooks();
        const tracer = new Tracer();
        const provenance = new ProvenanceCollector();
        tracer.attach(hooks);
        const runId = `ui-${Date.now().toString(36)}`;
        const state = { status: "running", events: [] as string[], result: {} as any };
        activeRuns.set(runId, state);
        hooks.on("step:end", "ui-progress", (e) => {
          state.events.push(`${e.stepId}: ${e.data?.status ?? "done"}`);
        });
        const engine = new Engine({ provider, hooks, tracer, provenance });
        const result = await engine.run(wf);
        state.status = result.status;
        state.result = { ...result, provenance: provenance.get(), trace: tracer.toText() };
        json(res, 200, { runId, ...state.result });
        return;
      }

      // History and benchmark reports for run comparison / failure inspection.
      if (path === "/api/runs" && req.method === "GET") {
        json(res, 200, { runs: store.listRuns() });
        return;
      }
      if (path === "/api/benchmarks" && req.method === "GET") {
        const dir = join(process.cwd(), ".anvil", "benchmarks");
        const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
        const reports = files.map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));
        json(res, 200, { reports });
        return;
      }

      json(res, 404, { error: "not found" });
    } catch (err) {
      json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  server.listen(port, "127.0.0.1", () => {
    process.stdout.write(`\nanvil visual builder → http://127.0.0.1:${port}\n`);
    process.stdout.write(`Saved workflows stay CLI-executable: anvil run workflows/<name>.json\n\n`);
  });
}
