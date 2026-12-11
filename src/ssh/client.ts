import { createReadStream } from "node:fs";
import { performance } from "node:perf_hooks";
import { Client, type ClientChannel, type SFTPWrapper } from "ssh2";
import { CommandError } from "../errors.ts";
import type { HostConfig, ReadResult } from "../types.ts";
import {
  formatHostLabel,
  isEncryptedPrivateKey,
  isWindowsAgentAvailable,
  resolveAuthOptions,
  type PassphrasePromptInfo,
} from "./auth.ts";
import { verifyHostKey } from "./known-hosts.ts";

const transientSshErrorCodes: Record<string, true> = {
  ECONNREFUSED: true,
  ECONNRESET: true,
  EHOSTUNREACH: true,
  ENETDOWN: true,
  ENETUNREACH: true,
  EPIPE: true,
  ETIMEDOUT: true,
  EAI_AGAIN: true,
  ERR_SOCKET_CONNECTION_TIMEOUT: true,
};

export function isTransientSshError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return (typeof code === "string" && transientSshErrorCodes[code] === true)
    || (typeof message === "string" && (/timed out while waiting for (?:handshake|socket)/i.test(message)
      || /^(?:Not connected|No response from server)$/i.test(message.trim())));
}
export type SshExecOptions = {
  stdin?: string | Uint8Array;
  timeout?: number;
};

export type SshClient = {
  exec(command: string, opts?: SshExecOptions): Promise<ReadResult>;
  putFile(source: { src: string } | { content: Uint8Array }, remotePath: string, mode?: number): Promise<void>;
  close(): Promise<void>;
};

export async function connectSsh(
  config: HostConfig,
  opts: {
    knownHostsPath?: string;
    connectTimeout?: number;
    resolvePassphrase?: (info: PassphrasePromptInfo) => Promise<string | undefined>;
    checkWinAgent?: () => Promise<boolean>;
  } = {},
): Promise<SshClient> {
  const needsWinAgentCheck = config.privateKey === undefined
    && config.password === undefined
    && !process.env.SSH_AUTH_SOCK
    && process.platform === "win32";
  const winAgentAvailable = needsWinAgentCheck
    ? await (opts.checkWinAgent ?? isWindowsAgentAvailable)()
    : undefined;
  const { privateKey, keyPath, ...restAuth } = resolveAuthOptions(config, {
    ...(winAgentAvailable === undefined ? {} : { winAgentAvailable }),
  });
  if (
    privateKey !== undefined
    && restAuth.passphrase === undefined
    && opts.resolvePassphrase !== undefined
    && isEncryptedPrivateKey(privateKey)
  ) {
    const passphrase = await opts.resolvePassphrase({
      key: privateKey,
      ...(keyPath === undefined ? {} : { keyPath }),
      host: formatHostLabel(config),
    });
    if (passphrase !== undefined) restAuth.passphrase = passphrase;
  }
  return new Promise((resolve, reject) => {
    const client = new Client();
    let hostKeyError: unknown;
    let settled = false;
    let disconnected = false;
    let sftp: SFTPWrapper | undefined;
    client.once("end", () => { disconnected = true; });
    client.once("close", () => { disconnected = true; });
    const connectConfig = {
      host: config.host,
      port: config.port ?? 22,
      username: config.user,
      readyTimeout: opts.connectTimeout,
      ...restAuth,
      ...(privateKey !== undefined
        ? { privateKey: privateKey instanceof Uint8Array ? Buffer.from(privateKey) : privateKey }
        : {}),
      hostVerifier: (key: Buffer) => {
        const result = verifyHostKey({
          host: config.host,
          port: config.port ?? 22,
          key,
          ...(config.hostKey === undefined ? { knownHostsPath: opts.knownHostsPath } : { expectedHostKey: config.hostKey }),
        });
        if (!result.ok) hostKeyError = result.error;
        return result.ok;
      },
    };
    client.once("ready", () => {
      if (settled) return;
      settled = true;
      resolve({
        exec(command, execOpts = {}) {
          return new Promise((resolveExec, rejectExec) => {
            const started = performance.now();
            let channel: ClientChannel | undefined;
            let stdout = "";
            let stderr = "";
            let done = false;
            const timeout = execOpts.timeout === undefined ? undefined : setTimeout(() => {
              if (done) return;
              done = true;
              channel?.close();
              rejectExec(new CommandError({
                command,
                code: 124,
                stdout,
                stderr,
                duration: performance.now() - started,
                message: `Command timed out: ${command}`,
              }));
            }, execOpts.timeout);
            client.exec(command, (error, stream) => {
              if (error) {
                if (timeout) clearTimeout(timeout);
                done = true;
                rejectExec(error);
                return;
              }
              channel = stream;
              stream.setEncoding("utf8");
              stream.on("data", (chunk: string) => { stdout += chunk; });
              stream.stderr.setEncoding("utf8");
              stream.stderr.on("data", (chunk: string) => { stderr += chunk; });
              stream.once("error", (streamError: Error) => {
                if (done) return;
                done = true;
                if (timeout) clearTimeout(timeout);
                rejectExec(streamError);
              });
              stream.once("close", (code: number | null, signal?: string) => {
                if (done) return;
                done = true;
                if (timeout) clearTimeout(timeout);
                if (code == null && signal == null) {
                  rejectExec(new Error("No response from server"));
                  return;
                }
                resolveExec({ code: code ?? 128, stdout, stderr, duration: performance.now() - started });
              });
              if (execOpts.stdin !== undefined) stream.write(execOpts.stdin);
              stream.end();
            });
          });
        },
        async putFile(source, remotePath, mode = 0o600) {
          if (!sftp) {
            sftp = await new Promise<SFTPWrapper>((resolveSftp, rejectSftp) => {
              client.sftp((error, session) => error ? rejectSftp(error) : resolveSftp(session));
            });
          }
          await new Promise<void>((resolvePut, rejectPut) => {
            const output = sftp!.createWriteStream(remotePath, { mode });
            output.once("error", rejectPut);
            output.once("close", resolvePut);
            if ("src" in source) {
              const input = createReadStream(source.src);
              input.once("error", rejectPut);
              input.pipe(output);
            } else {
              output.end(source.content);
            }
          });
        },
        async close() {
          if (disconnected) return;
          await new Promise<void>((resolveClose) => {
            let timer: ReturnType<typeof setTimeout>;
            const finish = () => {
              clearTimeout(timer);
              resolveClose();
            };
            client.once("end", finish);
            client.once("close", finish);
            timer = setTimeout(() => {
              client.destroy();
              finish();
            }, 1_000);
            sftp?.end();
            client.end();
          });
        },
      });
    });
    client.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(hostKeyError instanceof Error ? hostKeyError : error);
    });
    client.connect(connectConfig);
  });
}
