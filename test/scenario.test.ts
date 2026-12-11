import assert from "node:assert/strict";
import test from "node:test";
import { ConfigError, HostTimeoutError, PluginConflictError } from "../src/errors.ts";
import { plugin } from "../src/plugin.ts";
import { runScenario } from "../src/scenario.ts";
import { CLI_CONTEXT_SYMBOL } from "../src/types.ts";
import type { CliContext, HostConfig, Report } from "../src/types.ts";
import type { SshClient } from "../src/ssh/client.ts";

function mockClient(onClose: () => void = () => {}): SshClient {
  return {
    async exec() { return { code: 0, stdout: "", stderr: "", duration: 0 }; },
    async putFile() {},
    async close() { onClose(); },
  };
}

function host(name: string): HostConfig {
  return { host: name, user: "test", name };
}

function setCliContext(context: CliContext): () => void {
  (globalThis as Record<PropertyKey, unknown>)[CLI_CONTEXT_SYMBOL] = context;
  return () => { delete (globalThis as Record<PropertyKey, unknown>)[CLI_CONTEXT_SYMBOL]; };
}

test("runs hosts within concurrency limit and preserves input order", async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let active = 0;
  let maximum = 0;
  const report = await runScenario(async (h) => {
    active++;
    maximum = Math.max(maximum, active);
    if (active === 2) release?.();
    await gate;
    active--;
  }, {
    hosts: [host("first"), host("second"), host("third")],
    concurrency: 2,
  }, { connect: async () => mockClient() });

  assert.equal(maximum, 2);
  assert.ok(maximum <= 2);
  assert.deepEqual(report.hosts.map((item) => item.host), ["first", "second", "third"]);
});

test("failFast stops launching queued hosts after a failure", async () => {
  const started: string[] = [];
  const report = await runScenario(async (h) => {
    started.push(h.name);
    if (h.name === "first") throw new Error("failed");
  }, {
    hosts: [host("first"), host("second"), host("third")],
    concurrency: 1,
    failFast: true,
  }, { connect: async () => mockClient() });

  assert.deepEqual(started, ["first"]);
  assert.equal(report.hosts[0]?.status, "failed");
});
test("host timeout is reported as a failure and returns without waiting for fn", async () => {
  const report = await runScenario(async () => new Promise<void>(() => {}), {
    hosts: [host("slow")],
    timeout: 10,
  }, { connect: async () => mockClient() });

  assert.ok(report.hosts[0]?.error instanceof HostTimeoutError);
  assert.equal(report.hosts[0]?.status, "failed");
});

test("sequential scenarios push reports to CLI context and print each report", async () => {
  const reports: Report[] = [];
  const output: string[] = [];
  const restore = setCliContext({ hosts: [host("cli")], dryRun: true, lang: "en", reports, output: (text) => output.push(text) });
  try {
    const internal = { connect: async () => mockClient() };
    await runScenario(async () => {}, undefined, internal);
    await runScenario(async () => {}, undefined, internal);
  } finally {
    restore();
  }

  assert.equal(reports.length, 2);
  assert.equal(output.length, 4);
  for (const index of [0, 2]) {
    assert.equal(output[index], "[cli] Starting scenario");
    assert.match(output[index + 1]!, /Mizar report/);
  }
});

test("plugin conflicts reject the scenario", async () => {
  const collision = plugin(() => ({ read: async () => ({}) }));
  await assert.rejects(runScenario(async () => {}, {
    hosts: [host("conflict")],
    plugins: [collision],
  }, { connect: async () => mockClient() }), PluginConflictError);
});

test("empty hosts are rejected", async () => {
  await assert.rejects(runScenario(async () => {}, { hosts: [] }, { connect: async () => mockClient() }), ConfigError);
});

test("closes SSH client when host function throws", async () => {
  let closed = false;
  await runScenario(async () => { throw new Error("failed"); }, {
    hosts: [host("close")],
  }, { connect: async () => mockClient(() => { closed = true; }) });

  assert.equal(closed, true);
});

test("live progress emits step lines and log lines in order and redacts secrets", async () => {
  const lines: string[] = [];
  const report = await runScenario(
    async (_h, run) => {
      assert.deepEqual(run.args, ["--tag", "v1.2.3"]);
      await run.step("outer", async () => {
        run.log("token=my_secret_value");
        await run.step("inner", async () => ({ status: "changed" as const, message: "done" }));
      });
    },
    {
      hosts: [host("web1")],
      args: ["--tag", "v1.2.3"],
      secrets: { TOKEN: "my_secret_value" },
      lang: "en",
      progress: (line) => lines.push(line),
    },
    { connect: async () => {
      assert.deepEqual(lines, ["[web1] Starting scenario"]);
      return mockClient();
    } },
  );

  assert.equal(report.ok, true);
  assert.equal(lines.length, 4);
  assert.equal(lines[1], "[web1] token=***");
  assert.match(lines[2]!, /^\[web1\]   \[changed\] inner: done \(.+\)$/);
  assert.match(lines[3]!, /^\[web1\] \[changed\] outer \(.+\)$/);
});

test("CLI context overrides concurrency, failFast, timeout, and args", async () => {
  const reports: Report[] = [];
  const output: string[] = [];
  const started: string[] = [];
  let seenArgs: readonly string[] = [];
  const restore = setCliContext({
    hosts: [host("a"), host("b")],
    dryRun: false,
    lang: "en",
    reports,
    output: (text) => output.push(text),
    concurrency: 1,
    failFast: true,
    args: ["--release", "42"],
  });
  try {
    await runScenario(async (h, run) => {
      started.push(h.name);
      seenArgs = run.args;
      throw new Error("boom");
    }, undefined, { connect: async () => mockClient() });
  } finally {
    restore();
  }

  assert.deepEqual(started, ["a"]);
  assert.deepEqual(seenArgs, ["--release", "42"]);
});
