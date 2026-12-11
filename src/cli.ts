import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { CommandError, ConfigError, VaultError } from "./errors.ts";
import { detectLanguage, t } from "./i18n.ts";
import { promptHidden } from "./prompt.ts";
import { formatDuration, formatError } from "./report.ts";
import { runScenario } from "./scenario.ts";
import { formatCommand } from "./shell.ts";
import { parseHostSpec } from "./ssh/auth.ts";
import type { SshClient } from "./ssh/client.ts";
import type { CliContext, Command, HostConfig, Language } from "./types.ts";
import { CLI_CONTEXT_SYMBOL } from "./types.ts";
import {
  decryptVault,
  encryptVault,
  isVaultContent,
  parseSecretsContent,
  redactSecrets,
  registerSecretsRecord,
  resolveVaultPassword,
} from "./vault.ts";

export { promptHidden };

type CliIO = {
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
  promptPassword?: (prompt: string) => Promise<string>;
  editor?: string;
  connect?: (cfg: HostConfig) => Promise<SshClient>;
};

export type VaultSubcommand = "encrypt" | "decrypt" | "view" | "edit";

export type ParsedCli =
  | { kind: "help"; lang: Language }
  | { kind: "types"; dir: string; lang: Language }
  | { kind: "vault"; action: VaultSubcommand; file: string; output?: string; vaultKeyFile?: string; lang: Language }
  | {
    kind: "exec";
    hosts: HostConfig[];
    command: Command;
    sudo: boolean;
    cwd?: string;
    askPass: boolean;
    concurrency?: number;
    failFast: boolean;
    timeout?: number;
    lang: Language;
  }
  | {
    kind: "run";
    script: string;
    hosts: HostConfig[];
    dryRun: boolean;
    askPass: boolean;
    secretFiles: string[];
    vaultKeyFile?: string;
    args: string[];
    concurrency?: number;
    failFast: boolean;
    timeout?: number;
    lang: Language;
  };
export function parseHostsFile(content: string): Array<{ spec: string; line: number }> {
  const entries: Array<{ spec: string; line: number }> = [];
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const commentIndex = raw.indexOf("#");
    const cleaned = (commentIndex === -1 ? raw : raw.slice(0, commentIndex)).trim();
    if (cleaned.length > 0) {
      entries.push({ spec: cleaned, line: i + 1 });
    }
  }
  return entries;
}

function loadHostsFromFile(filePath: string, lang: Language): HostConfig[] {
  const trimmed = filePath.trim();
  if (trimmed.length === 0) {
    throw new ConfigError(t(lang, "cli.hostsFileReadError", { path: filePath, error: "empty path" }));
  }
  let content: string;
  try {
    content = readFileSync(resolve(trimmed), "utf8");
  } catch (error) {
    throw new ConfigError(t(lang, "cli.hostsFileReadError", { path: filePath, error: formatError(error) }));
  }
  const configs: HostConfig[] = [];
  for (const { spec, line } of parseHostsFile(content)) {
    try {
      configs.push(parseHostSpec(spec));
    } catch (error) {
      throw new ConfigError(t(lang, "cli.invalidHostInFile", {
        path: filePath,
        line,
        error: formatError(error),
      }));
    }
  }
  return configs;
}

function parsePositiveInt(raw: string, errorMessage: string): number {
  if (!/^\d+$/.test(raw)) throw new ConfigError(errorMessage);
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < 1) throw new ConfigError(errorMessage);
  return num;
}

export function parseCliArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): ParsedCli {
  const sepIdx = argv.indexOf("--");
  const mizarArgv = sepIdx === -1 ? [...argv] : argv.slice(0, sepIdx);
  const scriptArgs = sepIdx === -1 ? [] : argv.slice(sepIdx + 1);
  const { values, positionals } = parseArgs({
    args: mizarArgv,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      hosts: { type: "string", short: "H", multiple: true },
      secrets: { type: "string", multiple: true },
      "vault-key": { type: "string" },
      output: { type: "string", short: "o" },
      identity: { type: "string", short: "i" },
      "host-key": { type: "string", multiple: true },
      concurrency: { type: "string", short: "c" },
      "fail-fast": { type: "boolean", default: false },
      timeout: { type: "string" },
      sudo: { type: "boolean", default: false },
      cwd: { type: "string" },
      dry: { type: "boolean", default: false },
      "ask-pass": { type: "boolean", default: false },
      lang: { type: "string" },
    },
  });
  const explicitLang = values.lang;
  if (explicitLang !== undefined && explicitLang !== "en" && explicitLang !== "ru") {
    throw new ConfigError(t(detectLanguage(undefined, env), "cli.invalidLang", { value: explicitLang }));
  }
  const lang = (explicitLang ?? detectLanguage(undefined, env)) as Language;
  if (values.help) return { kind: "help", lang };
  if (positionals[0] === "types") {
    return { kind: "types", dir: resolve(positionals[1] ?? process.cwd()), lang };
  }
  if (positionals[0] === "vault") {
    const action = positionals[1];
    if (action !== "encrypt" && action !== "decrypt" && action !== "view" && action !== "edit") {
      throw new ConfigError(t(lang, "cli.vaultUnknownSubcommand", { value: action ?? "" }));
    }
    const file = positionals[2];
    if (file === undefined) {
      throw new ConfigError(t(lang, "cli.vaultMissingFile"));
    }
    const supportsOutput = action === "encrypt" || action === "decrypt";
    const extraPositionals = positionals.slice(supportsOutput ? 4 : 3);
    if (extraPositionals.length > 0) {
      throw new ConfigError(t(lang, "cli.vaultUnexpectedArgs", { args: extraPositionals.join(" ") }));
    }
    const positionalOutput = supportsOutput ? positionals[3] : undefined;
    if (!supportsOutput && values.output !== undefined) {
      throw new ConfigError(t(lang, "cli.vaultOutputUnsupported", { action }));
    }
    if (positionalOutput !== undefined && values.output !== undefined) {
      throw new ConfigError(t(lang, "cli.vaultDuplicateOutput"));
    }
    const output = values.output ?? positionalOutput;
    return {
      kind: "vault",
      action,
      file,
      ...(output === undefined ? {} : { output }),
      ...(values["vault-key"] === undefined ? {} : { vaultKeyFile: values["vault-key"] }),
      lang,
    };
  }
  const isExec = positionals[0] === "exec";
  const script = isExec ? undefined : positionals[0];
  if (!isExec && script === undefined) throw new ConfigError(t(lang, "cli.missingScript"));
  const rawHosts: HostConfig[] = [];
  for (const filePath of values.hosts ?? []) {
    rawHosts.push(...loadHostsFromFile(filePath, lang));
  }
  for (const arg of positionals.slice(1)) {
    if (arg.startsWith("@")) {
      rawHosts.push(...loadHostsFromFile(arg.slice(1), lang));
    } else {
      rawHosts.push(parseHostSpec(arg));
    }
  }
  if (rawHosts.length === 0) throw new ConfigError(t(lang, "cli.missingHosts"));

  const hostKeys = new Map<string, string>();
  for (const value of values["host-key"] ?? []) {
    const separator = value.indexOf("=");
    if (separator <= 0 || !value.slice(separator + 1).startsWith("SHA256:")) {
      throw new ConfigError(t(lang, "cli.invalidHostKey", { value }));
    }
    hostKeys.set(value.slice(0, separator), value.slice(separator + 1));
  }
  const hosts = rawHosts.map((cfg) => {
    const hostKey = hostKeys.get(cfg.host)
      ?? (cfg.port === undefined ? undefined : hostKeys.get(`${cfg.host}:${cfg.port}`))
      ?? hostKeys.get(`${cfg.user}@${cfg.host}`);
    return {
      ...cfg,
      ...(values.identity === undefined ? {} : { privateKey: values.identity }),
      ...(hostKey === undefined ? {} : { hostKey }),
    };
  });
  const concurrency = values.concurrency === undefined
    ? undefined
    : parsePositiveInt(values.concurrency, t(lang, "cli.invalidConcurrency", { value: values.concurrency }));
  const timeout = values.timeout === undefined
    ? undefined
    : parsePositiveInt(values.timeout, t(lang, "cli.invalidTimeout", { value: values.timeout }));
  if (isExec) {
    if (scriptArgs.length === 0) throw new ConfigError(t(lang, "cli.execMissingCommand"));
    const command: Command = scriptArgs.length === 1 ? scriptArgs[0]! : scriptArgs;
    return {
      kind: "exec",
      hosts,
      command,
      sudo: values.sudo,
      ...(values.cwd === undefined ? {} : { cwd: values.cwd }),
      askPass: values["ask-pass"],
      ...(concurrency === undefined ? {} : { concurrency }),
      failFast: values["fail-fast"],
      ...(timeout === undefined ? {} : { timeout }),
      lang,
    };
  }
  return {
    kind: "run",
    script: script!,
    hosts,
    dryRun: values.dry,
    askPass: values["ask-pass"],
    secretFiles: values.secrets ?? [],
    ...(values["vault-key"] === undefined ? {} : { vaultKeyFile: values["vault-key"] }),
    args: scriptArgs,
    ...(concurrency === undefined ? {} : { concurrency }),
    failFast: values["fail-fast"],
    ...(timeout === undefined ? {} : { timeout }),
    lang,
  };
}

export async function runExecCommand(
  params: {
    hosts: HostConfig[];
    command: Command;
    sudo?: boolean;
    cwd?: string;
    askPass?: boolean;
    concurrency?: number;
    failFast?: boolean;
    timeout?: number;
    lang?: Language;
  },
  io: CliIO = {},
): Promise<number> {
  const lang = params.lang ?? detectLanguage();
  const stdout = io.stdout ?? ((text: string) => console.log(text));
  const password = params.askPass
    ? await (io.promptPassword ?? promptHidden)(t(lang, "cli.askPassPrompt"))
    : undefined;
  const hosts = password === undefined
    ? params.hosts
    : params.hosts.map((host) => ({ ...host, password }));
  const printedHosts = new Set<string>();
  const report = await runScenario(
    async (h) => {
      const result = await h.read(params.command, {
        sudo: params.sudo,
        cwd: params.cwd,
        check: false,
      });
      printedHosts.add(h.name);
      const lines = [
        result.code === 0
          ? t(lang, "exec.hostOk", { host: h.name, duration: formatDuration(result.duration) })
          : t(lang, "exec.hostExit", { host: h.name, code: result.code, duration: formatDuration(result.duration) }),
      ];
      const out = result.stdout.replace(/\r?\n$/, "");
      const err = result.stderr.replace(/\r?\n$/, "");
      if (out.length > 0) lines.push(out);
      if (err.length > 0) {
        lines.push("[stderr]");
        lines.push(err);
      }
      stdout(lines.join("\n"));
      if (result.code !== 0) {
        throw new CommandError({ command: formatCommand(params.command), ...result });
      }
    },
    {
      hosts,
      concurrency: params.concurrency,
      failFast: params.failFast,
      timeout: params.timeout,
      lang,
      progress: false,
    },
    io.connect || io.promptPassword
      ? {
        ...(io.connect ? { connect: io.connect } : {}),
        ...(io.promptPassword ? { promptPassword: io.promptPassword } : {}),
      }
      : undefined,
  );
  for (const hostReport of report.hosts) {
    if (!printedHosts.has(hostReport.host) && hostReport.error !== undefined) {
      const lines = [
        t(lang, "exec.hostError", { host: hostReport.host, duration: formatDuration(hostReport.duration) }),
        t(lang, "report.error", { error: formatError(hostReport.error) }),
      ];
      stdout(lines.join("\n"));
    }
  }
  const ok = report.hosts.filter((host) => host.status !== "failed").length;
  stdout(t(lang, "report.summary", {
    ok,
    total: report.hosts.length,
    duration: formatDuration(report.duration),
  }));
  return report.ok ? 0 : 1;
}

export async function runVaultCommand(
  params: {
    action: VaultSubcommand;
    file: string;
    output?: string;
    vaultKeyFile?: string;
    lang?: Language;
  },
  io: CliIO = {},
): Promise<number> {
  const lang = params.lang ?? detectLanguage();
  const stdout = io.stdout ?? ((text: string) => console.log(text));
  const filePath = resolve(params.file);
  const outPath = resolve(params.output ?? params.file);

  if (params.action === "encrypt") {
    const raw = await readFile(filePath);
    if (isVaultContent(raw)) {
      throw new VaultError(`File "${params.file}" is already encrypted`);
    }
    const password = await resolveVaultPassword({
      keyFile: params.vaultKeyFile,
      confirm: true,
      lang,
      promptPassword: io.promptPassword,
    });
    await writeFile(outPath, encryptVault(raw, password), "utf8");
    stdout(t(lang, "cli.vaultEncrypted", { path: outPath }));
    return 0;
  }

  if (params.action === "decrypt") {
    const raw = await readFile(filePath, "utf8");
    const password = await resolveVaultPassword({
      keyFile: params.vaultKeyFile,
      lang,
      promptPassword: io.promptPassword,
    });
    const plain = decryptVault(raw, password);
    await writeFile(outPath, plain);
    stdout(t(lang, "cli.vaultDecrypted", { path: outPath }));
    return 0;
  }

  if (params.action === "view") {
    const raw = await readFile(filePath, "utf8");
    const password = await resolveVaultPassword({
      keyFile: params.vaultKeyFile,
      lang,
      promptPassword: io.promptPassword,
    });
    const plain = decryptVault(raw, password);
    stdout(Buffer.from(plain).toString("utf8").replace(/\r?\n$/, ""));
    return 0;
  }

  // edit
  const exists = existsSync(filePath);
  const password = await resolveVaultPassword({
    keyFile: params.vaultKeyFile,
    confirm: !exists,
    lang,
    promptPassword: io.promptPassword,
  });
  const initial = exists ? decryptVault(await readFile(filePath, "utf8"), password) : Buffer.alloc(0);
  const dir = await mkdtemp(join(tmpdir(), "mizar-vault-edit-"));
  const tempFile = join(dir, basename(filePath));
  try {
    await writeFile(tempFile, initial, { mode: 0o600 });
    const editorCmd = io.editor ?? process.env.VISUAL ?? process.env.EDITOR ?? (process.platform === "win32" ? "notepad" : "vi");
    const parts = editorCmd.trim().split(/\s+/);
    const bin = parts[0]!;
    const args = [...parts.slice(1), tempFile];
    const res = spawnSync(bin, args, { stdio: "inherit" });
    if (res.error) throw res.error;
    if (res.status !== 0) {
      throw new VaultError(`Editor "${editorCmd}" exited with code ${res.status ?? 1}`);
    }
    const updated = await readFile(tempFile);
    await writeFile(filePath, encryptVault(updated, password), "utf8");
    stdout(t(lang, "cli.vaultUpdated", { path: filePath }));
    return 0;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
export async function runTypesCommand(
  targetDir: string,
  opts: {
    lang?: Language;
    bundledDtsPath?: string;
    stdout?: (s: string) => void;
    stderr?: (s: string) => void;
  } = {},
): Promise<number> {
  const lang = opts.lang ?? detectLanguage();
  const stdout = opts.stdout ?? ((text: string) => console.log(text));
  const stderr = opts.stderr ?? ((text: string) => console.error(text));
  const target = resolve(targetDir);
  for (let dir = target;; dir = dirname(dir)) {
    const packagePath = join(dir, "node_modules", "@davidmz", "mizar");
    if (existsSync(packagePath)) {
      stderr(t(lang, "cli.typesSkipped", { path: packagePath }));
      return 0;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
  }

  const modulePath = fileURLToPath(import.meta.url);
  const bundlePath = opts.bundledDtsPath
    ?? [fileURLToPath(new URL("./mizar.d.ts", import.meta.url)), resolve(dirname(modulePath), "../dist/mizar.d.ts")]
      .find((path) => existsSync(path));
  if (bundlePath === undefined || !existsSync(bundlePath)) {
    stderr(t(lang, "cli.typesMissingBundle", { path: bundlePath ?? fileURLToPath(new URL("./mizar.d.ts", import.meta.url)) }));
    return 1;
  }

  await mkdir(target, { recursive: true });
  const outputPath = join(target, "mizar.d.ts");
  await copyFile(bundlePath, outputPath);
  stdout(t(lang, "cli.typesWritten", { path: outputPath }));
  return 0;
}

let hookRegistered = false;
let currentEntryUrl = "";

export function registerMizarHook(entryUrl: string): void {
  currentEntryUrl = entryUrl;
  if (hookRegistered) return;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@davidmz/mizar") return { url: currentEntryUrl, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
  hookRegistered = true;
}

export async function runCli(
  argv: readonly string[] = process.argv.slice(2),
  io: CliIO & { entryUrl?: string } = {},
): Promise<number> {
  const stdout = io.stdout ?? ((text: string) => console.log(text));
  const stderr = io.stderr ?? ((text: string) => console.error(text));
  let lang: Language = detectLanguage();
  try {
    const parsed = parseCliArgs(argv);
    lang = parsed.lang;
    if (parsed.kind === "help") {
      stdout(t(parsed.lang, "cli.usage"));
      return 0;
    }
    if (parsed.kind === "types") {
      return await runTypesCommand(parsed.dir, { lang: parsed.lang, stdout, stderr });
    }
    if (parsed.kind === "vault") {
      return await runVaultCommand(parsed, io);
    }
    if (parsed.kind === "exec") {
      return await runExecCommand(parsed, io);
    }
    const cliModuleUrl = import.meta.url;
    const entryUrl = io.entryUrl ?? new URL(
      cliModuleUrl.endsWith(".ts") ? "./index.ts" : "./index.js",
      cliModuleUrl,
    ).href;
    registerMizarHook(entryUrl);
    const password = parsed.askPass
      ? await (io.promptPassword ?? promptHidden)(t(parsed.lang, "cli.askPassPrompt"))
      : undefined;
    const hosts = password === undefined
      ? parsed.hosts
      : parsed.hosts.map((host) => ({ ...host, password }));
    const context: CliContext = {
      hosts,
      dryRun: parsed.dryRun,
      lang: parsed.lang,
      reports: [],
      output: stdout,
      args: parsed.args,
      ...(parsed.concurrency === undefined ? {} : { concurrency: parsed.concurrency }),
      ...(parsed.failFast ? { failFast: true } : {}),
      ...(parsed.timeout === undefined ? {} : { timeout: parsed.timeout }),
      ...(parsed.vaultKeyFile === undefined ? {} : { vaultKeyFile: parsed.vaultKeyFile }),
      ...(io.promptPassword === undefined ? {} : { promptPassword: io.promptPassword }),
    };
    const global = globalThis as typeof globalThis & { [CLI_CONTEXT_SYMBOL]?: CliContext };
    global[CLI_CONTEXT_SYMBOL] = context;
    const resolvedScript = resolve(parsed.script);
    const prevArgv = process.argv;
    process.argv = [prevArgv[0] ?? "node", resolvedScript, ...parsed.args];
    try {
      if (parsed.secretFiles.length > 0) {
        const merged: Record<string, string> = {};
        for (const secretFile of parsed.secretFiles) {
          const raw = await readFile(resolve(secretFile), "utf8");
          const vaultPass = await resolveVaultPassword({
            keyFile: parsed.vaultKeyFile,
            lang: parsed.lang,
            promptPassword: io.promptPassword,
          });
          const plain = Buffer.from(decryptVault(raw, vaultPass)).toString("utf8");
          Object.assign(merged, parseSecretsContent(plain, secretFile));
        }
        registerSecretsRecord(merged);
        context.secrets = merged;
      }
      // The script path is selected at runtime.
      await import(pathToFileURL(resolvedScript).href);
    } finally {
      process.argv = prevArgv;
      delete global[CLI_CONTEXT_SYMBOL];
    }
    return context.reports.some((report) => !report.ok) ? 1 : 0;
  } catch (error) {
    stderr(redactSecrets(formatError(error)));
    return 1;
  }
}

function isDirectExecution(): boolean {
  const argument = process.argv[1];
  if (argument === undefined) return false;
  try {
    return realpathSync(resolve(argument)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
