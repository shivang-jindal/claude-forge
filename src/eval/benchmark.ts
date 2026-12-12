/**
 * Benchmark runner.
 *
 * Runs the same dataset against one or more comparable implementations,
 * applies configurable graders, and reports pass/fail, latency, tokens and
 * cost. Costs computed from a pricing table or a mock are labelled as
 * estimates; only an explicitly billed amount is presented as measured.
 *
 * Cases that need judgement go into a durable human-review queue — the engine
 * never decides for itself whether a borderline answer is correct.
 */

import { createHash } from "node:crypto";
import { resolveGrader, type GraderSpec, type GradeResult } from "./graders.ts";

export interface BenchmarkCase {
  id: string;
  input: string;
  expected: string;
  /** Optional per-case label for grouping in the report. */
  tag?: string;
}

export interface BenchmarkOptions {
  dataset: BenchmarkCase[];
  /** The implementation under test. Return text, or text + cost metadata. */
  run: (input: string, caseId: string) => Promise<BenchmarkOutput> | BenchmarkOutput;
  graders?: GraderSpec[];
  trials?: number;
  /** Label for this implementation, used when comparing versions. */
  label?: string;
  /** Clock for deterministic latency tests. */
  now?: () => number;
}

export interface BenchmarkOutput {
  text: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  /** Set true when the cost is an estimate rather than a billed amount. */
  costIsEstimate?: boolean;
}

export interface BenchmarkCaseResult {
  id: string;
  tag?: string;
  passed: boolean;
  trials: number;
  passedTrials: number;
  passRate: number;
  avgLatencyMs: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  costIsEstimate: boolean;
  grades: Array<GradeResult & { trial: number }>;
  /** True when a human should look at this case. */
  needsReview: boolean;
}

export interface BenchmarkReport {
  schemaVersion: 1;
  label: string;
  ranAt: string;
  datasetHash: string;
  caseCount: number;
  trials: number;
  graders: string[];
  passAt1: number;
  avgLatencyMs: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  costUsd: number;
  /** True when any cost figure came from a mock or an estimate. */
  costIsEstimate: boolean;
  cases: BenchmarkCaseResult[];
  reviewQueue: ReviewItem[];
}

export interface ReviewItem {
  caseId: string;
  reason: string;
  output: string;
  expected: string;
  status: "pending" | "approved" | "rejected";
  decidedAt?: string;
  decidedBy?: string;
}

/** Stable SHA-256 fingerprint of the dataset that produced a report. */
function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function runBenchmark(opts: BenchmarkOptions): Promise<BenchmarkReport> {
  const trials = Math.max(1, opts.trials ?? 1);
  const graders = (opts.graders ?? ["contains"]).map(resolveGrader);
  const now = opts.now ?? Date.now;
  const cases: BenchmarkCaseResult[] = [];
  const reviewQueue: ReviewItem[] = [];

  for (const c of opts.dataset) {
    let passedTrials = 0;
    let latency = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let costUsd = 0;
    let costIsEstimate = false;
    const grades: Array<GradeResult & { trial: number }> = [];
    let lastOutput = "";

    for (let t = 0; t < trials; t++) {
      const start = now();
      let out: BenchmarkOutput;
      try {
        out = await opts.run(c.input, c.id);
      } catch (err) {
        out = { text: "" };
        grades.push({ trial: t, passed: false, score: 0, reason: `runner threw: ${err instanceof Error ? err.message : String(err)}` });
        latency += now() - start;
        continue;
      }
      latency += now() - start;
      lastOutput = out.text;
      inputTokens += out.inputTokens ?? 0;
      outputTokens += out.outputTokens ?? 0;
      costUsd += out.costUsd ?? 0;
      if (out.costIsEstimate) costIsEstimate = true;

      let passed = true;
      for (const g of graders) {
        const result = await g(out.text, c.expected, { id: c.id });
        grades.push({ trial: t, ...result });
        if (!result.passed) passed = false;
      }
      if (passed) passedTrials += 1;
    }

    const passRate = passedTrials / trials;
    const needsReview = passRate > 0 && passRate < 1; // flaky cases need a human
    if (needsReview) {
      reviewQueue.push({
        caseId: c.id,
        reason: `inconsistent: ${passedTrials}/${trials} trials passed`,
        output: lastOutput,
        expected: c.expected,
        status: "pending",
      });
    }
    cases.push({
      id: c.id,
      tag: c.tag,
      passed: passRate === 1,
      trials,
      passedTrials,
      passRate,
      avgLatencyMs: latency / trials,
      inputTokens,
      outputTokens,
      costUsd,
      costIsEstimate,
      grades,
      needsReview,
    });
  }

  const totalInput = cases.reduce((a, c) => a + c.inputTokens, 0);
  const totalOutput = cases.reduce((a, c) => a + c.outputTokens, 0);
  const totalCost = cases.reduce((a, c) => a + c.costUsd, 0);
  const avgLatency = cases.length ? cases.reduce((a, c) => a + c.avgLatencyMs, 0) / cases.length : 0;

  return {
    schemaVersion: 1,
    label: opts.label ?? "unnamed",
    ranAt: new Date().toISOString(),
    datasetHash: hash(opts.dataset),
    caseCount: cases.length,
    trials,
    graders: graders.map((_, i) => String((opts.graders ?? ["contains"])[i])),
    passAt1: cases.length ? cases.reduce((a, c) => a + c.passRate, 0) / cases.length : 0,
    avgLatencyMs: avgLatency,
    totalInputTokens: totalInput,
    totalOutputTokens: totalOutput,
    costUsd: totalCost,
    costIsEstimate: cases.some((c) => c.costIsEstimate),
    cases,
    reviewQueue,
  };
}

export interface BenchmarkComparison {
  before: string;
  after: string;
  passDelta: number;
  latencyDeltaMs: number;
  costDelta: number;
  improved: string[];
  regressed: string[];
}

export function compareBenchmarks(before: BenchmarkReport, after: BenchmarkReport): BenchmarkComparison {
  const beforeById = new Map(before.cases.map((c) => [c.id, c]));
  const afterById = new Map(after.cases.map((c) => [c.id, c]));
  const improved: string[] = [];
  const regressed: string[] = [];
  for (const [id, a] of afterById) {
    const b = beforeById.get(id);
    if (!b) continue;
    if (a.passRate > b.passRate) improved.push(id);
    if (a.passRate < b.passRate) regressed.push(id);
  }
  return {
    before: before.label,
    after: after.label,
    passDelta: after.passAt1 - before.passAt1,
    latencyDeltaMs: after.avgLatencyMs - before.avgLatencyMs,
    costDelta: after.costUsd - before.costUsd,
    improved,
    regressed,
  };
}

export function formatBenchmark(report: BenchmarkReport): string {
  const lines = [
    `Benchmark: ${report.label}  (${report.caseCount} cases × ${report.trials} trials)`,
    `pass@1:  ${report.passAt1.toFixed(3)}`,
    `latency: ${report.avgLatencyMs.toFixed(0)} ms avg`,
    `tokens:  ${report.totalInputTokens} in / ${report.totalOutputTokens} out`,
    `cost:    $${report.costUsd.toFixed(4)}${report.costIsEstimate ? "  (ESTIMATE — not a billed amount)" : "  (provider-reported)"}`,
    `review:  ${report.reviewQueue.length} case(s) need human review`,
    "",
  ];
  for (const c of report.cases) {
    const mark = c.needsReview ? "?" : c.passed ? "+" : "-";
    lines.push(`  ${mark} ${c.id.padEnd(20)} ${c.passedTrials}/${c.trials}  ${c.avgLatencyMs.toFixed(0)}ms`);
  }
  return lines.join("\n");
}
