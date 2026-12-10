import assert from "node:assert/strict";
import test from "node:test";
import { ConfigError } from "../src/errors.ts";
import { buildRemoteCommand, describeCommand, formatCommand, shellEscape } from "../src/shell.ts";

 test("shellEscape leaves safe arguments bare", () => {
  assert.equal(shellEscape(""), "''");
  assert.equal(shellEscape("AZaz09_@%+=:,./-"), "AZaz09_@%+=:,./-");
});

test("shellEscape quotes shell-sensitive arguments", () => {
  assert.equal(shellEscape("two words"), "'two words'");
  assert.equal(shellEscape("it's fine"), "'it'\\''s fine'");
  assert.equal(shellEscape('"quoted"'), "'\"quoted\"'");
  assert.equal(shellEscape("$HOME"), "'$HOME'");
  assert.equal(shellEscape("`id`"), "'`id`'");
  assert.equal(shellEscape("line1\nline2"), "'line1\nline2'");
  assert.equal(shellEscape("one;two"), "'one;two'");
});

test("formatCommand preserves shell strings and quotes argv", () => {
  assert.equal(formatCommand("echo $HOME"), "echo $HOME");
  assert.equal(formatCommand(["echo", "two words"]), "echo 'two words'");
  assert.equal(describeCommand(["echo", "two words"]), "echo 'two words'");
});

test("buildRemoteCommand formats unwrapped strings and argv", () => {
  assert.equal(buildRemoteCommand("echo $HOME"), "echo $HOME");
  assert.equal(buildRemoteCommand(["printf", "%s", "two words"]), "printf %s 'two words'");
});

test("buildRemoteCommand applies cwd before the command", () => {
  assert.equal(buildRemoteCommand("pwd", { cwd: "/remote dir" }), "cd '/remote dir' && sh -c pwd");
  assert.equal(buildRemoteCommand(["pwd"], { cwd: "/remote dir" }), "cd '/remote dir' && pwd");
});

test("buildRemoteCommand applies env to a string shell", () => {
  assert.equal(
    buildRemoteCommand("echo $FOO | cat", { env: { FOO: "bar baz" } }),
    "env 'FOO=bar baz' sh -c 'echo $FOO | cat'",
  );
});

test("buildRemoteCommand runs sudo commands non-interactively", () => {
  assert.equal(buildRemoteCommand(["id", "-u"], { sudo: true }), "sudo -n -- id -u");
  assert.equal(buildRemoteCommand("id -u", { sudo: true }), "sudo -n -- sh -c 'id -u'");
});

test("buildRemoteCommand applies cwd and env inside sudo", () => {
  assert.equal(
    buildRemoteCommand("echo $FOO | cat", {
      cwd: "/root only",
      env: { FOO: "bar" },
      sudo: true,
    }),
    `sudo -n -- sh -c ${shellEscape("cd '/root only' && env FOO=bar sh -c 'echo $FOO | cat'")}`,
  );
});

test("buildRemoteCommand rejects invalid environment names", () => {
  assert.throws(
    () => buildRemoteCommand(["true"], { env: { "BAD-NAME": "value" } }),
    ConfigError,
  );
});
