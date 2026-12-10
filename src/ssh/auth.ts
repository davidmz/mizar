import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ConfigError } from "../errors.ts";
import type { HostConfig, HostSpec } from "../types.ts";

export type SshAuthConfig = {
  privateKey?: string | Uint8Array;
  passphrase?: string;
  password?: string;
  agent?: string;
};

export function parseHostSpec(spec: HostSpec): HostConfig {
  if (typeof spec !== "string") return spec;
  const match = /^(.*?)@(?:\[([^\]]+)\]|([^:]+))(?:\:(\d+))?$/.exec(spec);
  const user = match?.[1];
  const host = match?.[2] ?? match?.[3];
  if (!match || !user || !host) throw new ConfigError(`Invalid host specification: ${spec}`);
  const port = match[4] === undefined ? undefined : Number(match[4]);
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new ConfigError(`Invalid port in host specification: ${spec}`);
  }
  return { user, host, ...(port === undefined ? {} : { port }) };
}

export function formatHostLabel(cfg: HostConfig): string {
  return cfg.name ?? (cfg.port && cfg.port !== 22 ? `${cfg.user}@${cfg.host}:${cfg.port}` : `${cfg.user}@${cfg.host}`);
}

export function resolveAuthOptions(
  cfg: HostConfig,
  deps: {
    env?: Record<string, string | undefined>;
    homeDir?: string;
    platform?: NodeJS.Platform;
    readFileSync?: (path: string) => Uint8Array;
  } = {},
): SshAuthConfig {
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir ?? homedir();
  const read = deps.readFileSync ?? ((path: string) => readFileSync(path));
  if (cfg.privateKey !== undefined) {
    const privateKey = typeof cfg.privateKey === "string" && !cfg.privateKey.includes("PRIVATE KEY")
      ? read(cfg.privateKey)
      : cfg.privateKey;
    return { privateKey, ...(cfg.passphrase === undefined ? {} : { passphrase: cfg.passphrase }) };
  }
  if (cfg.password !== undefined) return { password: cfg.password };
  const agent = env.SSH_AUTH_SOCK || (deps.platform === "win32" ? "\\\\.\\pipe\\openssh-ssh-agent" : undefined);
  if (agent) return { agent };
  const sshDir = join(homeDir, ".ssh");
  for (const filename of ["id_ed25519", "id_rsa"]) {
    const path = join(sshDir, filename);
    try {
      return { privateKey: read(path) };
    } catch {
      continue;
    }
  }
  return {};
}
