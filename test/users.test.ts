import assert from "node:assert/strict";
import test from "node:test";
import { ConfigError } from "../src/errors.ts";
import { attachPlugins } from "../src/plugin.ts";
import { usersPlugin } from "../src/plugins/users.ts";
import { createRun } from "../src/run.ts";
import type { BaseHost, Command, CommandOptions, ReadResult, UploadOptions, UploadSource } from "../src/types.ts";

type SetupOptions = {
  dryRun?: boolean;
  userExists?: boolean;
  passwd?: string;
  groups?: string;
  primaryGroup?: string;
  authorizedKeys?: string;
};

function setup(options: SetupOptions = {}) {
  const reads: Array<{ cmd: Command; opts?: CommandOptions }> = [];
  const execs: Array<{ cmd: Command; opts?: CommandOptions }> = [];
  const uploads: Array<{ source: UploadSource; dest: string; opts?: UploadOptions }> = [];
  const host: BaseHost = {
    name: "mock",
    async read(cmd, opts): Promise<ReadResult> {
      reads.push({ cmd, opts });
      const args = cmd as readonly string[];
      if (args[0] === "getent" && args[1] === "passwd") {
        return options.userExists
          ? { code: 0, stdout: options.passwd ?? "demo:x:1000:1000:Demo:/home/demo:/bin/bash\n", stderr: "", duration: 0 }
          : { code: 2, stdout: "", stderr: "missing", duration: 0 };
      }
      if (args[0] === "id" && args[1] === "-Gn") {
        return { code: 0, stdout: `${options.groups ?? "demo"}\n`, stderr: "", duration: 0 };
      }
      if (args[0] === "id" && args[1] === "-gn") {
        return { code: 0, stdout: `${options.primaryGroup ?? "demo"}\n`, stderr: "", duration: 0 };
      }
      if (args[0] === "cat" && options.authorizedKeys !== undefined) {
        return { code: 0, stdout: options.authorizedKeys, stderr: "", duration: 0 };
      }
      return { code: 1, stdout: "", stderr: "missing", duration: 0 };
    },
    async exec(cmd, opts) {
      execs.push({ cmd, opts });
      return { status: "changed", code: 0, stdout: "", stderr: "", duration: 0 };
    },
    async reconnect() { throw new Error("Unexpected reconnect"); },
    async upload(source, dest, opts) {
      uploads.push({ source, dest, opts });
    },
  };
  const { run } = createRun({ dryRun: options.dryRun ?? false });
  const attached = attachPlugins(host, run, [usersPlugin], []);
  return { host: attached, reads, execs, uploads };
}

test("creates a user with groups and shell", async () => {
  const ctx = setup();
  assert.deepEqual(await ctx.host.ensureUser({ name: "demo", groups: ["wheel", "audio"], shell: "/bin/zsh" }), {
    status: "changed", message: "created user demo",
  });
  assert.deepEqual(ctx.execs[0]?.cmd, ["useradd", "--create-home", "--shell", "/bin/zsh", "--groups", "wheel,audio", "--", "demo"]);
});

test("leaves a matching user unchanged", async () => {
  const ctx = setup({ userExists: true, groups: "demo wheel", passwd: "demo:x:1000:1000:Demo:/home/demo:/bin/zsh\n" });
  assert.deepEqual(await ctx.host.ensureUser({ name: "demo", groups: ["wheel"], shell: "/bin/zsh" }), {
    status: "unchanged", message: "user demo up to date",
  });
  assert.equal(ctx.execs.length, 0);
});

test("adds missing groups and changes shell with usermod --append", async () => {
  const ctx = setup({ userExists: true, groups: "demo", passwd: "demo:x:1000:1000:Demo:/home/demo:/bin/bash\n" });
  assert.deepEqual(await ctx.host.ensureUser({ name: "demo", groups: ["wheel", "audio"], shell: "/bin/zsh" }), {
    status: "changed", message: "updated user demo",
  });
  assert.deepEqual(ctx.execs[0]?.cmd, ["usermod", "--shell", "/bin/zsh", "--append", "--groups", "wheel,audio", "--", "demo"]);
});

test("plans user creation and update during dry run", async () => {
  const create = setup({ dryRun: true });
  assert.deepEqual(await create.host.ensureUser({ name: "demo" }), { status: "planned", message: "create user demo" });
  const update = setup({ dryRun: true, userExists: true, groups: "demo" });
  assert.deepEqual(await update.host.ensureUser({ name: "demo", groups: ["wheel"] }), { status: "planned", message: "update user demo" });
  assert.equal(create.execs.length + update.execs.length, 0);
});

test("forwards sudo to user reads and commands", async () => {
  const ctx = setup();
  await ctx.host.ensureUser({ name: "demo", sudo: true });
  assert.ok(ctx.reads.every(({ opts }) => opts?.sudo === true));
  assert.equal(ctx.execs[0]?.opts?.sudo, true);
});

test("adds an authorized key with secure directory and file metadata", async () => {
  const ctx = setup({ userExists: true, primaryGroup: "staff" });
  assert.deepEqual(await ctx.host.ensureAuthorizedKey({ user: "demo", key: "  ssh-ed25519 AAAA demo  " }), {
    status: "changed", message: "added authorized key for demo",
  });
  assert.deepEqual(ctx.execs[0]?.cmd, ["install", "-d", "-m", "0700", "-o", "demo", "-g", "staff", "--", "/home/demo/.ssh"]);
  assert.deepEqual(ctx.uploads[0], {
    source: { content: "ssh-ed25519 AAAA demo\n" },
    dest: "/home/demo/.ssh/authorized_keys",
    opts: { owner: "demo", group: "staff", mode: "600", sudo: undefined },
  });
});

test("keeps an existing authorized key unchanged", async () => {
  const ctx = setup({ userExists: true, authorizedKeys: "ssh-ed25519 AAAA demo\n" });
  assert.deepEqual(await ctx.host.ensureAuthorizedKey({ user: "demo", key: " ssh-ed25519 AAAA demo " }), {
    status: "unchanged", message: "key already present for demo",
  });
  assert.equal(ctx.execs.length, 0);
  assert.equal(ctx.uploads.length, 0);
});

test("plans adding an authorized key during dry run", async () => {
  const ctx = setup({ dryRun: true, userExists: true });
  assert.deepEqual(await ctx.host.ensureAuthorizedKey({ user: "demo", key: "ssh-ed25519 AAAA demo" }), {
    status: "planned", message: "add authorized key for demo",
  });
  assert.equal(ctx.execs.length, 0);
  assert.equal(ctx.uploads.length, 0);
});

test("rejects empty and multiline authorized keys", async () => {
  const ctx = setup();
  await assert.rejects(ctx.host.ensureAuthorizedKey({ user: "demo", key: "  " }), ConfigError);
  await assert.rejects(ctx.host.ensureAuthorizedKey({ user: "demo", key: "ssh-ed25519 AAAA\nssh-rsa BBBB" }), ConfigError);
  assert.equal(ctx.reads.length, 0);
});

test("forwards sudo to authorized key reads, directory creation, and upload", async () => {
  const ctx = setup({ userExists: true });
  await ctx.host.ensureAuthorizedKey({ user: "demo", key: "ssh-ed25519 AAAA demo", sudo: true });
  assert.ok(ctx.reads.every(({ opts }) => opts?.sudo === true));
  assert.equal(ctx.execs[0]?.opts?.sudo, true);
  assert.equal(ctx.uploads[0]?.opts?.sudo, true);
});
