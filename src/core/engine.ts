/**
 * Workflow engine — config-as-code.
 *
 * Declarative DAGs with: dependency ordering, bounded parallel execution,
 * per-step retries with exponential backoff, timeouts, conditional skips
 * (`when`), and dynamic branch routing (`route`). Every step can run through a
 * ContextManager (so it inherits token budgeting) or a custom `run` executor.
 *
 * Signature capability: this is what static markdown configs cannot do.
 */

import { ContextManager, type CompactionStrategy } from "./context.ts";
import type { LLMProvider } from "./llm.ts";
import { log } from "./logger.ts";
import type { Hooks } from "./hooks.ts";
import type { TokenBucket, CircuitBreaker } from "./ratelimit.ts";
import type { BudgetGuard } from "./budget.ts";
import type { Tracer } from "./trace.ts";
import type { RetryPolicy } from "./retry.ts";
import { delayFor, policyFromRetries } from "./retry.ts";
import { renderTemplate } from "./prompt.ts";
import { CancelledError, abortableSleep, assertNotAborted } from "./cancel.ts";
import { ProvenanceCollector, sha256 } from "./provenance.ts";
import { hashWorkflow } from "./checkpoint.ts";

export type StepStatus =
  | "pending"
  | "running"
  | "success"
  | "failed"
  | "partial"
  | "skipped"
  | "timeout";

export interface StepContext {
  stepId: string;
  /** Outputs of completed prerequisite steps, keyed by step id. */
  outputs: Record<string, string>;
  /** Run-level inputs/vars. */
  inputs: Record<string, unknown>;
  attempt: number;
  /**
   * Aborts when the run is cancelled or this step hits its timeout. Long
   * running executors should watch it and stop early instead of burning work
   * whose result will be discarded.
   */
  signal?: AbortSignal;
}

/**
 * A policy-checkable action a step performs. The engine emits it on the
 * `tool:pre` hook event before any work runs, so a policy guard (or any hook)
 * can veto the step. Tools that shell out or touch the filesystem should
 * declare `command` / `path` / `content` here.
 */
export interface StepAction {
  /** Tool / operation name (e.g. "bash", "write", "edit"). */
  tool?: string;
  /** Shell command about to run. */
  command?: string;
  /** File path about to be written or read. */
  path?: string;
  /** Content about to be written. */
  content?: string;
}

export interface StepDef {
  id: string;
  /** Optional agent name (informational / for config lookup). */
  agent?: string;
  /** Prompt template (string) or function of the step context. */
  prompt?: string | ((ctx: StepContext) => string);
  /** Custom executor. If present, it wins over prompt/provider. */
  run?: (ctx: StepContext) => string | Promise<string>;
  /**
   * What this step does, for policy checks. Emitted on `tool:pre` before the
   * step runs; a blocked action fails the step (no retry). Defaults to
   * `{ tool: "exec" }` for `run()` steps and `{ tool: "llm" }` otherwise.
   */
  action?: StepAction;
  /** Static dependencies (step ids). */
  needs?: string[];
  /** Additional attempts after the first. Default 0. */
  retries?: number;
  /** Per-step retry policy (jitter, cap, error filter). Overrides retry timing. */
  retryPolicy?: RetryPolicy;
  timeoutMs?: number;
  /** Per-step resident-context ceiling (tokens). Overrides workflow budget. */
  maxInputTokens?: number;
  /** Conditional gate; returning false skips the step. */
  when?: (ctx: StepContext) => boolean;
  /** After success, choose the single dependent to unblock (exclusive branch). */
  route?: (output: string, ctx: StepContext) => string | null;
  /**
   * A failure of this step is recorded but does not block its dependents.
   * Use for best-effort work (notifications, reports) that must not sink the
   * rest of the workflow. The run status still reflects the failure.
   */
  continueOnError?: boolean;
}

export interface WorkflowDef {
  name: string;
  description?: string;
  inputs?: Record<string, unknown>;
  concurrency?: number;
  compaction?: CompactionStrategy;
  budget?: { maxTokens?: number };
  steps: StepDef[];
}

export interface StepResult {
  id: string;
  status: StepStatus;
  output: string;
  attempts: number;
  durationMs: number;
  error?: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  /** SHA-256 of the rendered prompt (for provenance). */
  promptHash?: string;
  /** SHA-256 of the visible inputs (upstream outputs + run inputs). */
  inputHash?: string;
}

/** Overall run outcome. `cancelled` must never be reported as success. */
export type RunStatus = "success" | "failed" | "partial" | "cancelled";

export interface RunResult {
  workflow: string;
  /** `cancelled` means the run was aborted; it must never be reported as success. */
  status: RunStatus;
  steps: StepResult[];
  durationMs: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
  outputs: Record<string, string>;
}

export interface EngineOptions {
  provider?: LLMProvider;
  inputs?: Record<string, unknown>;
  concurrency?: number;
  model?: string;
  /** Map of agent name → system prompt (from the config library). Steps that
   *  declare an `agent` get its body injected as the system prompt. */
  agents?: Record<string, string>;
  /** Lifecycle hooks — observers and vetoes for run/step/tool events. */
  hooks?: Hooks;
  /** Token-bucket limiter applied before every provider call. */
  limiter?: TokenBucket;
  /** Circuit breaker guarding the provider (opens after repeated failures). */
  breaker?: CircuitBreaker;
  /** Pre-completed step results (from a checkpoint) — these steps are skipped. */
  resumeFrom?: Record<string, StepResult>;
  /** Hard token/dollar ceiling. Steps that would breach it are skipped. */
  budgetGuard?: BudgetGuard;
  /** Span tracer — records the run and each step. */
  tracer?: Tracer;
  /** Cancellation signal. A cancelled step is recorded as skipped, not lost. */
  signal?: AbortSignal;
  /** Collects an auditable provenance record for the run. */
  provenance?: ProvenanceCollector;
  /** Called for each engine event (for CLIs / tracing). */
  onEvent?: (e: EngineEvent) => void;
}

export type EngineEventType =
  | "run:start"
  | "run:end"
  | "step:start"
  | "step:retry"
  | "step:end"
  | "step:skip"
  | "compact";

export interface EngineEvent {
  type: EngineEventType;
  stepId?: string;
  attempt?: number;
  /** Step status on step events; the overall run status on `run:end`. */
  status?: StepStatus | RunStatus;
  message?: string;
  ms?: number;
}

/** Validate the DAG: unique ids, resolvable deps, and no cycles. */
export function validateWorkflow(wf: WorkflowDef): void {
  const ids = new Set<string>();
  for (const s of wf.steps) {
    if (ids.has(s.id)) throw new Error(`Duplicate step id: ${s.id}`);
    ids.add(s.id);
  }
  for (const s of wf.steps) {
    for (const d of s.needs ?? []) {
      if (!ids.has(d)) throw new Error(`Step '${s.id}' needs unknown step '${d}'`);
    }
  }
  // Kahn's algorithm for cycle detection.
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const s of wf.steps) {
    indegree.set(s.id, (s.needs ?? []).length);
    for (const d of s.needs ?? []) {
      dependents.set(d, [...(dependents.get(d) ?? []), s.id]);
    }
  }
  const queue = [...indegree.entries()].filter(([, n]) => n === 0).map(([id]) => id);
  let visited = 0;
  while (queue.length) {
    const id = queue.shift()!;
    visited++;
    for (const dep of dependents.get(id) ?? []) {
      const n = indegree.get(dep)! - 1;
      indegree.set(dep, n);
      if (n === 0) queue.push(dep);
    }
  }
  if (visited !== wf.steps.length) {
    throw new Error(`Workflow '${wf.name}' contains a dependency cycle`);
  }
}

export class Engine {
  private readonly opts: EngineOptions;
  constructor(opts: EngineOptions = {}) {
    this.opts = opts;
  }

  async run(wf: WorkflowDef): Promise<RunResult> {
    validateWorkflow(wf);
    const t0 = Date.now();
    const emit = (e: EngineEvent) => {
      this.opts.onEvent?.(e);
      log.debug(`[${e.type}]${e.stepId ? ` ${e.stepId}` : ""}${e.message ? ` ${e.message}` : ""}`);
    };

    const inputs = { ...(wf.inputs ?? {}), ...(this.opts.inputs ?? {}) };
    const concurrency = this.opts.concurrency ?? wf.concurrency ?? 4;

    const state = new Map<string, StepResult>();
    const started = new Set<string>();
    const unresolved = new Map<string, Set<string>>();
    const dependents = new Map<string, string[]>();
    for (const s of wf.steps) {
      state.set(s.id, { id: s.id, status: "pending", output: "", attempts: 0, durationMs: 0 });
      unresolved.set(s.id, new Set(s.needs ?? []));
      for (const d of s.needs ?? []) {
        dependents.set(d, [...(dependents.get(d) ?? []), s.id]);
      }
    }

    // Resume support: seed previously-completed steps from a checkpoint so a
    // re-run doesn't redo work that already succeeded.
    if (this.opts.resumeFrom) {
      for (const s of wf.steps) {
        const prev = this.opts.resumeFrom[s.id];
        if (!prev || prev.status !== "success") continue;
        state.set(s.id, { ...prev });
        started.add(s.id);
        for (const depId of dependents.get(s.id) ?? []) unresolved.get(depId)?.delete(s.id);
      }
    }

    const inflight = new Map<string, Promise<void>>();
    const stepById = new Map(wf.steps.map((s) => [s.id, s] as const));
    const runId = `run-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;

    this.opts.provenance?.begin({
      runId,
      wf,
      workflowHash: hashWorkflow(wf),
      provider: this.opts.provider?.name ?? "none",
      model: this.opts.model ?? "default",
      inputs,
    });

    emit({ type: "run:start", message: wf.name });
    await this.opts.hooks?.trigger({ phase: "run:start", runId, data: { workflow: wf.name } });

    const ctxOf = (step: StepDef, attempt: number): StepContext => {
      const outputs: Record<string, string> = {};
      for (const d of step.needs ?? []) outputs[d] = state.get(d)?.output ?? "";
      return { stepId: step.id, outputs, inputs, attempt };
    };

    const skipStep = (id: string, reason: string) => {
      const st = state.get(id)!;
      st.status = "skipped";
      st.error = reason;
      emit({ type: "step:skip", stepId: id, message: reason });
      // Cascade: resolve this step for its dependents.
      resolveDependents(id);
    };

    const resolveDependents = (finishedId: string) => {
      for (const depId of dependents.get(finishedId) ?? []) {
        unresolved.get(depId)?.delete(finishedId);
      }
    };

    const startStep = (step: StepDef): Promise<void> => {
      const p = this.executeStep(step, wf, emit, (attempt) => ctxOf(step, attempt), runId)
        .then((result) => {
          state.set(step.id, result);
          inflight.delete(step.id);
          this.opts.provenance?.recordStep(step, result, result.promptHash ?? "", result.inputHash ?? "");
          // Feed real usage back into the hard budget so the scheduler can
          // stop before the NEXT step starts.
          this.opts.budgetGuard?.record({
            inputTokens: result.inputTokens ?? 0,
            outputTokens: result.outputTokens ?? 0,
            costUsd: result.costUsd ?? 0,
          });
          // Branch routing: pick exactly one dependent to unblock.
          if (result.status === "success" && step.route) {
            const target = step.route(result.output, ctxOf(step, 0));
            for (const depId of dependents.get(step.id) ?? []) {
              if (depId === target) unresolved.get(depId)?.delete(step.id);
              else skipStep(depId, `not routed from ${step.id}`);
            }
          } else {
            resolveDependents(step.id);
          }
        })
        .catch((err) => {
          const st = state.get(step.id)!;
          st.status = "failed";
          st.error = err instanceof Error ? err.message : String(err);
          inflight.delete(step.id);
          resolveDependents(step.id);
        });
      inflight.set(step.id, p);
      return p;
    };

    // Scheduler loop.
    // eslint-disable-next-line no-constant-condition
    let iterations = 0;
    while (true) {
      // Enqueue all ready steps up to the concurrency cap.
      for (const step of wf.steps) {
        if (started.has(step.id)) continue;
        if (inflight.size >= concurrency) break;
        if (this.opts.signal?.aborted) {
          started.add(step.id);
          skipStep(step.id, "cancelled");
          continue;
        }
        // Hard budget stop: do not START new work once a limit is breached.
        if (this.opts.budgetGuard?.exceeded) {
          started.add(step.id);
          skipStep(step.id, this.opts.budgetGuard.reason ?? "budget exhausted");
          continue;
        }
        const unres = unresolved.get(step.id)!;
        if (unres.size > 0) continue;

        // All deps finished. Decide: run, skip (upstream failed/skipped), or gate.
        const depStatuses = (step.needs ?? []).map((d) => state.get(d)?.status);
        // A failed or timed-out dependency blocks unless it opted into
        // `continueOnError` (best-effort steps must not sink the graph).
        const blockingDep = (step.needs ?? []).find((d) => {
          const depStatus = state.get(d)?.status;
          if (depStatus !== "failed" && depStatus !== "timeout") return false;
          return !stepById.get(d)?.continueOnError;
        });
        if (blockingDep) {
          started.add(step.id);
          skipStep(step.id, `upstream ${state.get(blockingDep)?.status ?? "failed"}`);
          continue;
        }
        if (depStatuses.some((s) => s === "skipped")) {
          started.add(step.id);
          skipStep(step.id, "upstream skipped");
          continue;
        }

        // Evaluate `when` gate with the base context.
        if (step.when && !step.when(ctxOf(step, 0))) {
          started.add(step.id);
          skipStep(step.id, "when() gate returned false");
          continue;
        }

        started.add(step.id);
        void startStep(step);
      }

      if (inflight.size === 0) {
        // Nothing running. If any step is still pending-and-ready we'd have
        // started it above; so either we're done or we're deadlocked.
        const stillPending = wf.steps.filter((s) => state.get(s.id)!.status === "pending");
        if (stillPending.length === 0) break;
        // Deadlock guard (shouldn't happen post-validation, but be safe).
        for (const s of stillPending) skipStep(s.id, "unreachable (deps never resolved)");
        break;
      }

      await Promise.race(inflight.values());

      // Steps that resolve without real I/O (mock provider, run() functions)
      // chain microtasks, which would starve timers, sockets and the abort
      // signal until the whole run finished. Yield a macrotask periodically so
      // a CLI signal or a UI cancel/poll request is processed mid-run.
      iterations += 1;
      if (iterations % 50 === 0) await new Promise<void>((r) => setImmediate(r));
    }

    await Promise.allSettled(inflight.values());

    const steps = wf.steps.map((s) => state.get(s.id)!);
    const anyFailed = steps.some((s) => s.status === "failed" || s.status === "timeout");
    const anySuccess = steps.some((s) => s.status === "success");
    // A cancelled run is not a success, even when every step that had already
    // finished succeeded: the workflow did not complete.
    const anyCancelled = steps.some((s) => s.status === "skipped" && /cancel/i.test(s.error ?? ""));
    const status: RunResult["status"] = anyCancelled
      ? "cancelled"
      : anyFailed
        ? anySuccess
          ? "partial"
          : "failed"
        : "success";

    const totals = steps.reduce(
      (acc, s) => ({
        input: acc.input + (s.inputTokens ?? 0),
        output: acc.output + (s.outputTokens ?? 0),
        cost: acc.cost + (s.costUsd ?? 0),
      }),
      { input: 0, output: 0, cost: 0 },
    );

    const outputs: Record<string, string> = {};
    for (const s of steps) outputs[s.id] = s.output;

    this.opts.provenance?.finish(status, {
      input: totals.input,
      output: totals.output,
      cost: totals.cost,
      durationMs: Date.now() - t0,
    });

    const result: RunResult = {
      workflow: wf.name,
      status,
      steps,
      durationMs: Date.now() - t0,
      totalInputTokens: totals.input,
      totalOutputTokens: totals.output,
      totalCostUsd: totals.cost,
      outputs,
    };
    emit({ type: "run:end", status, ms: result.durationMs, message: status });
    await this.opts.hooks?.trigger({
      phase: "run:end",
      runId,
      data: { workflow: wf.name, status, durationMs: result.durationMs, costUsd: result.totalCostUsd },
    });
    return result;
  }

  private async executeStep(
    step: StepDef,
    wf: WorkflowDef,
    emit: (e: EngineEvent) => void,
    ctxForAttempt: (attempt: number) => StepContext,
    runId: string,
  ): Promise<StepResult> {
    const st: StepResult = {
      id: step.id,
      status: "pending",
      output: "",
      attempts: 0,
      durationMs: 0,
    };
    const t0 = Date.now();
    const retries = step.retries ?? 0;
    const maxAttempts = retries + 1;
    emit({ type: "step:start", stepId: step.id, attempt: 1 });

    // A hook may VETO the step. A vetoed step is skipped (not failed) so the
    // rest of the workflow still resolves.
    const startHook = await this.opts.hooks?.trigger({
      phase: "step:start",
      runId,
      stepId: step.id,
      data: { agent: step.agent },
    });
    if (startHook?.blocked) {
      st.status = "skipped";
      st.error = startHook.reason;
      st.durationMs = Date.now() - t0;
      emit({ type: "step:skip", stepId: step.id, message: startHook.reason });
      return st;
    }

    let lastError = "";
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      st.attempts = attempt;
      if (attempt > 1) {
        const backoff = delayFor(attempt - 1, policyFromRetries(retries, step.retryPolicy));
        emit({ type: "step:retry", stepId: step.id, attempt, message: lastError });
        await this.opts.hooks?.trigger({
          phase: "step:retry",
          runId,
          stepId: step.id,
          data: { attempt, error: lastError },
        });
        try {
          await abortableSleep(backoff, this.opts.signal);
        } catch (err) {
          if (err instanceof CancelledError) {
            st.status = "skipped";
            st.error = "cancelled during retry backoff";
            st.durationMs = Date.now() - t0;
            emit({ type: "step:skip", stepId: step.id, message: st.error });
            return st;
          }
          throw err;
        }
      }
      const attemptCtl = attemptSignal(step.timeoutMs);
      try {
        const output = await this.invokeTool(
          step,
          { ...ctxForAttempt(attempt), signal: attemptCtl.signal },
          wf,
          emit,
          runId,
        );
        st.output = output.text;
        // A step that honours ctx.signal may return cleanly right as the
        // deadline fires. The deadline still passed, so the result is a
        // timeout, not a success.
        if (attemptCtl.timedOut()) {
          throw new TimeoutError(`Step '${step.id}' timed out after ${step.timeoutMs}ms`);
        }
        st.status = "success";
        st.inputTokens = output.inputTokens;
        st.outputTokens = output.outputTokens;
        st.costUsd = output.costUsd;
        st.promptHash = output.promptHash;
        st.inputHash = output.inputHash;
        st.durationMs = Date.now() - t0;
        emit({ type: "step:end", stepId: step.id, status: "success", ms: st.durationMs });
        await this.opts.hooks?.trigger({
          phase: "step:end",
          runId,
          stepId: step.id,
          data: { status: "success", output: st.output, costUsd: st.costUsd },
        });
        return st;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        if (err instanceof ToolBlockedError) {
          // A vetoed action is a hard stop: retrying would just be denied again.
          st.status = "failed";
          st.error = lastError;
          st.durationMs = Date.now() - t0;
          emit({ type: "step:end", stepId: step.id, status: "failed", ms: st.durationMs });
          await this.opts.hooks?.trigger({
            phase: "step:end",
            runId,
            stepId: step.id,
            data: { status: "failed", error: lastError },
          });
          return st;
        }
        if (err instanceof CancelledError) {
          st.status = "skipped";
          st.error = lastError;
          st.durationMs = Date.now() - t0;
          emit({ type: "step:skip", stepId: step.id, message: lastError });
          return st;
        }
        // The step's own deadline fired: either withTimeout rejected, or the
        // executor honoured ctx.signal and rejected with its abort error.
        if (err instanceof TimeoutError || attemptCtl.timedOut()) {
          st.status = "timeout";
          st.error = err instanceof TimeoutError ? lastError : `Step '${step.id}' timed out after ${step.timeoutMs}ms`;
          st.durationMs = Date.now() - t0;
          emit({ type: "step:end", stepId: step.id, status: "timeout", ms: st.durationMs });
          await this.opts.hooks?.trigger({
            phase: "step:end",
            runId,
            stepId: step.id,
            data: { status: "timeout", error: st.error },
          });
          return st;
        }
        // A policy can veto retries for errors that will never recover
        // (e.g. a 401 auth failure). Stop immediately in that case.
        const shouldRetry = policyFromRetries(retries, step.retryPolicy).shouldRetry;
        if (shouldRetry && !shouldRetry(err)) break;
      } finally {
        attemptCtl.dispose();
      }
    }

    st.status = "failed";
    st.error = lastError;
    st.durationMs = Date.now() - t0;
    emit({ type: "step:end", stepId: step.id, status: "failed", ms: st.durationMs });
    await this.opts.hooks?.trigger({
      phase: "step:end",
      runId,
      stepId: step.id,
      data: { status: "failed", error: lastError },
    });
    return st;
  }

  /**
   * Run one attempt of a step as a tool invocation: `tool:pre` gates it (the
   * policy guard, or any hook, can veto) and `tool:post` observes the outcome.
   * A veto fails the step immediately - a denied action is never retried.
   */
  private async invokeTool(
    step: StepDef,
    ctx: StepContext,
    wf: WorkflowDef,
    emit: (e: EngineEvent) => void,
    runId: string,
  ): Promise<{ text: string; inputTokens: number; outputTokens: number; costUsd: number; promptHash: string; inputHash: string }> {
    const action = stepAction(step);
    const pre = await this.opts.hooks?.trigger({
      phase: "tool:pre",
      runId,
      stepId: step.id,
      tool: action.tool,
      data: { action },
    });
    if (pre?.blocked) {
      const reason = pre.reason ?? `tool '${action.tool ?? "unknown"}' blocked by hook`;
      this.recordToolCall(step, action, false, reason);
      throw new ToolBlockedError(reason);
    }
    try {
      assertNotAborted(this.opts.signal);
      const out = await this.runOnce(step, ctx, wf, emit);
      this.recordToolCall(step, action, true);
      await this.opts.hooks?.trigger({
        phase: "tool:post",
        runId,
        stepId: step.id,
        tool: action.tool,
        data: { action, ok: true, output: out.text },
      });
      return out;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.recordToolCall(step, action, false, message);
      await this.opts.hooks?.trigger({
        phase: "tool:post",
        runId,
        stepId: step.id,
        tool: action.tool,
        data: { action, ok: false, error: message },
      });
      throw err;
    }
  }

  /** Feed the provenance record's tool-call history (attached per step). */
  private recordToolCall(step: StepDef, action: StepAction, ok: boolean, detail?: string): void {
    this.opts.provenance?.addToolCall({
      tool: action.tool ?? "unknown",
      at: new Date().toISOString(),
      ok,
      detail: detail ? `${step.id}: ${detail}` : step.id,
    });
  }

  private async runOnce(
    step: StepDef,
    ctx: StepContext,
    wf: WorkflowDef,
    emit: (e: EngineEvent) => void,
  ): Promise<{ text: string; inputTokens: number; outputTokens: number; costUsd: number; promptHash: string; inputHash: string }> {
    const exec = async (): Promise<{ text: string; inputTokens: number; outputTokens: number; costUsd: number; promptHash: string; inputHash: string }> => {
      // Rate limiting + circuit breaking wrap every unit of work.
      if (this.opts.limiter) await this.opts.limiter.waitFor(1, 30_000);
      if (this.opts.breaker && !this.opts.breaker.allow()) {
        throw new Error("Circuit breaker is open - provider calls are temporarily blocked");
      }
      if (!step.run && !this.opts.provider) {
        throw new Error(`Step '${step.id}' has no run() and no provider is configured`);
      }
      try {
        if (step.run) {
          const text = await step.run(ctx);
          this.opts.breaker?.recordSuccess();
          return { text, inputTokens: 0, outputTokens: 0, costUsd: 0, promptHash: "", inputHash: "" };
        }
        const rawPrompt =
          typeof step.prompt === "function" ? step.prompt(ctx) : (step.prompt ?? "");
        // {{var}} placeholders resolve from run inputs and upstream outputs.
        const visibleInputs = { ...ctx.inputs, ...ctx.outputs };
        const prompt = renderTemplate(rawPrompt, visibleInputs).text;
        const promptHash = sha256(prompt);
        const inputHash = sha256(visibleInputs);
        const cm = new ContextManager({
          maxTokens: step.maxInputTokens ?? wf.budget?.maxTokens ?? 200_000,
          compactionThreshold: 0.85,
          provider: this.opts.provider,
          model: this.opts.model,
        });
        // Inject the named agent's instructions as the system prompt, if provided.
        const system = step.agent ? this.opts.agents?.[step.agent] : undefined;
        const text = await cm.complete(prompt, { system, signal: ctx.signal });
        this.opts.breaker?.recordSuccess();
        const u = cm.usage();
        return { text, inputTokens: u.inputTokens, outputTokens: u.outputTokens, costUsd: u.costUsd, promptHash, inputHash };
      } catch (err) {
        this.opts.breaker?.recordFailure();
        throw err;
      }
    };

    if (!step.timeoutMs) return exec();
    return withTimeout(exec(), step.timeoutMs, `Step '${step.id}' timed out after ${step.timeoutMs}ms`);
  }
}

/** What a step does, for the `tool:pre` gate. */
function stepAction(step: StepDef): StepAction {
  if (step.action) return step.action;
  return step.run ? { tool: "exec" } : { tool: "llm" };
}

/** A `tool:pre` hook vetoed the step's action. Never retried. */
export class ToolBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolBlockedError";
  }
}

class TimeoutError extends Error {}
function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new TimeoutError(message)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/**
 * The per-attempt abort signal handed to step executors as `ctx.signal`. It
 * fires when the step's own `timeoutMs` deadline passes, so long-running work
 * (and provider HTTP calls) can stop instead of running invisibly after the
 * engine has already given up on it. Without a timeout it is undefined.
 */
function attemptSignal(timeoutMs?: number): {
  signal?: AbortSignal;
  timedOut: () => boolean;
  dispose: () => void;
} {
  if (!timeoutMs) return { signal: undefined, timedOut: () => false, dispose: () => {} };
  const controller = new AbortController();
  let fired = false;
  const timer = setTimeout(() => {
    fired = true;
    controller.abort(new Error(`step timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  // Never keep the process alive just for a deadline timer.
  timer.unref?.();
  return {
    signal: controller.signal,
    timedOut: () => fired,
    dispose: () => clearTimeout(timer),
  };
}
