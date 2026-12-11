import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ConfigError } from "../src/errors.ts";
import { createRun } from "../src/run.ts";
import { attachPlugins } from "../src/plugin.ts";
import { filesPlugin } from "../src/plugins/files.ts";
import type { BaseHost, Command, CommandOptions, EnsureDirOptions, EnsureFileOptions, ReadResult, UploadOptions, UploadSource } from "../src/types.ts";

type State = {
  content: Uint8Array;
  owner: string;
  group: string;
  mode: string;
  kind?: "file" | "directory" | "symlink";
  target?: string;
  files?: Record<string, Uint8Array>;
} | undefined;

function setup(options: { dryRun?: boolean; initial?: State; failUpload?: boolean } = {}) {
  let state = options.initial;
  const reads: Array<{ cmd: Command; opts?: CommandOptions }> = [];
  const execs: Array<{ cmd: Command; opts?: CommandOptions }> = [];
  const uploads: Array<{ source: UploadSource; dest: string; opts?: UploadOptions }> = [];
  const host: BaseHost = {
    name: "mock",
    async read(cmd, opts): Promise<ReadResult> {
      reads.push({ cmd, opts });
      const args = cmd as readonly string[];
      if (args[0] === "cat" && state && state.kind !== "directory") {
        return { code: 0, stdout: Buffer.from(state.content).toString(), stderr: "", duration: 0 };
      }
      if (args[0] === "readlink" && state?.kind === "symlink") {
        return { code: 0, stdout: `${state.target ?? ""}\n`, stderr: "", duration: 0 };
      }
      if (args[0] === "stat" && state) {
        const fileType = state.kind === "directory"
          ? "directory"
          : state.kind === "symlink"
            ? "symbolic link"
            : "regular file";
        if (args[2] === "%F\t%U\t%G\t%a") {
          return { code: 0, stdout: `${fileType}\t${state.owner}\t${state.group}\t${state.mode}\n`, stderr: "", duration: 0 };
        }
        if (args[2] === "%F") {
          return { code: 0, stdout: `${fileType}\n`, stderr: "", duration: 0 };
        }
        return { code: 0, stdout: `${state.owner} ${state.group} ${state.mode}\n`, stderr: "", duration: 0 };
      }
      if (args[0] === "find" && state?.kind === "directory") {
        const dest = args[1]!;
        const lines = Object.entries(state.files ?? {}).map(([rel, data]) => {
          const hash = createHash("sha256").update(data).digest("hex");
          return `${hash}  ${dest}/${rel}`;
        });
        return { code: 0, stdout: lines.length ? `${lines.join("\n")}\n` : "", stderr: "", duration: 0 };
      }
      if (args[0] === "sha256sum" && state) {
        const hash = createHash("sha256").update(state.content).digest("hex");
        return { code: 0, stdout: `${hash}  ${args[2]}\n`, stderr: "", duration: 0 };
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
      if (options.failUpload) throw new Error("upload failed");
      const bytes = "content" in source && source.content !== undefined
        ? typeof source.content === "string" ? Buffer.from(source.content) : source.content
        : new Uint8Array();
      state = { content: bytes, owner: opts?.owner ?? state?.owner ?? "user", group: opts?.group ?? state?.group ?? "group", mode: opts?.mode?.replace(/^0+/, "") || state?.mode || "644" };
    },
  };
  const { run, getReport } = createRun({ dryRun: options.dryRun ?? false });
  const hostWithFiles = attachPlugins(host, run, [filesPlugin], []);
  return { host: hostWithFiles, run, getReport, reads, execs, uploads };
}
 
const initial = (content = "old", owner = "user", group = "group", mode = "644"): NonNullable<State> => ({
  content: Buffer.from(content), owner, group, mode,
});

const text = (
  path: string,
  content: string,
  extra: Partial<Omit<EnsureFileOptions, "path" | "src" | "content">> = {},
): EnsureFileOptions => ({ path, content, ...extra });

test("creates file from content and local source file", async () => {
  const inline = setup();
  assert.deepEqual(await inline.host.ensureFile(text("/tmp/inline", "hello")), { status: "changed", message: "created /tmp/inline" });
  assert.deepEqual(inline.uploads[0]?.source, { content: Buffer.from("hello") });
  assert.equal(inline.execs.length, 0);

  const dir = await mkdtemp(join(tmpdir(), "mizar-files-"));
  try {
    const src = join(dir, "source");
    await writeFile(src, "from disk");
    const fromSource = setup();
    await fromSource.host.ensureFile({ path: "/tmp/source", src });
    assert.deepEqual(fromSource.uploads[0]?.source, { content: Buffer.from("from disk") });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("leaves matching file unchanged without uploading", async () => {
  const ctx = setup({ initial: initial("same") });
  const result = await ctx.host.ensureFile(text("/etc/config", "same", { owner: "user", group: "group", mode: "0644" }));
  assert.deepEqual(result, { status: "unchanged", message: "/etc/config up to date" });
  assert.equal(ctx.uploads.length, 0);
  assert.equal(ctx.reads.length, 2);
});

test("updates content and metadata differences", async () => {
  const byHash = setup({ initial: initial("old") });
  assert.equal((await byHash.host.ensureFile(text("/etc/config", "new"))).status, "changed");
  assert.equal(byHash.uploads.length, 1);

  const byMetadata = setup({ initial: initial("same", "other", "group", "600") });
  await byMetadata.host.ensureFile(text("/etc/config", "same", { owner: "user", mode: "0644" }));
  assert.equal(byMetadata.uploads.length, 1);
  assert.equal(byMetadata.reads.length, 1);
});

test("ifMissing skips an existing file", async () => {
  const ctx = setup({ initial: initial() });
  assert.deepEqual(await ctx.host.ensureFile(text("/etc/config", "replacement", { ifMissing: true })), {
    status: "unchanged", message: "/etc/config already exists",
  });
  assert.equal(ctx.reads.length, 1);
  assert.equal(ctx.uploads.length, 0);
});

test("dry run plans without upload or backup", async () => {
  const ctx = setup({ dryRun: true, initial: initial() });
  assert.deepEqual(await ctx.host.ensureFile(text("/etc/config", "new")), { status: "planned", message: "update /etc/config" });
  assert.equal(ctx.uploads.length, 0);
  assert.equal(ctx.execs.length, 0);
});

test("does not back up outside an attempt", async () => {
  const ctx = setup({ initial: initial() });
  await ctx.host.ensureFile(text("/etc/config", "new"));
  assert.equal(ctx.execs.length, 0);
});

test("backs up inside an attempt and removes backup after success", async () => {
  const ctx = setup({ initial: initial() });
  await ctx.run.attempt(async () => { await ctx.host.ensureFile(text("/etc/config", "new")); });
  assert.deepEqual((ctx.execs[0]?.cmd as readonly string[]).slice(0, 3), ["cp", "-a", "--"]);
  assert.deepEqual((ctx.execs[1]?.cmd as readonly string[]).slice(0, 3), ["rm", "-f", "--"]);
  assert.match((ctx.execs[0]?.cmd as readonly string[])[4] ?? "", /^\/etc\/config\.mizar-backup-/);
});

test("restores an existing file and removes a newly created file on attempt failure", async () => {
  const existing = setup({ initial: initial() });
  await assert.rejects(existing.run.attempt(async () => {
    await existing.host.ensureFile(text("/etc/config", "new"));
    throw new Error("later failure");
  }), /later failure/);
  assert.deepEqual((existing.execs[1]?.cmd as readonly string[]).slice(0, 3), ["mv", "-f", "--"]);

  const fresh = setup();
  await assert.rejects(fresh.run.attempt(async () => {
    await fresh.host.ensureFile(text("/etc/new", "new"));
    throw new Error("later failure");
  }), /later failure/);
  assert.deepEqual((fresh.execs[0]?.cmd as readonly string[]).slice(0, 3), ["rm", "-f", "--"]);
  assert.deepEqual((fresh.execs[0]?.cmd as readonly string[])[3], "/etc/new");
});

test("removes a backup when upload itself fails", async () => {
  const ctx = setup({ initial: initial(), failUpload: true });
  await assert.rejects(ctx.run.attempt(async () => ctx.host.ensureFile(text("/etc/config", "new"))), /upload failed/);
  assert.equal(ctx.execs.length, 2);
  assert.deepEqual((ctx.execs[1]?.cmd as readonly string[]).slice(0, 3), ["rm", "-f", "--"]);
});

test("forwards sudo to reads, backup commands, and upload", async () => {
  const ctx = setup({ initial: initial() });
  await ctx.run.attempt(async () => ctx.host.ensureFile(text("/etc/config", "new", { sudo: true })));
  assert.ok(ctx.reads.every(({ opts }) => opts?.sudo === true));
  assert.ok(ctx.execs.every(({ opts }) => opts?.sudo === true));
  assert.equal(ctx.uploads[0]?.opts?.sudo, true);
});

test("ensureLine creates, appends, preserves metadata, and skips existing lines", async () => {
  const fresh = setup();
  assert.deepEqual(await fresh.host.ensureLine({ path: "/etc/config", line: "added" }), { status: "changed", message: "added line to /etc/config" });
  assert.equal(Buffer.from(fresh.uploads[0]!.source.content!).toString(), "added\n");

  const existing = setup({ initial: initial("first\n", "root", "caddy", "640") });
  await existing.host.ensureLine({ path: "/etc/caddy/Caddyfile", line: "added" });
  assert.equal(Buffer.from(existing.uploads[0]!.source.content!).toString(), "first\nadded\n");
  assert.deepEqual(existing.uploads[0]?.opts, { owner: "root", group: "caddy", mode: "640", sudo: undefined });

  const unchanged = setup({ initial: initial("first\nadded\n") });
  assert.equal((await unchanged.host.ensureLine({ path: "/etc/config", line: "added" })).status, "unchanged");
  assert.equal(unchanged.uploads.length, 0);
});

test("ensureLine supports dry run, attempt rollback, upload cleanup, and sudo", async () => {
  const dry = setup({ dryRun: true });
  assert.equal((await dry.host.ensureLine({ path: "/etc/config", line: "added" })).status, "planned");
  assert.equal(dry.uploads.length, 0);

  const rollback = setup({ initial: initial("first") });
  await assert.rejects(rollback.run.attempt(async () => {
    await rollback.host.ensureLine({ path: "/etc/config", line: "added" });
    throw new Error("later failure");
  }), /later failure/);
  assert.deepEqual((rollback.execs[1]?.cmd as readonly string[]).slice(0, 3), ["mv", "-f", "--"]);

  const cleanup = setup({ initial: initial("first"), failUpload: true });
  await assert.rejects(cleanup.run.attempt(async () => cleanup.host.ensureLine({ path: "/etc/config", line: "added" })), /upload failed/);
  assert.deepEqual((cleanup.execs[1]?.cmd as readonly string[]).slice(0, 3), ["rm", "-f", "--"]);

  const sudo = setup();
  await sudo.host.ensureLine({ path: "/etc/config", line: "added", sudo: true });
  assert.ok(sudo.reads.every(({ opts }) => opts?.sudo === true));
  assert.equal(sudo.uploads[0]?.opts?.sudo, true);
});

test("ensureLine rejects lines containing line breaks", async () => {
  const ctx = setup();
  await assert.rejects(ctx.host.ensureLine({ path: "/etc/config", line: "a\nb" }), ConfigError);
  await assert.rejects(ctx.host.ensureLine({ path: "/etc/config", line: "a\rb" }), ConfigError);
  await assert.rejects(ctx.host.ensureLine({ path: "/etc/config", line: "a\r\nb" }), ConfigError);
  assert.equal(ctx.reads.length, 0);
  assert.equal(ctx.uploads.length, 0);
});

test("ensureDir creates and leaves matching directories unchanged", async () => {
  const created = setup();
  assert.deepEqual(await created.host.ensureDir({ path: "/var/app", mode: "0755" }), { status: "changed", message: "created dir /var/app" });
  assert.deepEqual(created.execs.map(({ cmd }) => cmd), [["mkdir", "-p", "--", "/var/app"], ["chmod", "0755", "--", "/var/app"]]);

  const existing = setup({ initial: { ...initial(""), kind: "directory", mode: "755" } });
  assert.equal((await existing.host.ensureDir({ path: "/var/app", mode: "0755" })).status, "unchanged");
  assert.equal(existing.execs.length, 0);
});

test("ensureDir updates metadata, supports dry run, rejects files, and is not reversible", async () => {
  const updated = setup({ initial: { ...initial(""), kind: "directory", owner: "old", mode: "700" } });
  await updated.host.ensureDir({ path: "/var/app", owner: "app", group: "app", mode: "0750" });
  assert.deepEqual(updated.execs.map(({ cmd }) => cmd), [["chown", "app:app", "--", "/var/app"], ["chmod", "0750", "--", "/var/app"]]);

  const dry = setup({ dryRun: true });
  assert.equal((await dry.host.ensureDir({ path: "/var/app" })).status, "planned");
  assert.equal(dry.execs.length, 0);
  const file = setup({ initial: initial() });
  await assert.rejects(file.host.ensureDir({ path: "/var/app" }), /exists and is not a directory \(regular file\)/);

  const attempt = setup();
  await attempt.run.attempt(async () => { await attempt.host.ensureDir({ path: "/var/app" }); });
  assert.deepEqual(attempt.execs[0]?.cmd, ["mkdir", "-p", "--", "/var/app"]);
  assert.equal(attempt.execs.length, 1);
});

test("ensureDir forwards sudo to its read and commands", async () => {
  const ctx = setup();
  await ctx.host.ensureDir({ path: "/var/app", mode: "0755", sudo: true });
  assert.ok(ctx.reads.every(({ opts }) => opts?.sudo === true));
  assert.ok(ctx.execs.every(({ opts }) => opts?.sudo === true));
});

test("ensureSymlink creates, updates atomically, skips matching, and rolls back in attempt", async () => {
  const created = setup();
  const res = await created.host.ensureSymlink({ path: "/srv/app/current", target: "/srv/app/releases/v1", sudo: true });
  assert.equal(res.status, "changed");
  assert.equal(created.execs[0]?.cmd[0], "mkdir");
  assert.equal(created.execs[1]?.cmd[0], "ln");
  assert.equal(created.execs[2]?.cmd[0], "mv");
  assert.ok(created.execs.every(({ opts }) => opts?.sudo === true));

  const same = setup({ initial: { ...initial(""), kind: "symlink", target: "/srv/app/releases/v1" } });
  assert.equal((await same.host.ensureSymlink({ path: "/srv/app/current", target: "/srv/app/releases/v1" })).status, "unchanged");
  assert.equal(same.execs.length, 0);

  const dry = setup({ dryRun: true });
  assert.equal((await dry.host.ensureSymlink({ path: "/srv/app/current", target: "/srv/app/releases/v2" })).status, "planned");
  assert.equal(dry.execs.length, 0);

  const conflict = setup({ initial: { ...initial(""), kind: "directory" } });
  await assert.rejects(
    conflict.host.ensureSymlink({ path: "/srv/app/current", target: "/srv/app/releases/v1" }),
    /not a symlink/,
  );

  const rollback = setup({ initial: { ...initial(""), kind: "symlink", target: "/srv/app/releases/v1" } });
  await assert.rejects(rollback.run.attempt(async () => {
    await rollback.host.ensureSymlink({ path: "/srv/app/current", target: "/srv/app/releases/v2" });
    throw new Error("healthcheck failed");
  }), /healthcheck failed/);
  const lnCmds = rollback.execs.map(({ cmd }) => cmd as readonly string[]).filter((c) => c[0] === "ln");
  assert.equal(lnCmds[0]?.[3], "/srv/app/releases/v2");
  assert.equal(lnCmds[1]?.[3], "/srv/app/releases/v1");
});

test("ensureAbsent skips missing, removes existing, supports dry run and attempt rollback", async () => {
  const missing = setup();
  assert.equal((await missing.host.ensureAbsent({ path: "/etc/old.conf" })).status, "unchanged");
  assert.equal(missing.execs.length, 0);

  const dry = setup({ dryRun: true, initial: initial("x") });
  assert.equal((await dry.host.ensureAbsent({ path: "/etc/old.conf" })).status, "planned");
  assert.equal(dry.execs.length, 0);

  const direct = setup({ initial: initial("x") });
  assert.equal((await direct.host.ensureAbsent({ path: "/etc/old.conf", sudo: true })).status, "changed");
  assert.deepEqual(direct.execs[0]?.cmd, ["rm", "-rf", "--", "/etc/old.conf"]);
  assert.equal(direct.execs[0]?.opts?.sudo, true);

  const rollback = setup({ initial: initial("x") });
  await assert.rejects(rollback.run.attempt(async () => {
    await rollback.host.ensureAbsent({ path: "/etc/old.conf" });
    throw new Error("abort");
  }), /abort/);
  assert.deepEqual((rollback.execs[0]?.cmd as readonly string[]).slice(0, 3), ["mv", "-f", "--"]);
  assert.deepEqual((rollback.execs[1]?.cmd as readonly string[]).slice(0, 3), ["mv", "-f", "--"]);
  assert.deepEqual((rollback.execs[2]?.cmd as readonly string[]).slice(0, 3), ["rm", "-rf", "--"]);
});

test("uploadDir uploads changed files, skips unchanged, deletes extraneous, and supports dry run", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mizar-upload-dir-"));
  try {
    await mkdir(join(dir, "assets"), { recursive: true });
    await writeFile(join(dir, "index.html"), "<h1>v1</h1>\n");
    await writeFile(join(dir, "assets", "app.js"), "console.log(1);\n");

    const fresh = setup();
    const res = await fresh.host.uploadDir({ src: dir, dest: "/srv/www", owner: "www", mode: "644", dirMode: "755", sudo: true });
    assert.equal(res.status, "changed");
    assert.deepEqual(fresh.uploads.map((u) => u.dest), ["/srv/www/assets/app.js", "/srv/www/index.html"]);
    assert.ok(fresh.execs.some(({ cmd }) => (cmd as readonly string[])[0] === "chown"));
    assert.ok(fresh.execs.some(({ cmd }) => (cmd as readonly string[])[0] === "chmod"));

    const synced = setup({
      initial: {
        ...initial(""),
        kind: "directory",
        files: {
          "index.html": Buffer.from("<h1>v1</h1>\n"),
          "assets/app.js": Buffer.from("console.log(1);\n"),
        },
      },
    });
    assert.equal((await synced.host.uploadDir({ src: dir, dest: "/srv/www" })).status, "unchanged");
    assert.equal(synced.uploads.length, 0);

    const partial = setup({
      initial: {
        ...initial(""),
        kind: "directory",
        files: {
          "index.html": Buffer.from("<h1>v1</h1>\n"),
          "assets/app.js": Buffer.from("old\n"),
          "stale.txt": Buffer.from("remove me\n"),
        },
      },
    });
    const dryPartial = setup({
      dryRun: true,
      initial: {
        ...initial(""),
        kind: "directory",
        files: {
          "index.html": Buffer.from("<h1>v1</h1>\n"),
          "stale.txt": Buffer.from("remove me\n"),
        },
      },
    });
    assert.equal((await dryPartial.host.uploadDir({ src: dir, dest: "/srv/www", delete: true })).status, "planned");
    assert.equal(dryPartial.uploads.length, 0);

    const applied = await partial.host.uploadDir({ src: dir, dest: "/srv/www", delete: true });
    assert.equal(applied.status, "changed");
    assert.deepEqual(partial.uploads.map((u) => u.dest), ["/srv/www/assets/app.js"]);
    assert.ok(partial.execs.some(({ cmd }) => (cmd as readonly string[])[0] === "rm" && (cmd as readonly string[]).includes("/srv/www/stale.txt")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
