/**
 * Cooperative Ctrl+C handling for CLI runs.
 *
 * The engine already understands AbortSignal cancellation: in-flight steps
 * finish, pending steps are skipped with an explicit reason, and the run is
 * reported as `cancelled` (never success). This installs the missing piece for
 * `anvil run`: the first SIGINT aborts the run so its state can be saved; a
 * second SIGINT force-exits (conventional code 130) for a step that will not
 * return.
 */

export interface SigintTarget {
  on(event: "SIGINT", listener: () => void): unknown;
  off(event: "SIGINT", listener: () => void): unknown;
}

export interface SigintOptions {
  /** Event source. Defaults to the Node process. */
  target?: SigintTarget;
  /** Where the notice is printed. Defaults to process.stdout. */
  write?: (text: string) => void;
  /** Called on the second SIGINT. Defaults to process.exit(exitCode). */
  onForce?: () => void;
  /** Exit code used by the default onForce. Default: 130. */
  exitCode?: number;
}

export interface SigintHandle {
  /** How many SIGINTs were seen. */
  readonly count: number;
  /** Remove the listener (call when the run is over). */
  dispose(): void;
}

export function installSigintCancel(controller: AbortController, opts: SigintOptions = {}): SigintHandle {
  const target = opts.target ?? (process as unknown as SigintTarget);
  const write = opts.write ?? ((text: string) => process.stdout.write(text));
  const onForce = opts.onForce ?? (() => process.exit(opts.exitCode ?? 130));
  let count = 0;

  const handler = (): void => {
    count += 1;
    if (count === 1) {
      write("\n⏸  cancel requested — finishing in-flight steps (Ctrl+C again to exit now)\n");
      controller.abort("SIGINT");
      return;
    }
    onForce();
  };

  target.on("SIGINT", handler);
  return {
    get count() {
      return count;
    },
    dispose: () => target.off("SIGINT", handler),
  };
}
