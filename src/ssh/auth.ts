import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import ssh2 from "ssh2";
import { ConfigError } from "../errors.ts";
import { t } from "../i18n.ts";
import type { HostConfig, HostSpec, Language } from "../types.ts";

export const WINDOWS_SSH_AGENT_PIPE = "\\\\.\\pipe\\openssh-ssh-agent";

export type SshAuthConfig = {
  privateKey?: string | Uint8Array;
  keyPath?: string;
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

export function isWindowsAgentAvailable(
  pipePath = WINDOWS_SSH_AGENT_PIPE,
  timeoutMs = 200,
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(pipePath);
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

export function isEncryptedPrivateKey(privateKey: string | Uint8Array): boolean {
  const buf = typeof privateKey === "string" ? Buffer.from(privateKey, "utf8") : Buffer.from(privateKey);
  const parsed = ssh2.utils.parseKey(buf);
  return parsed instanceof Error && /no passphrase given/i.test(parsed.message);
}

export type PassphrasePromptInfo = {
  key: string | Uint8Array;
  keyPath?: string;
  host: string;
};

export function createPassphraseResolver(opts: {
  promptPassword: (prompt: string) => Promise<string>;
  lang: Language;
  cache?: Map<string, string>;
}): (info: PassphrasePromptInfo) => Promise<string> {
  const cache = opts.cache ?? new Map<string, string>();
  let queue: Promise<void> = Promise.resolve();

  return (info: PassphrasePromptInfo): Promise<string> => {
    const buf = typeof info.key === "string" ? Buffer.from(info.key, "utf8") : Buffer.from(info.key);
    const keyHash = createHash("sha256").update(buf).digest("hex");
    const cached = cache.get(keyHash);
    if (cached !== undefined) return Promise.resolve(cached);

    const task = queue.then(async () => {
      const existing = cache.get(keyHash);
      if (existing !== undefined) return existing;
      const label = info.keyPath ?? info.host;
      const passphrase = await opts.promptPassword(t(opts.lang, "cli.sshKeyPassphrasePrompt", { key: label }));
      const check = ssh2.utils.parseKey(buf, passphrase);
      if (!(check instanceof Error)) {
        cache.set(keyHash, passphrase);
      }
      return passphrase;
    });
    queue = task.then(() => undefined, () => undefined);
    return task;
  };
}

export function resolveAuthOptions(
  cfg: HostConfig,
  deps: {
    env?: Record<string, string | undefined>;
    homeDir?: string;
    platform?: NodeJS.Platform;
    winAgentAvailable?: boolean;
    readFileSync?: (path: string) => Uint8Array;
  } = {},
): SshAuthConfig {
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir ?? homedir();
  const platform = deps.platform ?? process.platform;
  const winAgentAvailable = deps.winAgentAvailable ?? true;
  const read = deps.readFileSync ?? ((path: string) => readFileSync(path));
  if (cfg.privateKey !== undefined) {
    const isPath = typeof cfg.privateKey === "string" && !cfg.privateKey.includes("PRIVATE KEY");
    const privateKey = isPath ? read(cfg.privateKey as string) : cfg.privateKey;
    return {
      privateKey,
      ...(isPath ? { keyPath: cfg.privateKey as string } : {}),
      ...(cfg.passphrase === undefined ? {} : { passphrase: cfg.passphrase }),
    };
  }
  if (cfg.password !== undefined) return { password: cfg.password };
  const agent = env.SSH_AUTH_SOCK || (platform === "win32" && winAgentAvailable ? WINDOWS_SSH_AGENT_PIPE : undefined);
  if (agent) return { agent };
  const sshDir = join(homeDir, ".ssh");
  for (const filename of ["id_ed25519", "id_rsa"]) {
    const path = join(sshDir, filename);
    try {
      return { privateKey: read(path), keyPath: path };
    } catch {
      continue;
    }
  }
  return {};
}
