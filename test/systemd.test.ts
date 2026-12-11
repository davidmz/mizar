import assert from "node:assert/strict";
import test from "node:test";
import { attachPlugins } from "../src/plugin.ts";
import { createRun } from "../src/run.ts";
import { createSystemdPlugin } from "../src/plugins/systemd.ts";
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
  return { host: attachPlugins(host, run, [], [createSystemdPlugin()]), reads, execs };
}

function updateSetup(active: "active" | "inactive" | "missing", dryRun = false, failAction?: string, enabled = false) {
  const events: string[] = [];
  let liveActive = active === "active";
  let installed = active !== "missing";
  const { run } = createRun({ dryRun });
  const host: BaseHost = {
    name: "test",
    async read(cmd, opts): Promise<ReadResult> {
      if (typeof cmd === "string") throw new Error("Expected systemctl arguments");
      events.push(`read ${cmd.slice(1).join(" ")}`);
      if (cmd[1] === "show") return { code: installed ? 0 : 1, stdout: `LoadState=${installed ? "loaded" : "not-found"}\nActiveState=${liveActive ? "active" : "inactive"}\n`, stderr: "", duration: 0 };
      if (cmd[1] === "is-enabled" && installed) return { code: enabled ? 0 : 1, stdout: enabled ? "enabled\n" : "disabled\n", stderr: "", duration: 0 };
      throw new Error(`Unexpected read ${cmd.join(" ")}`);
    },
    async exec(cmd, opts) {
      if (typeof cmd === "string") throw new Error("Expected systemctl arguments");
      const action = cmd[1];
      assert.ok(action);
      events.push(action);
      if (action === failAction) {
        failAction = undefined;
        if (action === "restart") liveActive = false;
        throw new Error(`failed ${action}`);
      }
      if (action === "restart" || action === "start") liveActive = true;
      if (action === "stop") liveActive = false;
      return { status: "changed", code: 0, stdout: "", stderr: "", duration: 0 };
    },
    async reconnect() { throw new Error("Unexpected reconnect"); },
    async upload() {},
  };
  const attached = attachPlugins(host, run, [], [createSystemdPlugin("en")]);
  const prepare = async () => {
    events.push("prepare");
    installed = true;
    run.onUndo(async () => { events.push("files undo"); installed = active !== "missing"; });
  };
  return { host: attached, run, events, prepare };
}

test("updates, waits for readiness, then adjusts enablement", async () => {
  const { host, events, prepare } = updateSetup("inactive");
  await host.updateService("demo", { prepare, ready: async () => { events.push("ready"); }, enabled: true });
  assert.deepEqual(events.filter((event) => !event.startsWith("read ")), ["prepare", "daemon-reload", "restart", "ready", "enable"]);
});

test("first install failure stops the service before undoing unit files", async () => {
  const { host, events, prepare } = updateSetup("missing");
  await assert.rejects(host.updateService("demo", { prepare, ready: async () => { throw new Error("not ready"); } }));
  assert.deepEqual(events.filter((event) => !event.startsWith("read ")), ["prepare", "daemon-reload", "restart", "stop", "files undo", "daemon-reload"]);
});

test("failed first enable removes new boot links before undoing the unit", async () => {
  const { host, events, prepare } = updateSetup("missing", false, "enable");
  await assert.rejects(host.updateService("demo", { prepare, enabled: true }), /failed enable/);
  assert.deepEqual(events.filter((event) => !event.startsWith("read ")), ["prepare", "daemon-reload", "restart", "enable", "disable", "stop", "files undo", "daemon-reload"]);
});

test("failed disable restores the old unit before enabling it again", async () => {
  const { host, events, prepare } = updateSetup("active", false, "disable", true);
  await assert.rejects(host.updateService("demo", { prepare, enabled: false }), /failed disable/);
  assert.deepEqual(events.filter((event) => !event.startsWith("read ")), ["prepare", "daemon-reload", "restart", "disable", "files undo", "daemon-reload", "restart", "enable"]);
});

test("failed update restores files before reloading and restarting an active service", async () => {
  const { host, events, prepare } = updateSetup("active");
  await assert.rejects(host.updateService("demo", { prepare, ready: async () => { throw new Error("not ready"); } }));
  assert.deepEqual(events.filter((event) => !event.startsWith("read ")), ["prepare", "daemon-reload", "restart", "files undo", "daemon-reload", "restart"]);
});

test("failed restart recovers an initially active service even when it is now inactive", async () => {
  const { host, events, prepare } = updateSetup("active", false, "restart");
  await assert.rejects(host.updateService("demo", { prepare }), /failed restart/);
  assert.deepEqual(events.filter((event) => !event.startsWith("read ")), ["prepare", "daemon-reload", "restart", "files undo", "daemon-reload", "restart"]);
});

test("failed update leaves an initially inactive service stopped", async () => {
  const { host, events, prepare } = updateSetup("inactive");
  await assert.rejects(host.updateService("demo", { prepare, ready: async () => { throw new Error("not ready"); } }));
  assert.deepEqual(events.filter((event) => !event.startsWith("read ")), ["prepare", "daemon-reload", "restart", "stop", "files undo", "daemon-reload"]);
});

test("dry run prepares but skips probes, readiness, and systemd actions", async () => {
  const { host, events, prepare } = updateSetup("active", true);
  assert.deepEqual(await host.updateService("demo", { prepare, ready: async () => { events.push("ready"); } }), { status: "planned", message: "update service demo" });
  assert.deepEqual(events, ["prepare"]);
});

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
