import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { CommandError } from "./errors.ts";
import { buildRemoteCommand, describeCommand } from "./shell.ts";
import type { BaseHost, Command, CommandOptions, ExecResult, ReadResult, UploadOptions, UploadSource } from "./types.ts";
import type { SshClient } from "./ssh/client.ts";

export function createBaseHost(params: {
  name: string;
  client: SshClient;
  dryRun: boolean;
}): BaseHost {
  const { name, client, dryRun } = params;

  async function read(cmd: Command, opts?: CommandOptions): Promise<ReadResult> {
    const result = await client.exec(buildRemoteCommand(cmd, opts), {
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

    if (!opts?.sudo) {
      await ensureParent();
      try {
        await client.putFile(normalizedSource, tmp, 0o600);
        await setOwnership(tmp);
        if (opts?.mode) await exec(["chmod", opts.mode, "--", tmp]);
        await exec(["mv", "-f", "--", tmp, dest]);
      } catch (error) {
        await exec(["rm", "-f", "--", tmp], { check: false });
        throw error;
      }
      return;
    }

    const stage = `/tmp/mizar-upload-${id}`;
    const sudoOpts = { sudo: true };
    try {
      await client.putFile(normalizedSource, stage, 0o600);
      await ensureParent(sudoOpts);
      await exec(["cp", "--", stage, tmp], sudoOpts);
      await exec(["chmod", opts.mode ?? "600", "--", tmp], sudoOpts);
      await setOwnership(tmp, sudoOpts);
      await exec(["mv", "-f", "--", tmp, dest], sudoOpts);
    } catch (error) {
      await exec(["rm", "-f", "--", tmp], { sudo: true, check: false });
      throw error;
    } finally {
      await exec(["rm", "-f", "--", stage], { check: false });
    }
  }

  return { name, read, exec, upload };
}
