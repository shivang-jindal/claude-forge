/**
 * Detailed workflow validation.
 *
 * The engine's validateWorkflow() throws on the few things that make a DAG
 * impossible. This module produces a *report* instead: errors (would fail at
 * runtime) plus warnings (probably a mistake, but runnable). It powers
 * `anvil validate <workflow.json>`.
 */

import type { WorkflowDef } from "../core/engine.ts";

export type IssueSeverity = "error" | "warning";

export interface ValidationIssue {
  severity: IssueSeverity;
  path: string;
  message: string;
}

export interface ValidationReport {
  ok: boolean;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
}

const KNOWN_WORKFLOW_KEYS = new Set([
  "name", "description", "inputs", "concurrency", "compaction", "budget", "steps",
]);
const KNOWN_STEP_KEYS = new Set([
  "id", "agent", "prompt", "run", "needs", "retries", "timeoutMs",
  "maxInputTokens", "when", "route", "retryPolicy", "action",
]);
const KNOWN_ACTION_KEYS = new Set(["tool", "command", "path", "content"]);

export function validateWorkflowDetailed(wf: WorkflowDef): ValidationReport {
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];
  const err = (path: string, message: string) => errors.push({ severity: "error", path, message });
  const warn = (path: string, message: string) => warnings.push({ severity: "warning", path, message });

  const raw = wf as unknown as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!KNOWN_WORKFLOW_KEYS.has(key)) warn(key, `unknown workflow field "${key}" (ignored)`);
  }

  if (!wf || typeof wf !== "object") {
    err("$", "workflow must be an object");
    return { ok: false, errors, warnings };
  }
  if (typeof wf.name !== "string" || !wf.name.trim()) err("name", "workflow must have a non-empty name");
  if (!Array.isArray(wf.steps)) {
    err("steps", "workflow must have a steps array");
    return { ok: false, errors, warnings };
  }
  if (wf.steps.length === 0) err("steps", "workflow has no steps");
  if (wf.concurrency !== undefined && (!Number.isInteger(wf.concurrency) || wf.concurrency < 1)) {
    err("concurrency", "concurrency must be a positive integer");
  }

  const ids = new Set<string>();
  wf.steps.forEach((step, i) => {
    const path = `steps[${i}]`;
    if (!step || typeof step !== "object") {
      err(path, "step must be an object");
      return;
    }
    const sRaw = step as unknown as Record<string, unknown>;
    for (const key of Object.keys(sRaw)) {
      if (!KNOWN_STEP_KEYS.has(key)) warn(`${path}.${key}`, `unknown step field "${key}" (ignored)`);
    }

    if (typeof step.id !== "string" || !step.id.trim()) {
      err(`${path}.id`, "step must have a non-empty id");
    } else if (ids.has(step.id)) {
      err(`${path}.id`, `duplicate step id "${step.id}"`);
    } else {
      ids.add(step.id);
    }

    if (!step.run && step.prompt === undefined) {
      err(`${path}`, "step has neither run() nor prompt — it cannot produce output");
    }
    if (step.run && typeof step.run !== "function") err(`${path}.run`, "run must be a function");
    if (step.prompt !== undefined && typeof step.prompt !== "string" && typeof step.prompt !== "function") {
      err(`${path}.prompt`, "prompt must be a string or function");
    }
    if (step.timeoutMs !== undefined && (!Number.isFinite(step.timeoutMs) || step.timeoutMs <= 0)) {
      err(`${path}.timeoutMs`, "timeoutMs must be positive");
    }
    if (step.retries !== undefined && (!Number.isInteger(step.retries) || step.retries < 0)) {
      err(`${path}.retries`, "retries must be a non-negative integer");
    }
    if (step.retries !== undefined && step.retries > 10) {
      warn(`${path}.retries`, `retries=${step.retries} is unusually high`);
    }
    if (step.maxInputTokens !== undefined && step.maxInputTokens < 1) {
      err(`${path}.maxInputTokens`, "maxInputTokens must be positive");
    }
    if (step.when !== undefined && typeof step.when !== "function") err(`${path}.when`, "when must be a function");
    if (step.route !== undefined && typeof step.route !== "function") err(`${path}.route`, "route must be a function");
    if (step.action !== undefined) {
      const a = step.action as unknown as Record<string, unknown>;
      if (!a || typeof a !== "object" || Array.isArray(a)) {
        err(`${path}.action`, "action must be an object");
      } else {
        for (const [key, value] of Object.entries(a)) {
          if (!KNOWN_ACTION_KEYS.has(key)) warn(`${path}.action.${key}`, `unknown action field "${key}" (ignored)`);
          else if (typeof value !== "string") err(`${path}.action.${key}`, "must be a string");
        }
      }
    }
  });

  // Dependency checks.
  wf.steps.forEach((step, i) => {
    const path = `steps[${i}].needs`;
    for (const dep of step.needs ?? []) {
      if (!ids.has(dep)) err(path, `depends on unknown step "${dep}"`);
      if (dep === step.id) err(path, `step "${step.id}" depends on itself`);
    }
  });

  // Cycle detection with an actual cycle path for a useful error message.
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const byId = new Map(wf.steps.filter((s) => typeof s.id === "string").map((s) => [s.id, s]));
  const visit = (id: string): boolean => {
    const s = state.get(id) ?? 0;
    if (s === 2) return false;
    if (s === 1) {
      const from = stack.indexOf(id);
      const cycle = [...stack.slice(from), id].join(" -> ");
      err("steps", `dependency cycle: ${cycle}`);
      return true;
    }
    state.set(id, 1);
    stack.push(id);
    const step = byId.get(id);
    for (const dep of step?.needs ?? []) {
      if (byId.has(dep) && visit(dep)) return true;
    }
    stack.pop();
    state.set(id, 2);
    return false;
  };
  for (const id of ids) {
    if (visit(id)) break;
  }

  // A step that nobody depends on and that produces no output is suspicious.
  const dependedOn = new Set<string>();
  for (const s of wf.steps) for (const d of s.needs ?? []) dependedOn.add(d);
  for (const s of wf.steps) {
    if (wf.steps.length > 1 && !dependedOn.has(s.id) && !s.route) {
      warn(`steps(${s.id})`, "no other step depends on this one — its output is unused");
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}

export function formatReport(report: ValidationReport): string {
  const lines: string[] = [];
  for (const i of report.errors) lines.push(`  ERROR   ${i.path.padEnd(24)} ${i.message}`);
  for (const i of report.warnings) lines.push(`  WARN    ${i.path.padEnd(24)} ${i.message}`);
  lines.push("");
  lines.push(`${report.errors.length} error(s), ${report.warnings.length} warning(s) — ${report.ok ? "runnable" : "NOT runnable"}`);
  return lines.join("\n");
}
