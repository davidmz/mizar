import assert from "node:assert/strict";
import test from "node:test";
import { createRun } from "../src/run.ts";
import { attachPlugins } from "../src/plugin.ts";
import { factsPlugin, parseOsRelease } from "../src/plugins/facts.ts";
import type { BaseHost, Command, ReadResult } from "../src/types.ts";

const debian = `# Debian GNU/Linux 12 (bookworm)\nNAME="Debian GNU/Linux"\nID=debian\nVERSION_ID="12"\nVERSION_CODENAME=bookworm\n`;
const ubuntu = `# Ubuntu 24.04 LTS\nNAME="Ubuntu"\nID=ubuntu\nVERSION_ID="24.04"\nUBUNTU_CODENAME=noble\n`;

function setup(read: (cmd: Command) => Promise<ReadResult>) {
  const host: BaseHost = {
    name: "mock",
    read: (cmd) => read(cmd),
    async exec() {
      return { status: "changed", code: 0, stdout: "", stderr: "", duration: 0 };
    },
    async reconnect() { throw new Error("Unexpected reconnect"); },
    async upload() {},
  };
  return attachPlugins(host, createRun({ dryRun: false }).run, [factsPlugin], []);
}

test("parses Debian 12 os-release values", () => {
  assert.deepEqual(parseOsRelease(debian), { id: "debian", codename: "bookworm", version: "12" });
});

test("parses Ubuntu 24.04 with UBUNTU_CODENAME fallback", () => {
  assert.deepEqual(parseOsRelease(ubuntu), { id: "ubuntu", codename: "noble", version: "24.04" });
});

test("requires an OS ID", () => {
  assert.throws(() => parseOsRelease("VERSION_ID=1\n"), {
    message: "Could not determine OS ID from /etc/os-release",
  });
});

test("caches OS facts for concurrent and later calls", async () => {
  let calls = 0;
  const host = setup(async () => {
    calls++;
    return { code: 0, stdout: debian, stderr: "", duration: 0 };
  });

  const [first, second] = await Promise.all([host.os(), host.os()]);
  assert.deepEqual(first, { id: "debian", codename: "bookworm", version: "12" });
  assert.equal(second, first);
  assert.equal(await host.os(), first);
  assert.equal(calls, 1);
});

test("clears the OS facts cache after a read failure", async () => {
  let calls = 0;
  const host = setup(async () => {
    calls++;
    if (calls === 1) throw new Error("read failed");
    return { code: 0, stdout: ubuntu, stderr: "", duration: 0 };
  });

  await assert.rejects(host.os(), { message: "read failed" });
  assert.deepEqual(await host.os(), { id: "ubuntu", codename: "noble", version: "24.04" });
  assert.equal(calls, 2);
});
