import assert from "node:assert/strict";
import test from "node:test";
import { ConfigError } from "../src/errors.ts";
import { attachPlugins } from "../src/plugin.ts";
import { createRun } from "../src/run.ts";
import { createHttpPlugin } from "../src/plugins/http.ts";
import type { BaseHost, Command, CommandOptions, Language, ReadResult } from "../src/types.ts";

function setup(opts: {
  dryRun?: boolean;
  responses?: Array<ReadResult | Error>;
  lang?: Language;
} = {}) {
  const reads: Array<{ cmd: Command; opts?: CommandOptions }> = [];
  const events: string[] = [];
  const responses = [...(opts.responses ?? [{ code: 0, stdout: "200", stderr: "", duration: 0 }])];
  const host: BaseHost = {
    name: "test",
    async read(cmd, readOpts) {
      reads.push({ cmd, opts: readOpts });
      const response = responses.shift() ?? opts.responses?.at(-1) ?? { code: 0, stdout: "200", stderr: "", duration: 0 };
      if (response instanceof Error) throw response;
      return response;
    },
    async exec() { return { status: "changed", code: 0, stdout: "", stderr: "", duration: 0 }; },
    async reconnect() {},
    async upload() {},
  };
  const { run } = createRun({ dryRun: opts.dryRun ?? false, onLog: (message) => events.push(message) });
  return { host: attachPlugins(host, run, [], [createHttpPlugin(opts.lang ?? "en")]), reads, events };
}

test("returns unchanged when the requested HTTP status is observed", async () => {
  const { host, reads } = setup();
  assert.equal((await host.waitForHttp({ url: "https://example.test/ready" })).status, "unchanged");
  const argv = reads[0]?.cmd as readonly string[];
  assert.equal(argv[0], "curl");
  assert.equal(argv[1], "--disable");
  assert.equal(argv[8], "--max-time");
  assert.ok(Number(argv[9]) <= 5);
  assert.deepEqual(argv.slice(10), ["--noproxy", "*", "--globoff", "--url", "https://example.test/ready"]);
  assert.equal(reads[0]?.opts?.check, false);
});

test("retries transient curl failures and mismatched statuses until ready", async () => {
  const { host, reads } = setup({ responses: [
    { code: 7, stdout: "", stderr: "connection refused", duration: 0 },
    { code: 0, stdout: "503", stderr: "", duration: 0 },
    { code: 0, stdout: "204", stderr: "", duration: 0 },
  ] });
  assert.equal((await host.waitForHttp({ url: "http://example.test", status: 204 })).status, "unchanged");
  assert.equal(reads.length, 3);
});

test("timeout reports the last HTTP status without exposing URL secrets", async () => {
  const { host } = setup({ responses: [{ code: 0, stdout: "503", stderr: "", duration: 0 }] });
  await assert.rejects(
    host.waitForHttp({ url: "https://user:secret@example.test/p?token=secret", timeout: 30 }),
    (error: Error) => {
      assert.match(error.message, /HTTP 503/);
      assert.doesNotMatch(error.message, /secret|example\.test/);
      return true;
    },
  );
});

test("reports a missing curl executable explicitly", async () => {
  const { host } = setup({ responses: [{ code: 127, stdout: "", stderr: "curl: not found", duration: 0 }] });
  await assert.rejects(host.waitForHttp({ url: "http://example.test" }), /curl is not installed.*127/);
});

test("rejects invalid URLs, statuses, and timeouts before SSH", async () => {
  const { host, reads } = setup();
  for (const options of [
    { url: "file:///etc/passwd" },
    { url: "not a URL" },
    { url: "http://example.test", status: 99 },
    { url: "http://example.test", timeout: Infinity },
  ]) {
    await assert.rejects(host.waitForHttp(options), ConfigError);
  }
  assert.deepEqual(reads, []);
});

test("dry run plans without making an SSH request", async () => {
  const { host, reads } = setup({ dryRun: true });
  assert.equal((await host.waitForHttp({ url: "http://example.test" })).status, "planned");
  assert.deepEqual(reads, []);
});
