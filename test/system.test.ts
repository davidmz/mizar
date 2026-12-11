import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { ConfigError, HostTimeoutError } from "../src/errors.ts";
import { attachPlugins } from "../src/plugin.ts";
import { createRun } from "../src/run.ts";
import { createSystemPlugin } from "../src/plugins/system.ts";
import type { BaseHost, Command, CommandOptions, Language, ReadResult, ReconnectOptions } from "../src/types.ts";

function setup(opts: {
  dryRun?: boolean;
  bootIds?: string[];
  rebootError?: Error;
  reconnectErrors?: Error[];
  lang?: Language;
  rebootRequired?: boolean;
  bootReadDelay?: number;
} = {}) {
  const reads: Array<{ cmd: Command; opts?: CommandOptions }> = [];
  const execs: Array<{ cmd: Command; opts?: CommandOptions }> = [];
  const reconnects: ReconnectOptions[] = [];
  const events: string[] = [];
  const bootIds = [...(opts.bootIds ?? ["boot-a", "boot-b"])];
  const host: BaseHost = {
    name: "test",
    async read(cmd, readOpts): Promise<ReadResult> {
      reads.push({ cmd, opts: readOpts });
      if (cmd[0] === "test") return { code: opts.rebootRequired ? 0 : 1, stdout: "", stderr: "", duration: 0 };
      if (opts.bootReadDelay) await pause(opts.bootReadDelay);
      return { code: 0, stdout: `${bootIds.shift() ?? "boot-b"}\n`, stderr: "", duration: 0 };
    },
    async exec(cmd, commandOpts) {
      events.push("exec");
      execs.push({ cmd, opts: commandOpts });
      if (opts.rebootError) throw opts.rebootError;
      return { status: "changed", code: 0, stdout: "", stderr: "", duration: 0 };
    },
    async reconnect(reconnectOpts) {
      events.push("reconnect");
      reconnects.push(reconnectOpts ?? {});
      if (opts.reconnectErrors?.length) throw opts.reconnectErrors.shift();
    },
    async upload() {},
  };

  const { run, getReport } = createRun({ dryRun: opts.dryRun ?? false, onLog: (message) => events.push(`log:${message}`) });
  return { host: attachPlugins(host, run, [], [createSystemPlugin(opts.lang ?? "en")]), reads, execs, reconnects, events, logs: getReport().logs };
}

test("logs reboot progress before rebooting and reconnecting", async () => {
  const { host, events, logs } = setup({ rebootRequired: true });
  const result = await host.reboot({ ifRequired: true, delay: 0, interval: 0.01 });
  assert.equal(result.status, "changed");
  assert.deepEqual(logs, ["reboot required", "rebooting", "waiting for the system to reboot"]);
  assert.ok(events.indexOf("log:rebooting") < events.indexOf("exec"));
  assert.ok(events.indexOf("log:waiting for the system to reboot") < events.indexOf("reconnect"));
});

test("confirms a reboot by observing a changed boot ID after an unchanged probe", async () => {
  const { host, reconnects } = setup({ bootIds: ["boot-a", "boot-a", "boot-b"] });
  const result = await host.reboot({ delay: 0, interval: 0.01 });
  assert.equal(result.status, "changed");
  assert.equal(reconnects.length, 2);
});

test("continues after transport is lost while the reboot request is scheduled", async () => {
  const error = Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
  const { host, execs, events } = setup({ rebootError: error, bootIds: ["boot-a", "boot-b"] });
  const result = await host.reboot({ delay: 0, interval: 0.01 });
  assert.equal(result.status, "changed");
  assert.deepEqual(execs.map(({ cmd }) => cmd), [["systemctl", "reboot"]]);
  assert.ok(events.indexOf("log:waiting for the system to reboot") < events.indexOf("reconnect"));
});

test("retries a transient reconnect outage until the new boot is reachable", async () => {
  const error = Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
  const { host, reconnects } = setup({ reconnectErrors: [error], bootIds: ["boot-a", "boot-b"] });
  const result = await host.reboot({ delay: 0, interval: 0.01 });
  assert.equal(result.status, "changed");
  assert.equal(reconnects.length, 2);
});

test("does not hide definitive reboot command failures", async () => {
  const error = new Error("sudo denied");
  const { host, reconnects } = setup({ rebootError: error });
  await assert.rejects(host.reboot({ delay: 0 }), error);
  assert.equal(reconnects.length, 0);
});

test("rejects invalid timing options before reading or rebooting", async () => {
  for (const options of [{ timeout: Infinity }, { interval: 0 }, { delay: -1 }]) {
    const { host, reads, execs } = setup();
    await assert.rejects(host.reboot(options), ConfigError);
    assert.deepEqual(reads, []);
    assert.deepEqual(execs, []);
  }
});

test("rejects an empty boot ID before scheduling reboot", async () => {
  const { host, execs } = setup({ bootIds: [""] });
  await assert.rejects(host.reboot({ delay: 0 }), /empty boot ID/);
  assert.deepEqual(execs, []);
});

test("fails when a boot ID read exhausts the shared deadline", async () => {
  const { host, execs } = setup({ bootReadDelay: 3 });
  await assert.rejects(host.reboot({ timeout: 1 }), HostTimeoutError);
  assert.deepEqual(execs, []);
});

test("plans reboot without issuing commands during dry run", async () => {
  const { host, reads, execs, reconnects } = setup({ dryRun: true });
  assert.equal((await host.reboot()).status, "planned");
  assert.deepEqual(reads, []);
  assert.deepEqual(execs, []);
  assert.deepEqual(reconnects, []);
});

test("dry run logs the required marker without entering live reboot waiting", async () => {
  const { host, events, logs } = setup({ dryRun: true, rebootRequired: true });
  assert.equal((await host.reboot({ ifRequired: true })).status, "planned");
  assert.deepEqual(logs, ["reboot required"]);
  assert.equal(events.some((event) => event.startsWith("log:waiting")), false);
  assert.equal(events.includes("exec"), false);
  assert.equal(events.includes("reconnect"), false);
});

test("skips reboot when the Debian reboot-required marker is absent", async () => {
  const { host, execs, logs } = setup();
  const result = await host.reboot({ ifRequired: true, delay: 0, interval: 0.01 });
  assert.equal(result.status, "unchanged");
  assert.deepEqual(execs, []);
  assert.deepEqual(logs, ["reboot not required"]);
});
