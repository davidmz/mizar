import assert from "node:assert/strict";
import test from "node:test";
import { ConfigError } from "../src/errors.ts";
import { attachPlugins } from "../src/plugin.ts";
import { aptPlugin } from "../src/plugins/apt.ts";
import { createRun } from "../src/run.ts";
import type { BaseHost, Command, CommandOptions, ReadResult, UploadOptions, UploadSource } from "../src/types.ts";

function setup(options: { dryRun?: boolean; installed?: readonly string[]; keyExists?: boolean; list?: string } = {}) {
  const execs: Array<{ cmd: Command; opts?: CommandOptions }> = [];
  const reads: Array<{ cmd: Command; opts?: CommandOptions }> = [];
  const uploads: Array<{ source: UploadSource; dest: string; opts?: UploadOptions }> = [];
  const installed = new Set(options.installed ?? []);
  const host: BaseHost = {
    name: "mock",
    async read(cmd, opts): Promise<ReadResult> {
      reads.push({ cmd, opts });
      const args = cmd as readonly string[];
      if (args[0] === "dpkg-query") {
        const stdout = args.slice(4).filter((name) => installed.has(name)).map((name) => `${name}\tinstall ok installed\n`).join("");
        return { code: 0, stdout, stderr: "", duration: 0 };
      }
      if (args[0] === "test") return { code: options.keyExists ? 0 : 1, stdout: "", stderr: "", duration: 0 };
      if (args[0] === "cat" && options.list !== undefined) return { code: 0, stdout: options.list, stderr: "", duration: 0 };
      return { code: 1, stdout: "", stderr: "", duration: 0 };
    },
    async exec(cmd, opts) {
      execs.push({ cmd, opts });
      return { status: "changed", code: 0, stdout: "", stderr: "", duration: 0 };
    },
    async reconnect() { throw new Error("Unexpected reconnect"); },
    async upload(source, dest, opts) { uploads.push({ source, dest, opts }); },
  };
  const { run } = createRun({ dryRun: options.dryRun ?? false });
  const attached = attachPlugins(host, run, [aptPlugin], []);
  return { host: attached, execs, reads, uploads };
}

const argsOf = (cmd: Command): readonly string[] => typeof cmd === "string" ? [cmd] : cmd;

test("ensurePackages leaves installed packages unchanged", async () => {
  const { host, execs } = setup({ installed: ["curl"] });
  assert.deepEqual(await host.ensurePackages(["curl"]), { status: "unchanged", message: "all packages installed" });
  assert.equal(execs.length, 0);
});

test("ensurePackages updates once and installs missing packages", async () => {
  const { host, execs, reads } = setup({ installed: ["curl"] });
  const result = await host.ensurePackages(["curl", "git", "git"]);
  assert.equal(result.status, "changed");
  assert.deepEqual(execs.map(({ cmd }) => argsOf(cmd).slice(0, 2)), [["apt-get", "update"], ["apt-get", "install"]]);
  assert.deepEqual(argsOf(execs[0]!.cmd), ["apt-get", "update", "-o", "DPkg::Lock::Timeout=120"]);
  assert.deepEqual(argsOf(execs[1]!.cmd), ["apt-get", "install", "-y", "-o", "DPkg::Lock::Timeout=120", "--", "git"]);
  assert.deepEqual(execs.map(({ opts }) => opts?.env), [{ DEBIAN_FRONTEND: "noninteractive" }, { DEBIAN_FRONTEND: "noninteractive" }]);
  assert.equal(reads[0]?.opts?.check, false);
});

test("ensurePackages skips a redundant update on the same host", async () => {
  const { host, execs } = setup();
  await host.ensurePackages(["git"]);
  await host.ensurePackages(["curl"]);
  assert.equal(execs.filter(({ cmd }) => argsOf(cmd)[1] === "update").length, 1);
});

test("ensurePackages plans installs in dry run", async () => {
  const { host, execs } = setup({ dryRun: true });
  assert.equal((await host.ensurePackages(["git"])).status, "planned");
  assert.equal(execs.length, 0);
});

test("ensurePackages forwards sudo", async () => {
  const { host, execs, reads } = setup();
  await host.ensurePackages(["git"], { sudo: true });
  assert.equal(reads[0]?.opts?.sudo, true);
  assert.ok(execs.every(({ opts }) => opts?.sudo === true));
});

test("ensureAptRepo leaves matching repository unchanged", async () => {
  const line = "deb [signed-by=/etc/apt/keyrings/docker.asc] https://example.test stable main\n";
  const { host, execs, uploads } = setup({ keyExists: true, list: line });
  assert.equal((await host.ensureAptRepo({ name: "docker", key: "armored", source: "https://example.test stable main" })).status, "unchanged");
  assert.equal(execs.length, 0);
  assert.equal(uploads.length, 0);
});

test("ensureAptRepo configures key and source then updates apt", async () => {
  const { host, execs, uploads } = setup();
  assert.equal((await host.ensureAptRepo({ name: "docker", key: "armored", source: "https://example.test stable main" })).status, "changed");
  assert.deepEqual(uploads.map(({ dest }) => dest), ["/etc/apt/keyrings/docker.asc", "/etc/apt/sources.list.d/docker.list"]);
  assert.deepEqual(uploads[1]?.source, { content: "deb [signed-by=/etc/apt/keyrings/docker.asc] https://example.test stable main\n" });
  assert.deepEqual(argsOf(execs.at(-1)!.cmd), ["apt-get", "update", "-o", "DPkg::Lock::Timeout=120"]);
});

test("ensureAptRepo plans changes in dry run", async () => {
  const { host, execs, uploads } = setup({ dryRun: true });
  assert.equal((await host.ensureAptRepo({ name: "docker", key: "armored", source: "https://example.test stable" })).status, "planned");
  assert.equal(execs.length, 0);
  assert.equal(uploads.length, 0);
});

test("ensureAptRepo rejects invalid names", async () => {
  const { host } = setup();
  await assert.rejects(host.ensureAptRepo({ name: "../docker", key: "armored", source: "https://example.test stable" }), ConfigError);
});

test("ensureAptRepo forwards sudo", async () => {
  const { host, execs, reads, uploads } = setup();
  await host.ensureAptRepo({ name: "docker", key: "armored", source: "https://example.test stable", sudo: true });
  assert.ok(reads.every(({ opts }) => opts?.sudo === true));
  assert.ok(execs.every(({ opts }) => opts?.sudo === true));
  assert.ok(uploads.every(({ opts }) => opts?.sudo === true));
});
