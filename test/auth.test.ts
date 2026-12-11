import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import ssh2 from "ssh2";
import { ConfigError } from "../src/errors.ts";
import {
  createPassphraseResolver,
  formatHostLabel,
  isEncryptedPrivateKey,
  parseHostSpec,
  resolveAuthOptions,
  WINDOWS_SSH_AGENT_PIPE,
} from "../src/ssh/auth.ts";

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
  assert.deepEqual(resolveAuthOptions({ host: "h", user: "u", privateKey: "/key" }, { readFileSync, platform: "linux" }), {
    privateKey: Buffer.from("/key"), keyPath: "/key",
  });
  assert.deepEqual(resolveAuthOptions({ host: "h", user: "u", password: "pw" }, { env: { SSH_AUTH_SOCK: "/agent" }, platform: "linux" }), { password: "pw" });
  assert.deepEqual(resolveAuthOptions({ host: "h", user: "u" }, { env: { SSH_AUTH_SOCK: "/agent" }, platform: "linux" }), { agent: "/agent" });
  assert.deepEqual(resolveAuthOptions({ host: "h", user: "u" }, { platform: "win32" }), { agent: WINDOWS_SSH_AGENT_PIPE });
  assert.deepEqual(resolveAuthOptions({ host: "h", user: "u" }, { platform: "win32", winAgentAvailable: true }), { agent: WINDOWS_SSH_AGENT_PIPE });
  assert.deepEqual(resolveAuthOptions({ host: "h", user: "u" }, { platform: "win32", winAgentAvailable: false, homeDir: "/home/u", readFileSync }), {
    privateKey: Buffer.from(join("/home/u", ".ssh", "id_ed25519")), keyPath: join("/home/u", ".ssh", "id_ed25519"),
  });
  assert.deepEqual(resolveAuthOptions({ host: "h", user: "u" }, { homeDir: "/home/u", readFileSync, platform: "linux" }), {
    privateKey: Buffer.from(join("/home/u", ".ssh", "id_ed25519")), keyPath: join("/home/u", ".ssh", "id_ed25519"),
  });
});

test("tries RSA when the Ed25519 key cannot be read", () => {
  const options = resolveAuthOptions({ host: "h", user: "u" }, {
    homeDir: "/home/u",
    platform: "linux",
    readFileSync(path) {
      if (path.endsWith("id_ed25519")) throw new Error("missing");
      return Buffer.from(path);
    },
  });
  assert.deepEqual(options, { privateKey: Buffer.from(join("/home/u", ".ssh", "id_rsa")), keyPath: join("/home/u", ".ssh", "id_rsa") });
});

test("detects encrypted SSH private keys", () => {
  const encrypted = ssh2.utils.generateKeyPairSync("ed25519", { passphrase: "secret", cipher: "aes256-ctr", rounds: 16 }).private;
  const unencrypted = ssh2.utils.generateKeyPairSync("ed25519").private;
  assert.equal(isEncryptedPrivateKey(encrypted), true);
  assert.equal(isEncryptedPrivateKey(unencrypted), false);
});

test("prompts once for concurrent requests for the same encrypted key", async () => {
  const key = ssh2.utils.generateKeyPairSync("ed25519", { passphrase: "secret", cipher: "aes256-ctr", rounds: 16 }).private;
  let promptCount = 0;
  const resolvePassphrase = createPassphraseResolver({
    lang: "en",
    async promptPassword() {
      promptCount++;
      return "secret";
    },
  });

  assert.deepEqual(await Promise.all([
    resolvePassphrase({ key, host: "alice@one.example" }),
    resolvePassphrase({ key, host: "alice@two.example" }),
  ]), ["secret", "secret"]);
  assert.equal(promptCount, 1);
});

test("serializes prompts for different encrypted keys and labels each prompt", async () => {
  const keyWithPath = ssh2.utils.generateKeyPairSync("ed25519", { passphrase: "first", cipher: "aes256-ctr", rounds: 16 }).private;
  const inlineKey = ssh2.utils.generateKeyPairSync("ed25519", { passphrase: "second", cipher: "aes256-ctr", rounds: 16 }).private;
  const prompts: string[] = [];
  let activePrompts = 0;
  let maxActivePrompts = 0;
  const firstPromptStarted = Promise.withResolvers<void>();
  const releaseFirstPrompt = Promise.withResolvers<void>();
  const resolvePassphrase = createPassphraseResolver({
    lang: "en",
    async promptPassword(prompt) {
      prompts.push(prompt);
      activePrompts++;
      maxActivePrompts = Math.max(maxActivePrompts, activePrompts);
      if (prompts.length === 1) {
        firstPromptStarted.resolve();
        await releaseFirstPrompt.promise;
      }
      activePrompts--;
      return prompt.includes("/keys/first") ? "first" : "second";
    },
  });
  const requests = [
    resolvePassphrase({ key: keyWithPath, keyPath: "/keys/first", host: "alice@one.example" }),
    resolvePassphrase({ key: inlineKey, host: "alice@two.example" }),
  ];

  await firstPromptStarted.promise;
  assert.equal(prompts.length, 1);
  assert.equal(activePrompts, 1);
  releaseFirstPrompt.resolve();
  assert.deepEqual(await Promise.all(requests), ["first", "second"]);
  assert.equal(maxActivePrompts, 1);
  assert.deepEqual(prompts, [
    'Passphrase for SSH key "/keys/first": ',
    'Passphrase for SSH key "alice@two.example": ',
  ]);
});

test("does not cache an invalid passphrase", async () => {
  const key = ssh2.utils.generateKeyPairSync("ed25519", { passphrase: "secret", cipher: "aes256-ctr", rounds: 16 }).private;
  let promptCount = 0;
  const resolvePassphrase = createPassphraseResolver({
    lang: "en",
    async promptPassword() {
      promptCount++;
      return "invalid";
    },
  });

  assert.equal(await resolvePassphrase({ key, host: "alice@example.com" }), "invalid");
  assert.equal(await resolvePassphrase({ key, host: "alice@example.com" }), "invalid");
  assert.equal(promptCount, 2);
});

