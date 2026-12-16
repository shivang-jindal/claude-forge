/**
 * Reproducibility / provenance.
 *
 * Every run gets an auditable record: run id, workflow version + hash, provider
 * and model metadata, prompt/config/input/output hashes, token usage, the cost
 * the provider actually reported, duration, tool-call history, and a failure
 * class. Nothing here is invented — when a provider reports no cost the record
 * says so, rather than substituting a plausible-looking number.
 */

import { createHash } from "node:crypto";
import type { StepResult, WorkflowDef, StepDef } from "./engine.ts";

export const PROVENANCE_VERSION = 1;

export type FailureClass =
  | "none"
  | "timeout"
  | "provider-error"
  | "tool-error"
  | "policy-denied"
  | "cancelled"
  | "budget-exceeded"
  | "validation"
  | "unknown";

export interface ToolCall {
  tool: string;
  at: string;
  ok: boolean;
  detail?: string;
}

export interface StepProvenance {
  id: string;
  agent: string | null;
  status: StepResult["status"];
  attempts: number;
  durationMs: number;
  /** SHA-256 of the rendered prompt actually sent. */
  promptHash: string;
  /** SHA-256 of the step definition (excluding functions). */
  configHash: string;
  /** SHA-256 of the visible inputs (upstream outputs). */
  inputHash: string;
  /** SHA-256 of the output text. */
  outputHash: string;
  inputTokens: number;
  outputTokens: number;
  /** Cost attributed by the adapter. 0 for mock — see costIsEstimate. */
  costUsd: number;
  /** True when this is not a provider-billed amount (mock or pricing-table estimate). */
  costIsEstimate: boolean;
  failureClass: FailureClass;
  failureMessage?: string;
  toolCalls: ToolCall[];
}

export interface ProvenanceRecord {
  schemaVersion: number;
  runId: string;
  startedAt: string;
  finishedAt?: string;
  workflow: { name: string; hash: string; version?: string };
  provider: { name: string; model: string };
  inputsHash: string;
  status: "success" | "failed" | "partial" | "cancelled" | "running";
  steps: StepProvenance[];
  totals: {
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
    costIsEstimate: boolean;
    durationMs: number;
  };
  /** Tool calls collected from hook events, in order. */
  toolCalls: ToolCall[];
}

export function sha256(value: unknown): string {
  return createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
}

export function hashStepConfig(step: StepDef): string {
  return sha256({
    id: step.id,
    agent: step.agent ?? null,
    needs: step.needs ?? [],
    retries: step.retries ?? 0,
    timeoutMs: step.timeoutMs ?? null,
    maxInputTokens: step.maxInputTokens ?? null,
    prompt: typeof step.prompt === "string" ? step.prompt : "[function]",
    action: step.action ?? null,
  });
}

export function classifyFailure(result: StepResult): FailureClass {
  if (result.status === "success" || result.status === "pending") return "none";
  if (result.status === "timeout") return "timeout";
  const msg = (result.error ?? "").toLowerCase();
  if (msg.includes("cancel")) return "cancelled";
  if (msg.includes("budget")) return "budget-exceeded";
  if (msg.includes("policy") || msg.includes("denied")) return "policy-denied";
  if (msg.includes("tool") || msg.includes("command")) return "tool-error";
  if (msg.includes("provider") || msg.includes("401") || msg.includes("429")) return "provider-error";
  return "unknown";
}

/** Collects a provenance record while a run executes. */
export class ProvenanceCollector {
  private record: ProvenanceRecord | undefined;
  private readonly toolCalls: ToolCall[] = [];

  begin(opts: {
    runId: string;
    wf: WorkflowDef;
    workflowHash: string;
    provider: string;
    model: string;
    inputs: Record<string, unknown>;
  }): void {
    this.toolCalls.length = 0;
    this.record = {
      schemaVersion: PROVENANCE_VERSION,
      runId: opts.runId,
      startedAt: new Date().toISOString(),
      workflow: { name: opts.wf.name, hash: opts.workflowHash, version: opts.wf.description },
      provider: { name: opts.provider, model: opts.model },
      inputsHash: sha256(opts.inputs),
      status: "running",
      steps: [],
      totals: {
        inputTokens: 0, outputTokens: 0, costUsd: 0,
        // Current adapters derive cost from a local pricing table (or hardcode
        // 0 for local inference); none receive a billed amount from the API.
        // Label it as an estimate until an adapter supplies real billing data.
        costIsEstimate: true,
        durationMs: 0,
      },
      toolCalls: this.toolCalls,
    };
  }

  /** Called by the engine after every step finishes. Hashes are computed at
   *  the point the prompt was rendered, so no raw prompt text is retained. */
  recordStep(step: StepDef, result: StepResult, promptHash: string, inputHash: string): void {
    if (!this.record) return;
    const failureClass = classifyFailure(result);
    this.record.steps.push({
      id: result.id,
      agent: step.agent ?? null,
      status: result.status,
      attempts: result.attempts,
      durationMs: result.durationMs,
      promptHash,
      configHash: hashStepConfig(step),
      inputHash,
      outputHash: sha256(result.output),
      inputTokens: result.inputTokens ?? 0,
      outputTokens: result.outputTokens ?? 0,
      costUsd: result.costUsd ?? 0,
      costIsEstimate: this.record.totals.costIsEstimate,
      failureClass,
      failureMessage: failureClass === "none" ? undefined : result.error,
      toolCalls: this.toolCalls.filter((t) => t.detail?.includes(result.id)),
    });
  }

  addToolCall(call: ToolCall): void {
    this.toolCalls.push(call);
  }

  finish(status: ProvenanceRecord["status"], totals: { input: number; output: number; cost: number; durationMs: number }): void {
    if (!this.record) return;
    this.record.status = status;
    this.record.finishedAt = new Date().toISOString();
    this.record.totals = {
      ...this.record.totals,
      inputTokens: totals.input,
      outputTokens: totals.output,
      costUsd: totals.cost,
      durationMs: totals.durationMs,
    };
  }

  get(): ProvenanceRecord | undefined {
    return this.record;
  }

  toJson(): string {
    return JSON.stringify(this.record ?? null, null, 2);
  }
}
