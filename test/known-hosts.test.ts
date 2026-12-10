import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { computeFingerprint, matchesHostPattern, parseKnownHosts, verifyHostKey } from "../src/ssh/known-hosts.ts";

const key = Buffer.from("ssh test key");
const fingerprint = `SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;

test("computes the OpenSSH SHA256 fingerprint", () => {
  assert.equal(computeFingerprint(key), fingerprint);
});

test("matches plain, bracketed, and comma-separated host patterns", () => {
  assert.equal(matchesHostPattern("example.com", "example.com", 22), true);
  assert.equal(matchesHostPattern("example.com", "example.com", 2222), false);
  assert.equal(matchesHostPattern("[example.com]:2222", "example.com", 2222), true);
  assert.equal(matchesHostPattern("one,two", "two", 22), true);
});

test("matches OpenSSH hashed host patterns", () => {
  const salt = Buffer.from("secret salt");
  const hashed = createHmac("sha1", salt).update("[example.com]:2222").digest("base64");
  assert.equal(matchesHostPattern(`|1|${salt.toString("base64")}|${hashed}`, "example.com", 2222), true);
  assert.equal(matchesHostPattern(`|1|${salt.toString("base64")}|${hashed}`, "example.com", 22), false);
});

test("parses entries and verifies unknown, mismatch, and matching keys", () => {
  const directory = mkdtempSync(join(tmpdir(), "mizar-known-hosts-"));
  const path = join(directory, "known_hosts");
  try {
    writeFileSync(path, `example.com ssh-ed25519 ${key.toString("base64")}\n`);
    assert.deepEqual(parseKnownHosts("# comment\n@revoked invalid key type\n"), [{ hosts: ["invalid"], keyType: "key", key: "type", marker: "@revoked" }]);
    const success = verifyHostKey({ host: "example.com", port: 22, key, knownHostsPath: path });
    assert.deepEqual(success, { ok: true, fingerprint });
    const mismatch = verifyHostKey({ host: "example.com", port: 22, key: Buffer.from("other"), knownHostsPath: path });
    assert.equal(mismatch.ok, false);
    if (!mismatch.ok) assert.equal(mismatch.error.reason, "mismatch");
    const unknown = verifyHostKey({ host: "other.example", port: 22, key, knownHostsPath: path });
    assert.equal(unknown.ok, false);
    if (!unknown.ok) assert.equal(unknown.error.reason, "unknown");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("explicit host key takes priority over known hosts", () => {
  const success = verifyHostKey({ host: "unknown", port: 22, key, expectedHostKey: `${fingerprint}=`, knownHostsPath: "/missing" });
  assert.deepEqual(success, { ok: true, fingerprint });
  const mismatch = verifyHostKey({ host: "unknown", port: 22, key, expectedHostKey: "SHA256:wrong", knownHostsPath: "/missing" });
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.equal(mismatch.error.reason, "mismatch");
});
