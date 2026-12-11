import assert from "node:assert/strict";
import test from "node:test";
import { attachPlugins } from "../src/plugin.ts";
import { createRun } from "../src/run.ts";
import { systemdPlugin } from "../src/plugins/systemd.ts";
import type { BaseHost, Command, CommandOptions, ReadResult } from "../src/types.ts";

function setup(states: { active: string; activeCode?: number; enabled: string; enabledCode?: number }, dryRun = false) {
  const reads: Array<{ cmd: Command; opts?: CommandOptions }> = [];
  const execs: Array<{ cmd: Command; opts?: CommandOptions }> = [];
  const host: BaseHost = {
    name: "test",
    async read(cmd, opts): Promise<ReadResult> {
      reads.push({ cmd, opts });
      const serviceState = cmd[1] === "is-active" ? states.active : states.enabled;
      const code = cmd[1] === "is-active" ? states.activeCode : states.enabledCode;
      return { code: code ?? (serviceState === "active" || serviceState === "enabled" ? 0 : 3), stdout: `${serviceState}\n`, stderr: "", duration: 0 };
    },
    async exec(cmd, opts) {
      execs.push({ cmd, opts });
      return { status: "changed", code: 0, stdout: "", stderr: "", duration: 0 };
    },
    async reconnect() { throw new Error("Unexpected reconnect"); },
    async upload() {},
  };
  const { run } = createRun({ dryRun });
  return { host: attachPlugins(host, run, [], [systemdPlugin]), reads, execs };
}

test("leaves an active and enabled service unchanged", async () => {
  const { host, execs } = setup({ active: "active", enabled: "enabled" });
  assert.deepEqual(await host.ensureService("demo", { running: true, enabled: true }), {
    status: "unchanged", message: "service demo up to date",
  });
  assert.deepEqual(execs, []);
});

test("starts and enables a stopped and disabled service", async () => {
  const { host, execs } = setup({ active: "inactive", enabled: "disabled" });
  assert.deepEqual(await host.ensureService("demo", { running: true, enabled: true }), {
    status: "changed", message: "start, enable demo",
  });
  assert.deepEqual(execs.map(({ cmd }) => cmd), [
    ["systemctl", "start", "--", "demo"],
    ["systemctl", "enable", "--", "demo"],
  ]);
});

test("stops an active service when running is false", async () => {
  const { host, execs } = setup({ active: "active", enabled: "disabled" });
  assert.deepEqual(await host.ensureService("demo", { running: false }), {
    status: "changed", message: "stop demo",
  });
  assert.deepEqual(execs.map(({ cmd }) => cmd), [["systemctl", "stop", "--", "demo"]]);
});

test("plans requested service actions during a dry run", async () => {
  const { host, execs } = setup({ active: "inactive", enabled: "disabled" }, true);
  assert.deepEqual(await host.ensureService("demo", { running: true, enabled: true }), {
    status: "planned", message: "start, enable demo",
  });
  assert.deepEqual(execs, []);
});

test("forwards sudo to state reads and service actions", async () => {
  const { host, reads, execs } = setup({ active: "inactive", enabled: "disabled" });
  await host.ensureService("demo", { running: true, enabled: true, sudo: true });
  assert.equal(reads.length, 2);
  assert.ok(reads.every(({ opts }) => opts?.sudo === true));
  assert.equal(execs.length, 2);
  assert.ok(execs.every(({ opts }) => opts?.sudo === true));
});
