import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { performance } from "node:perf_hooks";
import { CommandError, ConfigError, HostTimeoutError } from "./errors.ts";
import { buildRemoteCommand, describeCommand } from "./shell.ts";
import type { BaseHost, Command, CommandOptions, ExecResult, Language, ReadResult, ReconnectOptions, UploadOptions, UploadSource } from "./types.ts";
import { isTransientSshError, type SshClient } from "./ssh/client.ts";

export function createBaseHost(params: {
  name: string;
  client: SshClient;
  dryRun: boolean;
  connect?: (connectTimeout?: number) => Promise<SshClient>;
  usesSudo?: () => boolean;
  lang?: Language;
}): BaseHost & { closeConnection(): Promise<void> } {
  const { name, dryRun, connect } = params;
  let client: SshClient | undefined = params.client;
  let closed = false;
  let reconnecting = false;

  const currentClient = () => {
    if (!client) throw new Error(params.lang === "ru" ? "SSH-подключение закрыто" : "SSH connection is closed");
    return client;
  };

  async function disconnect(): Promise<void> {
    const closing = client;
    client = undefined;
    await closing?.close();
  }

  async function closeConnection(): Promise<void> {
    closed = true;
    await disconnect();
  }

  async function reconnect(opts: ReconnectOptions = {}): Promise<void> {
    if (!connect) throw new ConfigError(params.lang === "ru" ? "Переподключение не настроено" : "Reconnect is not configured");
    const timeout = opts.timeout;
    const interval = opts.interval ?? 2_000;
    const russian = params.lang === "ru";
    if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) {
      throw new ConfigError(russian ? "Время ожидания переподключения должно быть положительным конечным числом" : "Reconnect timeout must be a positive finite number");
    }
    if (!Number.isFinite(interval) || interval <= 0) {
      throw new ConfigError(russian ? "Интервал переподключения должен быть положительным конечным числом" : "Reconnect interval must be a positive finite number");
    }
    if (closed) throw new ConfigError(russian ? "SSH-подключение закрыто" : "SSH connection is closed");
    if (reconnecting) throw new ConfigError(russian ? "Переподключение уже выполняется" : "Reconnect is already in progress");
    reconnecting = true;
    const started = performance.now();
    const budget = timeout ?? 10_000;
    const deadline = started + budget;
    try {
      await disconnect();
      let attempts = 0;
      while (true) {
        if (closed) throw new ConfigError("SSH connection is closed");
        const remaining = Math.max(0, deadline - performance.now());
        if (attempts > 0 && remaining === 0) throw new HostTimeoutError(name, budget);
        attempts++;
        const connectTimeout = Math.min(10_000, remaining);
        let timedOut = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const pending = connect(connectTimeout).then(async (connected) => {
          if (timedOut || closed) {
            await connected.close();
            if (closed) throw new ConfigError("SSH connection is closed");
          } else {
            client = connected;
          }
        });
        try {
          await Promise.race([
            pending,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                timedOut = true;
                reject(new Error("SSH handshake timed out"));
              }, connectTimeout);
            }),
          ]);
          return;
        } catch (error) {
          if (closed) throw new ConfigError("SSH connection is closed");
          if (timedOut && timeout === undefined) throw new HostTimeoutError(name, budget);
          if (timeout === undefined || (!timedOut && !isTransientSshError(error))) throw error;
          const left = Math.max(0, deadline - performance.now());
          if (left === 0) throw new HostTimeoutError(name, budget);
          await new Promise((resolve) => setTimeout(resolve, Math.min(interval, left)));
        } finally {
          clearTimeout(timer);
        }
      }
    } finally {
      reconnecting = false;
    }
  }

  async function read(cmd: Command, opts?: CommandOptions): Promise<ReadResult> {
    const commandOpts = opts?.sudo === undefined && params.usesSudo?.() ? { ...opts, sudo: true } : opts;
    const result = await currentClient().exec(buildRemoteCommand(cmd, commandOpts), {
      stdin: opts?.stdin,
      timeout: opts?.timeout,
    });
    if (result.code !== 0 && opts?.check !== false) {
      throw new CommandError({ command: describeCommand(cmd), ...result });
    }
    return result;
  }

  async function exec(cmd: Command, opts?: CommandOptions): Promise<ExecResult> {
    if (dryRun) return { status: "planned" };
    return { status: "changed", ...(await read(cmd, opts)) };
  }

  async function upload(source: UploadSource, dest: string, opts?: UploadOptions): Promise<void> {
    if (dryRun) return;

    const normalizedSource = "src" in source && source.src !== undefined
      ? { src: source.src }
      : {
        content: typeof source.content === "string"
          ? Buffer.from(source.content, "utf8")
          : source.content,
      };
    const parentDir = posix.dirname(dest);
    const id = randomUUID();
    const tmp = `${dest}.mizar-new-${id}`;
    const ensureParent = async (commandOpts?: CommandOptions) => {
      if (parentDir && parentDir !== "." && parentDir !== "/") {
        await exec(["mkdir", "-p", "--", parentDir], commandOpts);
      }
    };
    const setOwnership = async (path: string, commandOpts?: CommandOptions) => {
      if (opts?.owner || opts?.group) {
        await exec(["chown", `${opts.owner ?? ""}:${opts.group ?? ""}`, "--", path], commandOpts);
      }
    };

    if (!(opts?.sudo ?? params.usesSudo?.())) {
      const unprivileged = { sudo: false };
      await ensureParent(unprivileged);
      try {
        await currentClient().putFile(normalizedSource, tmp, 0o600);
        await setOwnership(tmp, unprivileged);
        if (opts?.mode) await exec(["chmod", opts.mode, "--", tmp], unprivileged);
        await exec(["mv", "-f", "--", tmp, dest], unprivileged);
      } catch (error) {
        await exec(["rm", "-f", "--", tmp], { sudo: false, check: false });
        throw error;
      }
      return;
    }

    const stage = `/tmp/mizar-upload-${id}`;
    const sudoOpts = { sudo: true };
    try {
      await currentClient().putFile(normalizedSource, stage, 0o600);
      await ensureParent(sudoOpts);
      await exec(["cp", "--", stage, tmp], sudoOpts);
      await exec(["chmod", opts?.mode ?? "600", "--", tmp], sudoOpts);
      await setOwnership(tmp, sudoOpts);
      await exec(["mv", "-f", "--", tmp, dest], sudoOpts);
    } catch (error) {
      await exec(["rm", "-f", "--", tmp], { sudo: true, check: false });
      throw error;
    } finally {
      await exec(["rm", "-f", "--", stage], { sudo: false, check: false });
    }
  }

  return { name, read, exec, upload, reconnect, closeConnection };
}
