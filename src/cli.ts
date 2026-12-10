import { copyFile, mkdir } from "node:fs/promises";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { ConfigError } from "./errors.ts";
import { detectLanguage, t } from "./i18n.ts";
import { formatError } from "./report.ts";
import { parseHostSpec } from "./ssh/auth.ts";
import type { CliContext, HostConfig, Language } from "./types.ts";
import { CLI_CONTEXT_SYMBOL } from "./types.ts";

type CliIO = {
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
  promptPassword?: (prompt: string) => Promise<string>;
};

export type ParsedCli =
  | { kind: "help"; lang: Language }
  | { kind: "types"; dir: string; lang: Language }
  | { kind: "run"; script: string; hosts: HostConfig[]; dryRun: boolean; askPass: boolean; lang: Language };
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

export function parseCliArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): ParsedCli {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      hosts: { type: "string", short: "H", multiple: true },
      identity: { type: "string", short: "i" },
      "host-key": { type: "string", multiple: true },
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
  const script = positionals[0];
  if (script === undefined) throw new ConfigError(t(lang, "cli.missingScript"));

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
  return { kind: "run", script, hosts, dryRun: values.dry, askPass: values["ask-pass"], lang };
}

export function promptHidden(prompt: string): Promise<string> {
  const { promise, resolve: resolvePrompt, reject: rejectPrompt } = Promise.withResolvers<string>();
  const { stdin, stderr } = process;
  stderr.write(prompt);
  if (!stdin.isTTY) {
    let buf = "";
    const cleanup = () => {
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("error", onError);
    };
    const onData = (chunk: Buffer | string) => {
      buf += chunk.toString();
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        cleanup();
        resolvePrompt(buf.slice(0, nl).replace(/\r$/, ""));
      }
    };
    const onEnd = () => {
      cleanup();
      resolvePrompt(buf.replace(/\r?\n$/, ""));
    };
    const onError = (err: Error) => {
      cleanup();
      rejectPrompt(err);
    };
    stdin.on("data", onData);
    stdin.once("end", onEnd);
    stdin.once("error", onError);
    stdin.resume();
    return promise;
  }

  const wasRaw = stdin.isRaw;
  stdin.setRawMode(true);
  stdin.resume();
  let value = "";
  const cleanup = () => {
    stdin.off("data", onData);
    stdin.setRawMode(wasRaw);
    stdin.pause();
  };
  const onData = (chunk: Buffer | string) => {
    const str = chunk.toString("utf8");
    for (const ch of str) {
      if (ch === "\r" || ch === "\n") {
        stderr.write("\n");
        cleanup();
        resolvePrompt(value);
        return;
      }
      if (ch === "\u0003") {
        stderr.write("\n");
        cleanup();
        rejectPrompt(new Error("Password prompt cancelled"));
        return;
      }
      if (ch === "\u007f" || ch === "\b") {
        value = value.slice(0, -1);
      } else {
        value += ch;
      }
    }
  };
  stdin.on("data", onData);
  return promise;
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

export function registerMizarHook(entryUrl: string): void {
  if (hookRegistered) return;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@davidmz/mizar") return { url: entryUrl, shortCircuit: true };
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
    };
    const global = globalThis as typeof globalThis & { [CLI_CONTEXT_SYMBOL]?: CliContext };
    global[CLI_CONTEXT_SYMBOL] = context;
    try {
      // The script path is selected at runtime.
      await import(pathToFileURL(resolve(parsed.script)).href);
    } finally {
      delete global[CLI_CONTEXT_SYMBOL];
    }
    return context.reports.some((report) => !report.ok) ? 1 : 0;
  } catch (error) {
    stderr(formatError(error));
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
