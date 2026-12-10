import assert from "node:assert/strict";
import test from "node:test";
import { CommandError } from "../src/errors.ts";
import { createBaseHost } from "../src/host.ts";
import type { ReadResult } from "../src/types.ts";
import type { SshClient } from "../src/ssh/client.ts";

const success: ReadResult = { code: 0, stdout: "ok", stderr: "", duration: 1 };

type ExecCall = { command: string; opts?: { stdin?: string | Uint8Array; timeout?: number } };
type PutCall = { source: { src: string } | { content: Uint8Array }; path: string; mode?: number };

function mockClient() {
  const execCalls: ExecCall[] = [];
  const putCalls: PutCall[] = [];
  let execHandler: (command: string) => Promise<ReadResult> = async () => success;
  let putHandler: () => Promise<void> = async () => {};
  const client: SshClient = {
    exec: async (command, opts) => {
      execCalls.push({ command, opts });
      return execHandler(command);
    },
    putFile: async (source, path, mode) => {
      putCalls.push({ source, path, mode });
      await putHandler();
    },
    close: async () => {},
  };
  return {
    client,
    execCalls,
    putCalls,
    onExec(handler: (command: string) => Promise<ReadResult>) { execHandler = handler; },
    onPut(handler: () => Promise<void>) { putHandler = handler; },
  };
}

test("read executes in normal and dry-run modes and forwards stdin and timeout", async () => {
  for (const dryRun of [false, true]) {
    const mock = mockClient();
    const host = createBaseHost({ name: "node", client: mock.client, dryRun });
    assert.deepEqual(await host.read(["printf", "%s", "hello"], { stdin: "input", timeout: 50 }), success);
    assert.equal(mock.execCalls.length, 1);
    assert.deepEqual(mock.execCalls[0], {
      command: "printf %s hello",
      opts: { stdin: "input", timeout: 50 },
    });
  }
});

test("read throws CommandError for failed commands unless check is false", async () => {
  const mock = mockClient();
  mock.onExec(async () => ({ code: 2, stdout: "", stderr: "failed", duration: 4 }));
  const host = createBaseHost({ name: "node", client: mock.client, dryRun: false });
  await assert.rejects(host.read(["false"], {}), CommandError);
  assert.deepEqual(await host.read(["false"], { check: false }), {
    code: 2,
    stdout: "",
    stderr: "failed",
    duration: 4,
  });
});

test("exec skips the client in dry-run and returns changed results normally", async () => {
  const dry = mockClient();
  const dryHost = createBaseHost({ name: "dry", client: dry.client, dryRun: true });
  assert.deepEqual(await dryHost.exec(["touch", "file"]), { status: "planned" });
  assert.equal(dry.execCalls.length, 0);

  const normal = mockClient();
  const host = createBaseHost({ name: "live", client: normal.client, dryRun: false });
  assert.deepEqual(await host.exec(["touch", "file"]), { status: "changed", ...success });
  assert.equal(normal.execCalls[0]?.command, "touch file");
});

test("upload skips SFTP and commands in dry-run", async () => {
  const mock = mockClient();
  const host = createBaseHost({ name: "dry", client: mock.client, dryRun: true });
  await host.upload({ content: "hello" }, "/etc/example");
  assert.equal(mock.putCalls.length, 0);
  assert.equal(mock.execCalls.length, 0);
});

test("upload creates parent, applies ownership and mode, then atomically moves the file", async () => {
  const mock = mockClient();
  const host = createBaseHost({ name: "live", client: mock.client, dryRun: false });
  await host.upload({ content: "hello" }, "/etc/example/file", { owner: "root", group: "adm", mode: "640" });
  const path = mock.putCalls[0]?.path;
  assert.match(path ?? "", /^\/etc\/example\/file\.mizar-new-[0-9a-f-]+$/);
  assert.deepEqual(mock.putCalls[0], {
    source: { content: Buffer.from("hello", "utf8") },
    path,
    mode: 0o600,
  });
  assert.deepEqual(mock.execCalls.map((call) => call.command), [
    "mkdir -p -- /etc/example",
    `chown root:adm -- ${path}`,
    `chmod 640 -- ${path}`,
    `mv -f -- ${path} /etc/example/file`,
  ]);
});

test("upload cleans up the temporary file when a command fails", async () => {
  const mock = mockClient();
  mock.onExec(async (command) => {
    if (command.startsWith("chmod ")) return { ...success, code: 1, stderr: "denied" };
    return success;
  });
  const host = createBaseHost({ name: "live", client: mock.client, dryRun: false });
  await assert.rejects(host.upload({ content: new Uint8Array([1]) }, "/etc/file", { mode: "600" }), CommandError);
  const tmp = mock.putCalls[0]?.path;
  assert.ok(tmp);
  assert.equal(mock.execCalls.at(-1)?.command, `rm -f -- ${tmp}`);
});

test("sudo upload stages, copies beside the destination, sets metadata, and cleans stage", async () => {
  const mock = mockClient();
  const host = createBaseHost({ name: "live", client: mock.client, dryRun: false });
  await host.upload({ src: "./local-file" }, "/etc/example/file", { sudo: true, owner: "root", group: "adm", mode: "640" });
  const stage = mock.putCalls[0]?.path;
  assert.match(stage ?? "", /^\/tmp\/mizar-upload-[0-9a-f-]+$/);
  assert.deepEqual(mock.putCalls[0], { source: { src: "./local-file" }, path: stage, mode: 0o600 });
  const tmp = `/etc/example/file.mizar-new-${stage?.slice("/tmp/mizar-upload-".length)}`;
  assert.deepEqual(mock.execCalls.map((call) => call.command), [
    "sudo -n -- mkdir -p -- /etc/example",
    `sudo -n -- cp -- ${stage} ${tmp}`,
    `sudo -n -- chmod 640 -- ${tmp}`,
    `sudo -n -- chown root:adm -- ${tmp}`,
    `sudo -n -- mv -f -- ${tmp} /etc/example/file`,
    `rm -f -- ${stage}`,
  ]);
});

test("sudo upload cleans temporary destination and stage after an error", async () => {
  const mock = mockClient();
  mock.onExec(async (command) => {
    if (command.includes(" cp -- ")) return { ...success, code: 1, stderr: "denied" };
    return success;
  });
  const host = createBaseHost({ name: "live", client: mock.client, dryRun: false });
  await assert.rejects(host.upload({ content: "hello" }, "/etc/file", { sudo: true }), CommandError);
  const stage = mock.putCalls[0]?.path;
  const tmp = `/etc/file.mizar-new-${stage?.slice("/tmp/mizar-upload-".length)}`;
  assert.deepEqual(mock.execCalls.slice(-2).map((call) => call.command), [
    `sudo -n -- rm -f -- ${tmp}`,
    `rm -f -- ${stage}`,
  ]);
});
