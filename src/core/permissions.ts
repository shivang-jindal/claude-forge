/**
 * Least-privilege permission engine.
 *
 * A tool may only do what it has been granted. Sensitive actions require an
 * explicit, user-visible approval before they run. Nothing is allowed by
 * silence: the default is deny, and every decision carries a reason that can
 * be shown to the user.
 */

export type Risk = "low" | "medium" | "high";

export interface PermissionRequest {
  tool: string;
  action: string;
  resource?: string;
  risk?: Risk;
}

export interface PermissionDecision {
  allowed: boolean;
  needsApproval: boolean;
  reason: string;
  rule?: string;
}

export interface Grant {
  tool: string;
  /** `"*"` grants every action for the tool. */
  actions: string[];
  /** Optional resource prefix. `"*"` for all resources. */
  resources?: string[];
}

export interface PermissionOptions {
  /** Default when no grant matches. Default: deny. */
  default?: "allow" | "deny";
  grants?: Grant[];
  /** Actions that always require an explicit approval, even when granted. */
  approvalRequired?: string[];
}

export class Permissions {
  private readonly grants: Grant[];
  private readonly approvalRequired: Set<string>;
  private readonly defaultAllow: boolean;
  private readonly sessionApprovals = new Set<string>();

  constructor(opts: PermissionOptions = {}) {
    this.defaultAllow = opts.default === "allow";
    this.grants = [...(opts.grants ?? [])];
    this.approvalRequired = new Set(opts.approvalRequired ?? []);
  }

  private key(req: PermissionRequest): string {
    return `${req.tool}:${req.action}:${req.resource ?? "*"}`;
  }

  check(req: PermissionRequest): PermissionDecision {
    const matching = this.grants.filter((g) =>
      g.tool === req.tool && (g.actions.includes("*") || g.actions.includes(req.action)),
    );
    const resourceMatch = matching.filter((g) => {
      const resources = g.resources ?? ["*"];
      return resources.includes("*") || resources.some((r) => (req.resource ?? "").startsWith(r));
    });

    if (!resourceMatch.length) {
      const sensitive = this.approvalRequired.has(req.action);
      const approved = this.sessionApprovals.has(this.key(req));
      // An approval gate blocks the action even under `default: "allow"`.
      // Returning allowed=true together with needsApproval=true would be
      // contradictory and would let the caller run an unapproved action.
      const blocked = sensitive && !approved;
      return {
        allowed: !blocked && (approved || this.defaultAllow),
        needsApproval: blocked,
        reason: blocked
          ? `${req.tool}:${req.action} requires explicit approval`
          : this.defaultAllow
            ? "no grant matched; default allow"
            : `denied: no grant for ${req.tool}:${req.action}`,
        rule: blocked ? "approval-gate" : "default",
      };
    }

    const needsApproval =
      this.approvalRequired.has(req.action) || resourceMatch.some((g) => this.approvalRequired.has(`${g.tool}:${g.actions.includes("*") ? "*" : req.action}`));
    const approved = this.sessionApprovals.has(this.key(req));

    if (needsApproval && !approved) {
      return {
        allowed: false,
        needsApproval: true,
        reason: `${req.tool}:${req.action} requires explicit approval`,
        rule: "approval-gate",
      };
    }
    return { allowed: true, needsApproval: false, reason: "granted", rule: "grant" };
  }

  /** Explicit user approval for one request. */
  approve(req: PermissionRequest): void {
    this.sessionApprovals.add(this.key(req));
  }

  /** Add a grant at runtime (used by `anvil permissions grant`). */
  grant(g: Grant): void {
    this.grants.push(g);
  }

  list(): Grant[] {
    return this.grants.map((g) => ({ ...g, actions: [...g.actions], resources: [...(g.resources ?? [])] }));
  }

  /** A safe default for a CLI: read-only filesystem, no network/exec. */
  static safeDefaults(): Permissions {
    return new Permissions({
      default: "deny",
      grants: [
        { tool: "fs", actions: ["read"], resources: ["./"] },
        { tool: "provider", actions: ["complete"] },
      ],
      approvalRequired: ["exec", "write", "delete", "network", "push", "force-push"],
    });
  }
}
