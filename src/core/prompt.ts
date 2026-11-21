/**
 * Prompt templating.
 *
 * Workflow steps can use `{{var}}` placeholders that resolve from the run's
 * inputs and from the outputs of prerequisite steps. Supports dot paths,
 * a `|` fallback, and a `!` prefix for "required" (missing required values
 * throw instead of rendering empty).
 *
 *   "Review {{files.main}} for {{issue || 'bugs'}}"
 *   "Summarize {{!input.document}}"   ← throws if missing
 *
 * Deliberately tiny: no conditionals, no loops, no code execution. A template
 * that needs control flow is a function, which StepDef.prompt already allows.
 */

export interface RenderResult {
  text: string;
  /** Placeholders that had no value (and no fallback). */
  unresolved: string[];
}

function getPath(obj: Record<string, unknown>, path: string): unknown {
  return path.split(".").reduce<unknown>((acc, key) => {
    if (acc && typeof acc === "object") return (acc as Record<string, unknown>)[key];
    return undefined;
  }, obj);
}

function stringify(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/**
 * Render a template. Unknown placeholders are left intact by default so a
 * typo is visible in the output rather than silently becoming an empty string.
 */
export function renderTemplate(
  template: string,
  vars: Record<string, unknown>,
): RenderResult {
  const unresolved: string[] = [];
  const text = template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_match, raw: string) => {
    let expr = raw.trim();
    let required = false;
    if (expr.startsWith("!")) {
      required = true;
      expr = expr.slice(1).trim();
    }

    let fallback: string | undefined;
    const pipe = expr.indexOf("|");
    if (pipe >= 0) {
      fallback = expr.slice(pipe + 1).trim().replace(/^['"]|['"]$/g, "");
      expr = expr.slice(0, pipe).trim();
    }

    const value = getPath(vars, expr);
    if (value !== undefined && value !== null && value !== "") return stringify(value);
    if (fallback !== undefined) return fallback;
    if (required) throw new Error(`Missing required template variable: ${expr}`);
    unresolved.push(expr);
    return `{{${raw}}}`;
  });
  return { text, unresolved };
}

/** Render and throw if anything was left unresolved. */
export function renderStrict(template: string, vars: Record<string, unknown>): string {
  const result = renderTemplate(template, vars);
  if (result.unresolved.length) {
    throw new Error(`Unresolved template variables: ${[...new Set(result.unresolved)].join(", ")}`);
  }
  return result.text;
}

/** List every placeholder in a template, without rendering. */
export function placeholders(template: string): string[] {
  const out = new Set<string>();
  for (const m of template.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)) {
    out.add(m[1].trim().replace(/^!?\s*/, "").split("|")[0].trim());
  }
  return [...out];
}
