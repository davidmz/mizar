import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { ConfigError } from "../src/errors.ts";
import { formatHostLabel, parseHostSpec, resolveAuthOptions } from "../src/ssh/auth.ts";

test("parses host specifications", () => {
  assert.deepEqual(parseHostSpec("alice@example.com"), { user: "alice", host: "example.com" });
  assert.deepEqual(parseHostSpec("alice@example.com:2222"), { user: "alice", host: "example.com", port: 2222 });
  assert.deepEqual(parseHostSpec("alice@[::1]:2222"), { user: "alice", host: "::1", port: 2222 });
  assert.throws(() => parseHostSpec("example.com"), ConfigError);
  assert.throws(() => parseHostSpec("alice@example.com:0"), ConfigError);
  assert.deepEqual(parseHostSpec("alice@[::1]"), { user: "alice", host: "::1" });
});

test("formats host labels", () => {
  assert.equal(formatHostLabel({ user: "alice", host: "example.com" }), "alice@example.com");
  assert.equal(formatHostLabel({ user: "alice", host: "example.com", port: 2222 }), "alice@example.com:2222");
  assert.equal(formatHostLabel({ user: "alice", host: "example.com", name: "prod" }), "prod");
});

test("resolves private key, password, agent, and default key priority", () => {
  const readFileSync = (path: string) => Buffer.from(path);
  assert.deepEqual(resolveAuthOptions({ host: "h", user: "u", privateKey: Buffer.from("key"), passphrase: "p", password: "pw" }), {
    privateKey: Buffer.from("key"), passphrase: "p",
  });
  assert.deepEqual(resolveAuthOptions({ host: "h", user: "u", privateKey: "PRIVATE KEY" }), { privateKey: "PRIVATE KEY" });
  assert.deepEqual(resolveAuthOptions({ host: "h", user: "u", privateKey: "/key" }, { readFileSync }), { privateKey: Buffer.from("/key") });
  assert.deepEqual(resolveAuthOptions({ host: "h", user: "u", password: "pw" }, { env: { SSH_AUTH_SOCK: "/agent" } }), { password: "pw" });
  assert.deepEqual(resolveAuthOptions({ host: "h", user: "u" }, { env: { SSH_AUTH_SOCK: "/agent" } }), { agent: "/agent" });
  assert.deepEqual(resolveAuthOptions({ host: "h", user: "u" }, { platform: "win32" }), { agent: "\\\\.\\pipe\\openssh-ssh-agent" });
  assert.deepEqual(resolveAuthOptions({ host: "h", user: "u" }, { homeDir: "/home/u", readFileSync }), {
    privateKey: Buffer.from(join("/home/u", ".ssh", "id_ed25519")),
  });
});

test("tries RSA when the Ed25519 key cannot be read", () => {
  const options = resolveAuthOptions({ host: "h", user: "u" }, {
    homeDir: "/home/u",
    readFileSync(path) {
      if (path.endsWith("id_ed25519")) throw new Error("missing");
      return Buffer.from(path);
    },
  });
  assert.deepEqual(options, { privateKey: Buffer.from(join("/home/u", ".ssh", "id_rsa")) });
});
