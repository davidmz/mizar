import { performance } from "node:perf_hooks";
import { ConfigError, HostTimeoutError, PluginConflictError } from "./errors.ts";
import { detectLanguage, t } from "./i18n.ts";
import { createBaseHost } from "./host.ts";
import { attachPlugins } from "./plugin.ts";
import { aptPlugin } from "./plugins/apt.ts";
import { factsPlugin } from "./plugins/facts.ts";
import { filesPlugin } from "./plugins/files.ts";
import { createHttpPlugin } from "./plugins/http.ts";
import { createSystemPlugin } from "./plugins/system.ts";
import { createSystemdPlugin } from "./plugins/systemd.ts";
import { usersPlugin } from "./plugins/users.ts";
import { promptHidden } from "./prompt.ts";
import { formatReport, formatStepLine } from "./report.ts";
import { aggregateStatus, createRun } from "./run.ts";
import { createPassphraseResolver, formatHostLabel, parseHostSpec } from "./ssh/auth.ts";
import { connectSsh, type SshClient } from "./ssh/client.ts";
import { registerSecretsRecord } from "./vault.ts";
import type { CliContext, Host, HostConfig, MergePlugins, Plugin, Report, Run, ScenarioOptions } from "./types.ts";
import { CLI_CONTEXT_SYMBOL } from "./types.ts";

export function getCliContext(): CliContext | undefined {
  return (globalThis as Record<PropertyKey, unknown>)[CLI_CONTEXT_SYMBOL] as CliContext | undefined;
}

export async function runScenario<P extends readonly Plugin[] = []>(
  fn: (h: Host & MergePlugins<P>, run: Run) => Promise<void>,
  opts?: ScenarioOptions<P>,
  internal?: { connect?: (cfg: HostConfig) => Promise<SshClient>; promptPassword?: (prompt: string) => Promise<string> },
): Promise<Report> {
  const cli = getCliContext();
  const hosts = opts?.hosts ? opts.hosts.map(parseHostSpec) : (cli?.hosts ?? []);
  const dryRun = opts?.dryRun ?? cli?.dryRun ?? false;
  const lang = opts?.lang ?? cli?.lang ?? detectLanguage();
  const secrets: Record<string, string> = { ...(cli?.secrets ?? {}), ...(opts?.secrets ?? {}) };
  registerSecretsRecord(secrets);
  const args = opts?.args ?? cli?.args ?? [];
  const concurrency = opts?.concurrency ?? cli?.concurrency ?? 5;
  const timeout = opts?.timeout ?? cli?.timeout;
  const failFast = opts?.failFast ?? cli?.failFast ?? false;
  const progressOpt = opts?.progress ?? (cli !== undefined);
  const emitProgress = typeof progressOpt === "function"
    ? progressOpt
    : progressOpt
      ? (cli?.output ?? ((text: string) => process.stdout.write(text + "\n")))
      : undefined;
  const plugins = opts?.plugins ?? ([] as unknown as P);
  if (hosts.length === 0) throw new ConfigError(t(lang, "cli.missingHosts"));
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new ConfigError("Concurrency must be a positive integer");
  if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) {
    throw new ConfigError("Timeout must be a positive number");
  }

  const started = performance.now();
  const hostReports: (Report["hosts"][number] | undefined)[] = new Array(hosts.length);
  let nextHost = 0;
  let stopLaunching = false;
  let fatalPluginError: PluginConflictError | undefined;
  const promptPassword = internal?.promptPassword ?? cli?.promptPassword ?? (process.stdin.isTTY ? promptHidden : undefined);
  const passphraseCache = cli ? (cli.keyPassphrases ??= new Map<string, string>()) : new Map<string, string>();
  const resolvePassphrase = promptPassword ? createPassphraseResolver({ promptPassword, lang, cache: passphraseCache }) : undefined;
  const connect = internal?.connect ?? ((cfg: HostConfig, connectTimeout?: number) =>
    connectSsh(cfg, { resolvePassphrase, connectTimeout }));
  const builtins = [factsPlugin, filesPlugin, aptPlugin, createSystemdPlugin(lang), createSystemPlugin(lang), createHttpPlugin(lang), usersPlugin];

  async function executeHost(hostConfig: HostConfig, index: number): Promise<void> {
    const hostLabel = formatHostLabel(hostConfig);
    const hostStarted = performance.now();
    const runController = createRun({
      dryRun,
      secrets,
      args,
      ...(emitProgress
        ? {
          onStep: (step, depth) => emitProgress(formatStepLine(hostLabel, step, lang, depth)),
          onLog: (msg) => emitProgress(`[${hostLabel}] ${msg}`),
        }
        : {}),
    });
    let closeConnection: (() => Promise<void>) | undefined;
    let error: unknown;
    let attachingPlugins = false;
    try {
      if (emitProgress) runController.run.log(t(lang, "progress.hostStart"));
      const { closeConnection: close, ...baseHost } = createBaseHost({
        name: hostLabel,
        client: await connect(hostConfig),
        connect: (connectTimeout) => connect(hostConfig, connectTimeout),
        usesSudo: runController.usesSudo,
        dryRun,
        lang,
      });
      closeConnection = close;
      attachingPlugins = true;
      const host = attachPlugins(baseHost, runController.run, builtins, plugins);
      attachingPlugins = false;
      const invoke = fn(host, runController.run);
      if (timeout === undefined) {
        await invoke;
      } else {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            invoke,
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => reject(new HostTimeoutError(hostLabel, timeout)), timeout);
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }
    } catch (caught) {
      if (attachingPlugins && caught instanceof PluginConflictError) {
        fatalPluginError ??= caught;
        stopLaunching = true;
        return;
      }
      error = caught;
    } finally {
      if (closeConnection) {
        try {
          await closeConnection();
        } catch (caught) {
          error ??= caught;
        }
      }
    }

    const runReport = runController.getReport();
    hostReports[index] = {
      host: formatHostLabel(hostConfig),
      steps: runReport.steps,
      rollbacks: runReport.rollbacks,
      warnings: runReport.warnings,
      ...(error === undefined ? {} : { error }),
      status: aggregateStatus(runReport.steps, error !== undefined),
      duration: performance.now() - hostStarted,
    };
    if (failFast && error !== undefined) stopLaunching = true;
  }

  async function worker(): Promise<void> {
    while (!stopLaunching) {
      const index = nextHost++;
      if (index >= hosts.length) return;
      const host = hosts[index];
      if (host) await executeHost(host, index);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, hosts.length) }, () => worker()));
  if (fatalPluginError) throw fatalPluginError;
  const report: Report = {
    dryRun,
    ok: hostReports.every((host) => host !== undefined && host.status !== "failed"),
    duration: performance.now() - started,
    hosts: hostReports.filter((host): host is Report["hosts"][number] => host !== undefined),
  };
  if (cli !== undefined) {
    cli.reports.push(report);
    (cli.output ?? ((text) => process.stdout.write(text + "\n")))(formatReport(report, lang));
  }
  return report;
}

export function scenario<P extends readonly Plugin[] = []>(
  fn: (h: Host & MergePlugins<P>, run: Run) => Promise<void>,
  opts?: ScenarioOptions<P>,
): Promise<Report> {
  return runScenario(fn, opts);
}
