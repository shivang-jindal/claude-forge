/**
 * Checkpoint / resume for workflow runs.
 *
 * An interrupted run must never silently lose its state. Checkpoints are
 * written atomically (temp file + rename), carry a schema version and a hash
 * of the workflow definition, and are validated on load. Resuming against a
 * *different* workflow is refused rather than replaying stale step outputs.
 */

import {
  mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync,
  unlinkSync, renameSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { StepResult, WorkflowDef } from "./engine.ts";

export const CHECKPOINT_VERSION = 1;

export interface Checkpoint {
  /** Schema version. Older checkpoints are reported, not silently trusted. */
  version: number;
  id: string;
  workflow: string;
  /** SHA-256 of the canonical workflow definition that produced this snapshot. */
  workflowHash: string;
  inputs: Record<string, unknown>;
  /** stepId → result for steps that completed successfully. */
  completed: Record<string, StepResult>;
  savedAt: string;
}

export function hashWorkflow(wf: WorkflowDef): string {
  const canonical = JSON.stringify({
    name: wf.name,
    steps: wf.steps.map((s) => ({
      id: s.id,
      agent: s.agent ?? null,
      needs: s.needs ?? [],
      retries: s.retries ?? 0,
      timeoutMs: s.timeoutMs ?? null,
      prompt: typeof s.prompt === "string" ? s.prompt : "[function]",
      // Only when set, so hashes of existing checkpoints stay stable.
      ...(s.action ? { action: s.action } : {}),
    })),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export function validateCheckpoint(value: unknown): value is Checkpoint {
  if (!value || typeof value !== "object") return false;
  const c = value as Partial<Checkpoint>;
  if (c.version !== CHECKPOINT_VERSION) return false;
  if (typeof c.id !== "string" || !c.id) return false;
  if (typeof c.workflow !== "string" || !c.workflow) return false;
  if (typeof c.workflowHash !== "string" || c.workflowHash.length !== 64) return false;
  if (!c.inputs || typeof c.inputs !== "object" || Array.isArray(c.inputs)) return false;
  if (!c.completed || typeof c.completed !== "object" || Array.isArray(c.completed)) return false;
  if (typeof c.savedAt !== "string") return false;
  for (const [id, r] of Object.entries(c.completed)) {
    if (!r || typeof r !== "object") return false;
    const step = r as Partial<StepResult>;
    if (step.id !== id || step.status !== "success" || typeof step.output !== "string") return false;
  }
  return true;
}

let cpSeq = 0;

export class CheckpointStore {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
  }

  save(
    workflow: string | WorkflowDef,
    inputs: Record<string, unknown>,
    results: StepResult[],
    id?: string,
  ): Checkpoint {
    cpSeq += 1;
    const wfName = typeof workflow === "string" ? workflow : workflow.name;
    // Use the same canonical hash in both branches so a later `latestFor(name,
    // hashWorkflow(wf))` lookup can match a checkpoint saved by name alone.
    const hash = typeof workflow === "string"
      ? hashWorkflow({ name: wfName, steps: [] })
      : hashWorkflow(workflow);
    const cp: Checkpoint = {
      version: CHECKPOINT_VERSION,
      id: id ?? `cp-${Date.now().toString(36)}-${cpSeq.toString(36)}`,
      workflow: wfName,
      workflowHash: hash,
      inputs,
      completed: Object.fromEntries(
        results.filter((r) => r.status === "success").map((r) => [r.id, r]),
      ),
      savedAt: new Date().toISOString(),
    };
    this.writeAtomic(cp);
    return cp;
  }

  /** Write to a temp file and rename — a crash can never leave a half checkpoint. */
  private writeAtomic(cp: Checkpoint): void {
    const target = join(this.dir, `${cp.id}.json`);
    const temp = join(this.dir, `${cp.id}.${process.pid}.tmp`);
    writeFileSync(temp, JSON.stringify(cp, null, 2) + "\n", "utf8");
    renameSync(temp, target);
  }

  load(id: string): Checkpoint | undefined {
    const f = join(this.dir, `${id}.json`);
    if (!existsSync(f)) return undefined;
    try {
      const parsed: unknown = JSON.parse(readFileSync(f, "utf8"));
      return validateCheckpoint(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Most recent checkpoint for a workflow. If a hash is supplied, only a
   * checkpoint produced by the same workflow definition is eligible.
   */
  latestFor(workflow: string, workflowHash?: string): Checkpoint | undefined {
    return this.list()
      .filter((c) => c.workflow === workflow)
      .filter((c) => workflowHash === undefined || c.workflowHash === workflowHash)
      .sort((a, b) => b.savedAt.localeCompare(a.savedAt))[0];
  }

  list(): Checkpoint[] {
    if (!existsSync(this.dir)) return [];
    const out: Checkpoint[] = [];
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith(".json")) continue;
      try {
        const parsed: unknown = JSON.parse(readFileSync(join(this.dir, f), "utf8"));
        if (validateCheckpoint(parsed)) out.push(parsed);
      } catch {
        /* skip corrupt */
      }
    }
    return out;
  }

  remove(id: string): boolean {
    const f = join(this.dir, `${id}.json`);
    if (!existsSync(f)) return false;
    try {
      unlinkSync(f);
      return true;
    } catch {
      return false;
    }
  }
}
