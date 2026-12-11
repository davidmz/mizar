import assert from "node:assert/strict";
import test from "node:test";
import { PluginConflictError } from "../src/errors.ts";
import { attachPlugins, plugin } from "../src/plugin.ts";
import type { BaseHost, Host, Plugin, Run } from "../src/types.ts";

function baseHost(): BaseHost {
  return {
    name: "test",
    async read() { return { code: 0, stdout: "", stderr: "", duration: 0 }; },
    async exec() { return { status: "planned" }; },
    async reconnect() { throw new Error("Unexpected reconnect"); },
    async upload() {},
  };
}

test("attaches builtins and user plugins in order with per-host closure state", () => {
  const builtin = plugin(() => ({ builtin: () => "builtin" }));
  const user = plugin((_host, run) => {
    let count = 0;
    return { next: () => `${run.dryRun}:${++count}` };
  });
  const run = { dryRun: true } as Run;
  const host = attachPlugins(baseHost(), run, [builtin], [user]);
  // Builtin plugin methods are added dynamically in tests; narrow before calling.
  const builtinFn = "builtin" in host && typeof host.builtin === "function" ? host.builtin : undefined;
  assert.equal(builtinFn?.(), "builtin");
  assert.equal(host.next(), "true:1");
  assert.equal(host.next(), "true:2");
  const another = attachPlugins(baseHost(), run, [], [user]);
  assert.equal(another.next(), "true:1");
});

test("rejects plugin methods that conflict with BaseHost methods", () => {
  const collision = plugin(() => ({ read: () => "replacement" }));
  assert.throws(() => attachPlugins(baseHost(), {} as Run, [], [collision]), PluginConflictError);
});

test("rejects conflicts between user plugins", () => {
  const first = plugin(() => ({ duplicate: () => "first" }));
  const second = plugin(() => ({ duplicate: () => "second" }));
  assert.throws(() => attachPlugins(baseHost(), {} as Run, [], [first, second]), PluginConflictError);
});

test("rejects conflicts between builtins and user plugins", () => {
  const builtin: Plugin = plugin(() => ({ shared: () => "builtin" }));
  const user = plugin(() => ({ shared: () => "user" }));
  assert.throws(() => attachPlugins(baseHost(), {} as Run, [builtin], [user]), PluginConflictError);
});
