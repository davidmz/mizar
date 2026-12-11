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
  bootReadDelay?: number;
} = {}) {
  const reads: Array<{ cmd: Command; opts?: CommandOptions }> = [];
  const execs: Array<{ cmd: Command; opts?: CommandOptions }> = [];
  const reconnects: ReconnectOptions[] = [];
  const bootIds = [...(opts.bootIds ?? ["boot-a", "boot-b"])];
  const host: BaseHost = {
    name: "test",
    async read(cmd, readOpts): Promise<ReadResult> {
      reads.push({ cmd, opts: readOpts });
      if (cmd[0] === "test") return { code: 1, stdout: "", stderr: "", duration: 0 };
      if (opts.bootReadDelay) await pause(opts.bootReadDelay);
      return { code: 0, stdout: `${bootIds.shift() ?? "boot-b"}\n`, stderr: "", duration: 0 };
    },
    async exec(cmd, commandOpts) {
      execs.push({ cmd, opts: commandOpts });
      if (opts.rebootError) throw opts.rebootError;
      return { status: "changed", code: 0, stdout: "", stderr: "", duration: 0 };
    },
    async reconnect(reconnectOpts) {
      reconnects.push(reconnectOpts ?? {});
      if (opts.reconnectErrors?.length) throw opts.reconnectErrors.shift();
    },
    async upload() {},
  };
  const { run } = createRun({ dryRun: opts.dryRun ?? false });
  return { host: attachPlugins(host, run, [], [createSystemPlugin(opts.lang)]), reads, execs, reconnects };
}

test("confirms a reboot by observing a changed boot ID after an unchanged probe", async () => {
  const { host, reconnects } = setup({ bootIds: ["boot-a", "boot-a", "boot-b"] });
  const result = await host.reboot({ delay: 0, interval: 0.01 });
  assert.equal(result.status, "changed");
  assert.equal(reconnects.length, 2);
});

test("continues after transport is lost while the reboot request is scheduled", async () => {
  const error = Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
  const { host, execs } = setup({ rebootError: error, bootIds: ["boot-a", "boot-b"] });
  const result = await host.reboot({ delay: 0, interval: 0.01 });
  assert.equal(result.status, "changed");
  assert.deepEqual(execs.map(({ cmd }) => cmd), [["systemctl", "reboot"]]);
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

test("skips reboot when the Debian reboot-required marker is absent", async () => {
  const { host, execs } = setup();
  const result = await host.reboot({ ifRequired: true, delay: 0, interval: 0.01 });
  assert.equal(result.status, "unchanged");
  assert.deepEqual(execs, []);
});
