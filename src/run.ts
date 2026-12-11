import { AsyncLocalStorage } from "node:async_hooks";
import { ConfigError, NestedAttemptError, RollbackError } from "./errors.ts";
import { redactSecrets } from "./vault.ts";
import type { RollbackReport, Run, StepReport, StepStatus } from "./types.ts";

type AttemptState = {
  undos: Array<{ step: string; undo: () => Promise<unknown> }>;
  cleanups: Array<() => Promise<unknown>>;
};

type Scope = { parentStep?: StepReport; depth?: number; attempt?: AttemptState; sudo?: boolean };

export type RunOptions = {
  dryRun: boolean;
  secrets?: Record<string, string>;
  args?: readonly string[];
  onLog?: (msg: string) => void;
  onStep?: (step: StepReport, depth: number) => void;
};
export type RunReport = {
  steps: StepReport[];
  rollbacks: RollbackReport[];
  warnings: string[];
  logs: string[];
};

export function aggregateStatus(steps: readonly StepReport[], hasError = false): StepStatus {
  if (hasError || steps.some((step) => step.status === "failed")) return "failed";
  if (steps.some((step) => step.status === "changed")) return "changed";
  if (steps.some((step) => step.status === "planned")) return "planned";
  return "unchanged";
}

export class RunController {
  readonly run: Run;
  private readonly scope = new AsyncLocalStorage<Scope>();
  private readonly opts: RunOptions;
  private readonly report: RunReport = { steps: [], rollbacks: [], warnings: [], logs: [] };

  constructor(opts: RunOptions) {
    this.opts = opts;
    const secrets: Readonly<Record<string, string>> = Object.freeze({ ...(opts.secrets ?? {}) });
    const args: readonly string[] = Object.freeze([...(opts.args ?? [])]);
    const thisController = this;
    this.run = {
      dryRun: opts.dryRun,
      get inAttempt() { return Boolean(thisController.scope.getStore()?.attempt); },
      args,
      secrets,
      secret(name: string): string {
        if (!Object.hasOwn(secrets, name)) {
          throw new ConfigError(`Secret "${name}" is not defined`);
        }
        return secrets[name]!;
      },
      step: this.step.bind(this),
      sudo: async (fn) => this.scope.run({ ...this.scope.getStore(), sudo: true }, fn),
      attempt: this.attempt.bind(this),
      onUndo: this.onUndo.bind(this),
      log: this.log.bind(this),
    };
  }

  getReport(): RunReport {
    return this.report;
  }

  usesSudo(): boolean {
    return this.scope.getStore()?.sudo === true;
  }

  private log(message: string): void {
    const safe = redactSecrets(message, Object.values(this.run.secrets));
    this.report.logs.push(safe);
    this.opts.onLog?.(safe);
  }

  private async step<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const current = this.scope.getStore() ?? {};
    const depth = current.depth ?? 0;
    const node: StepReport = { name, status: "unchanged", duration: 0, steps: [] };
    (current.parentStep?.steps ?? this.report.steps).push(node);
    const started = performance.now();
    try {
      const value = await this.scope.run({ ...current, parentStep: node, depth: depth + 1 }, fn);
      if (value !== null && typeof value === "object" && "status" in value &&
          (value.status === "unchanged" || value.status === "planned" || value.status === "changed")) {
        node.status = value.status;
        if ("message" in value && typeof value.message === "string") node.message = value.message;
      } else {
        node.status = aggregateStatus(node.steps);
      }
      return value;
    } catch (err) {
      node.status = "failed";
      node.error = err;
      throw err;
    } finally {
      node.duration = performance.now() - started;
      this.opts.onStep?.(node, depth);
    }
  }

  private async attempt<T>(body: () => Promise<T>, restore?: () => Promise<unknown>): Promise<T> {
    const current = this.scope.getStore() ?? {};
    if (current.attempt) throw new NestedAttemptError();
    const attempt: AttemptState = { undos: [], cleanups: [] };
    try {
      return await this.scope.run({ ...current, attempt }, body);
    } catch (bodyError) {
      if (!this.opts.dryRun) {
        const rollbackErrors: unknown[] = [];
        const rollbacks: RollbackReport[] = [];
        let allSucceeded = true;
        for (const entry of attempt.undos.reverse()) {
          try {
            await entry.undo();
            rollbacks.push({ step: entry.step, ok: true });
          } catch (error) {
            allSucceeded = false;
            rollbackErrors.push(error);
            rollbacks.push({ step: entry.step, ok: false, error });
          }
        }
        if (attempt.undos.length > 0 && allSucceeded && restore) {
          try {
            await restore();
            rollbacks.push({ step: "restore", ok: true });
          } catch (error) {
            rollbackErrors.push(error);
            rollbacks.push({ step: "restore", ok: false, error });
          }
        }
        // Publish the outcome after restore so a host timeout cannot report a partial rollback as successful.
        this.report.rollbacks.push(...rollbacks);
        if (rollbackErrors.length) throw new RollbackError(bodyError, rollbackErrors);
      }
      throw bodyError;
    } finally {
      if (!this.opts.dryRun) {
        for (const cleanup of attempt.cleanups.reverse()) {
          try {
            await cleanup();
          } catch (error) {
            this.report.warnings.push(`Cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    }
  }

  private onUndo(undo: () => Promise<unknown>, cleanup?: () => Promise<unknown>): void {
    if (this.opts.dryRun) return;
    const current = this.scope.getStore();
    if (!current?.attempt) return;
    // Keep privileges for deferred actions without restoring the completed attempt or step.
    const withSudo = (fn: () => Promise<unknown>) => () =>
      this.scope.run({ ...this.scope.getStore(), sudo: current.sudo }, fn);
    current.attempt.undos.push({ step: current.parentStep?.name ?? "undo", undo: withSudo(undo) });
    if (cleanup) current.attempt.cleanups.push(withSudo(cleanup));
  }
}

export function createRun(opts: RunOptions) {
  const controller = new RunController(opts);
  return {
    run: controller.run,
    getReport: () => controller.getReport(),
    usesSudo: () => controller.usesSudo(),
  };
}
