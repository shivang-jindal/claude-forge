/**
 * Secret redaction.
 *
 * Model output, tool output and logs are untrusted. Before anything is shown
 * to a user or written to disk, obvious credentials are replaced with a
 * marker. This is a safety net, not a guarantee — novel secret formats will
 * not be caught, and the caller must still avoid logging secrets directly.
 */

export interface RedactionResult {
  text: string;
  /** Labels of the patterns that fired. */
  matched: string[];
}

const PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: "private-key", re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g },
  { name: "anthropic-key", re: /sk-ant-[A-Za-z0-9_-]{20,}/g },
  { name: "openai-key", re: /\bsk-[A-Za-z0-9_-]{20,}/g },
  { name: "aws-access-key", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { name: "slack-token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: "jwt", re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { name: "generic-secret", re: /\b(?:secret|password|passwd|api[_-]?key|token)\s*[:=]\s*["']?[A-Za-z0-9_\-\/+=]{8,}["']?/gi },
  { name: "bearer", re: /\bBearer\s+[A-Za-z0-9_\-.+/=]{12,}/gi },
];

export function redactSecrets(text: string): RedactionResult {
  const matched: string[] = [];
  let out = text;
  for (const { name, re } of PATTERNS) {
    re.lastIndex = 0;
    if (re.test(out)) {
      matched.push(name);
      re.lastIndex = 0;
      out = out.replace(re, `[REDACTED:${name}]`);
    }
  }
  return { text: out, matched };
}

/** Redact inside a structured object's string values, recursively. */
export function redactObject<T>(value: T): { value: T; matched: string[] } {
  const matched = new Set<string>();
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      const r = redactSecrets(v);
      r.matched.forEach((m) => matched.add(m));
      return r.text;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, val]) => [k, walk(val)]));
    }
    return v;
  };
  return { value: walk(value) as T, matched: [...matched] };
}

/** True when text contains something that looks like a credential. */
export function hasSecrets(text: string): boolean {
  return redactSecrets(text).matched.length > 0;
}
