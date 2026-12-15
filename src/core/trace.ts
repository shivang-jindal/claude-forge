/**
 * Zero-dependency tracing.
 *
 * OpenTelemetry-style spans without the SDK: a run, each step, and each retry
 * become a span with attributes and a duration. Exports as JSON so CI can
 * archive it, or as a compact text summary so a human can read it.
 * `attachTracer()` hooks it into the engine's existing hook runtime.
 */

import type { Hooks } from "./hooks.ts";

export type SpanStatus = "ok" | "error" | "running";

export interface Span {
  id: string;
  name: string;
  parentId?: string;
  start: number;
  end?: number;
  durationMs?: number;
  status: SpanStatus;
  attributes: Record<string, unknown>;
  error?: string;
}

let seq = 0;
function spanId(): string {
  seq += 1;
  return `s${Date.now().toString(36)}-${seq.toString(36)}`;
}

export class Tracer {
  private readonly spans: Span[] = [];
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  start(name: string, attributes: Record<string, unknown> = {}, parentId?: string): Span {
    const span: Span = {
      id: spanId(),
      name,
      parentId,
      start: this.now(),
      status: "running",
      attributes: { ...attributes },
    };
    this.spans.push(span);
    return span;
  }

  end(span: Span, status: Exclude<SpanStatus, "running"> = "ok", error?: string): void {
    span.end = this.now();
    span.durationMs = span.end - span.start;
    span.status = status;
    if (error) span.error = error;
  }

  fail(span: Span, error: string): void {
    this.end(span, "error", error);
  }

  /** Run a function as a child span, ending it automatically. */
  async run<T>(
    name: string,
    fn: () => Promise<T> | T,
    attributes: Record<string, unknown> = {},
    parentId?: string,
  ): Promise<T> {
    const span = this.start(name, attributes, parentId);
    try {
      const result = await fn();
      this.end(span, "ok");
      return result;
    } catch (err) {
      this.fail(span, err instanceof Error ? err.message : String(err));
      throw err;
    }
  }

  all(): Span[] {
    return [...this.spans];
  }

  clear(): void {
    this.spans.length = 0;
  }

  summary(): { total: number; ok: number; errors: number; totalMs: number; byName: Record<string, number> } {
    const byName: Record<string, number> = {};
    let ok = 0;
    let errors = 0;
    let totalMs = 0;
    for (const s of this.spans) {
      byName[s.name] = (byName[s.name] ?? 0) + 1;
      if (s.status === "ok") ok += 1;
      if (s.status === "error") errors += 1;
      totalMs += s.durationMs ?? 0;
    }
    return { total: this.spans.length, ok, errors, totalMs, byName };
  }

  toJson(): string {
    return JSON.stringify({ version: 1, spans: this.spans }, null, 2);
  }

  /** Attach the tracer to a run's hook registry (step spans + run span). */
  attach(hooks: Hooks): void {
    const stepSpans = new Map<string, Span>();
    let runSpan: Span | undefined;

    hooks.on("run:start", "trace:run", (e) => {
      runSpan = this.start("run", { workflow: e.data?.workflow });
    });
    hooks.on("step:start", "trace:step", (e) => {
      stepSpans.set(e.stepId ?? "", this.start(`step:${e.stepId}`, { step: e.stepId }, runSpan?.id));
    });
    hooks.on("step:retry", "trace:retry", (e) => {
      const parent = stepSpans.get(e.stepId ?? "");
      if (parent) this.start(`retry:${e.stepId}`, { attempt: e.data?.attempt }, parent.id);
    });
    hooks.on("step:end", "trace:end", (e) => {
      const span = stepSpans.get(e.stepId ?? "");
      if (!span) return;
      const status = e.data?.status;
      if (status === "failed" || status === "timeout") {
        this.fail(span, String(e.data?.error ?? status));
      } else {
        this.end(span, "ok");
      }
    });
    hooks.on("run:end", "trace:finish", (e) => {
      if (!runSpan) return;
      const status = e.data?.status;
      // A cancelled or partially failed run must not show a green span.
      if (status === "failed" || status === "cancelled" || status === "partial") {
        this.fail(runSpan, `run ${status}`);
      } else {
        this.end(runSpan, "ok");
      }
    });
  }

  toText(): string {
    const lines: string[] = [];
    for (const s of this.spans) {
      const depth = s.parentId ? 1 : 0;
      const mark = s.status === "ok" ? "✔" : s.status === "error" ? "✖" : "…";
      lines.push(
        `${"  ".repeat(depth)}${mark} ${s.name.padEnd(20)} ${String(s.durationMs ?? 0).padStart(6)}ms` +
        (s.error ? `  ${s.error.slice(0, 60)}` : ""),
      );
    }
    const sum = this.summary();
    lines.push("");
    lines.push(`${sum.total} spans · ${sum.ok} ok · ${sum.errors} errors · ${sum.totalMs}ms total`);
    return lines.join("\n");
  }
}
