import { ConfigError } from "./errors.ts";
import type { Command, CommandOptions } from "./types.ts";

const SAFE_SHELL_ARGUMENT = /^[A-Za-z0-9_@%+=:,./-]+$/;
const VALID_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function shellEscape(arg: string): string {
  if (arg === "") return "''";
  if (SAFE_SHELL_ARGUMENT.test(arg)) return arg;
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

export function formatCommand(cmd: Command): string {
  return typeof cmd === "string" ? cmd : cmd.map(shellEscape).join(" ");
}

export function describeCommand(cmd: Command): string {
  return formatCommand(cmd);
}

export function buildRemoteCommand(
  cmd: Command,
  opts: Pick<CommandOptions, "cwd" | "env" | "sudo"> = {},
): string {
  const env = Object.entries(opts.env ?? {});
  for (const [name] of env) {
    if (!VALID_ENV_NAME.test(name)) {
      throw new ConfigError(`Invalid environment variable name: ${name}`);
    }
  }

  const hasCwd = opts.cwd !== undefined;
  const hasEnv = env.length > 0;
  const wrapped = hasCwd || hasEnv || opts.sudo === true;
  const command = typeof cmd === "string"
    ? opts.sudo ? cmd : wrapped ? `sh -c ${shellEscape(cmd)}` : cmd
    : cmd.map(shellEscape).join(" ");
  let inner = command;

  if (hasEnv) {
    const envAssignments = env.map(([name, value]) => shellEscape(`${name}=${value}`)).join(" ");
    const envCommand = typeof cmd === "string" && opts.sudo
      ? `sh -c ${shellEscape(cmd)}`
      : command;
    inner = `env ${envAssignments} ${envCommand}`;
  }
  if (hasCwd) {
    inner = `cd ${shellEscape(opts.cwd!)} && ${inner}`;
  }

  if (opts.sudo) {
    if (!hasCwd && !hasEnv && typeof cmd !== "string") {
      return `sudo -n -- ${inner}`;
    }
    return `sudo -n -- sh -c ${shellEscape(inner)}`;
  }
  return inner;
}
