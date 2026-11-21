/**
 * Eval diff — compare two eval results case by case.
 *
 * pass@1 alone hides which questions got better or worse. This produces a
 * readable delta: per-case flips, the aggregate change, and the biggest
 * regressions so a prompt change can be reviewed honestly.
 *
 * Works with any object shaped like a harness RunEvalResult (structural
 * typing), so it accepts results loaded from JSON files.
 */

export interface EvalCaseLike {
  id: string;
  trials: Array<{ passed: boolean; score?: number }>;
}

export interface EvalLike {
  passAt1: number;
  passAtK?: number;
  cases: EvalCaseLike[];
}

export interface CaseDelta {
  id: string;
  before: number;
  after: number;
  delta: number;
  flip: "improved" | "regressed" | "unchanged";
}

export interface EvalDiff {
  passAt1Before: number;
  passAt1After: number;
  delta: number;
  improved: CaseDelta[];
  regressed: CaseDelta[];
  unchanged: number;
  caseCount: number;
  summary: string;
}

function caseRate(c: EvalCaseLike): number {
  if (!c.trials.length) return 0;
  return c.trials.filter((t) => t.passed).length / c.trials.length;
}

export function diffEvals(before: EvalLike, after: EvalLike): EvalDiff {
  const afterById = new Map(after.cases.map((c) => [c.id, c]));
  const beforeById = new Map(before.cases.map((c) => [c.id, c]));
  const ids = new Set([...beforeById.keys(), ...afterById.keys()]);

  const deltas: CaseDelta[] = [];
  for (const id of ids) {
    const b = beforeById.get(id);
    const a = afterById.get(id);
    const beforeRate = b ? caseRate(b) : 0;
    const afterRate = a ? caseRate(a) : 0;
    const delta = afterRate - beforeRate;
    deltas.push({
      id,
      before: beforeRate,
      after: afterRate,
      delta,
      flip: delta > 0 ? "improved" : delta < 0 ? "regressed" : "unchanged",
    });
  }

  deltas.sort((x, y) => y.delta - x.delta || x.id.localeCompare(y.id));
  const improved = deltas.filter((d) => d.flip === "improved");
  const regressed = deltas.filter((d) => d.flip === "regressed");
  const unchanged = deltas.filter((d) => d.flip === "unchanged").length;
  const delta = after.passAt1 - before.passAt1;

  const summary = [
    `pass@1: ${before.passAt1.toFixed(3)} -> ${after.passAt1.toFixed(3)} (${delta >= 0 ? "+" : ""}${delta.toFixed(3)})`,
    `cases: ${improved.length} improved, ${regressed.length} regressed, ${unchanged} unchanged`,
    ...regressed.slice(0, 5).map((d) => `  REGRESSION ${d.id}: ${d.before.toFixed(2)} -> ${d.after.toFixed(2)}`),
  ].join("\n");

  return {
    passAt1Before: before.passAt1,
    passAt1After: after.passAt1,
    delta,
    improved,
    regressed,
    unchanged,
    caseCount: ids.size,
    summary,
  };
}
