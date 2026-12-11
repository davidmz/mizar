import { RollbackError } from "./errors.ts";
import { statusLabel, t } from "./i18n.ts";
import type { HostReport, Language, Report, StepReport } from "./types.ts";
import { redactSecrets } from "./vault.ts";

export function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(2)}s`;
}

export function formatError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  if (err instanceof RollbackError && err.cause !== undefined) {
    const cause = formatError(err.cause);
    return err.message.includes(cause) ? err.message : `${err.message} (cause: ${cause})`;
  }
  return err.message;
}

function formatStep(step: StepReport, lang: Language, depth: number): string[] {
  const indent = "  ".repeat(depth);
  const details = [step.message, step.error === undefined ? undefined : formatError(step.error)]
    .filter((value): value is string => value !== undefined);
  const detail = details.length > 0 ? `: ${details.join("; ")}` : "";
  const lines = [`${indent}- [${statusLabel(lang, step.status)}] ${step.name}${detail} (${formatDuration(step.duration)})`];
  for (const child of step.steps) lines.push(...formatStep(child, lang, depth + 1));
  return lines;
}

export function formatStepLine(host: string, step: StepReport, lang: Language, depth = 0): string {
  const indent = "  ".repeat(depth);
  const details = [step.message, step.error === undefined ? undefined : formatError(step.error)]
    .filter((value): value is string => value !== undefined);
  const detail = details.length > 0 ? `: ${details.join("; ")}` : "";
  return redactSecrets(
    `[${host}] ${indent}[${statusLabel(lang, step.status)}] ${step.name}${detail} (${formatDuration(step.duration)})`,
  );
}

function formatHost(host: HostReport, lang: Language): string[] {
  const lines = [t(lang, "report.hostHeader", {
    host: host.host,
    status: statusLabel(lang, host.status),
    duration: formatDuration(host.duration),
  })];
  for (const step of host.steps) lines.push(...formatStep(step, lang, 1));

  if (host.rollbacks.length > 0) {
    lines.push(t(lang, host.rollbacks.every((rollback) => rollback.ok)
      ? "report.rollbackSucceeded"
      : "report.rollbackFailedTitle"));
    for (const rollback of host.rollbacks) {
      const message = rollback.ok
        ? t(lang, "report.rollbackOk", { step: rollback.step })
        : t(lang, "report.rollbackFailed", {
          step: rollback.step,
          error: formatError(rollback.error),
        });
      lines.push(`  - ${message}`);
    }
  }

  if (host.warnings.length > 0) {
    lines.push(t(lang, "report.warnings"));
    for (const warning of host.warnings) lines.push(`  - ${warning}`);
  }

  if (host.error !== undefined) {
    lines.push(`  ${t(lang, "report.error", { error: formatError(host.error) })}`);
  }
  return lines;
}

export function formatReport(report: Report, lang: Language): string {
  const lines = [t(lang, "report.header", {
    mode: t(lang, report.dryRun ? "mode.dryRun" : "mode.apply"),
    duration: formatDuration(report.duration),
  })];
  for (const host of report.hosts) lines.push(...formatHost(host, lang));
  const ok = report.hosts.filter((host) => host.status !== "failed").length;
  lines.push(t(lang, "report.summary", {
    ok,
    total: report.hosts.length,
    duration: formatDuration(report.duration),
  }));
  return redactSecrets(lines.join("\n"));
}
