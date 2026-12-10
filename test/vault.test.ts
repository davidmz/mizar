import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ConfigError, VaultError } from "../src/errors.ts";
import { formatReport } from "../src/report.ts";
import { createRun } from "../src/run.ts";
import {
  clearVaultState,
  decryptVault,
  encryptVault,
  isVaultContent,
  parseEnv,
  parseSecretsContent,
  redactSecrets,
  registerSecretValue,
  resolveVaultPassword,
  VAULT_HEADER,
  vault,
} from "../src/vault.ts";

test("encryptVault and decryptVault round-trip text and binary data", () => {
  const encrypted = encryptVault("DB_PASS=supersecret\n", "master-pass");
  assert.ok(encrypted.startsWith(`${VAULT_HEADER}\n`));
  assert.equal(isVaultContent(encrypted), true);
  assert.equal(isVaultContent("DB_PASS=plain\n"), false);

  const decrypted = decryptVault(encrypted, "master-pass");
  assert.equal(Buffer.from(decrypted).toString("utf8"), "DB_PASS=supersecret\n");

  const binary = new Uint8Array([0, 1, 2, 254, 255]);
  const encBin = encryptVault(binary, "bin-pass");
  assert.deepEqual(new Uint8Array(decryptVault(encBin, "bin-pass")), binary);
});

test("decryptVault rejects wrong password, tampered data, and non-vault input", () => {
  const encrypted = encryptVault("secret", "right-pass");
  assert.throws(() => decryptVault(encrypted, "wrong-pass"), VaultError);
  assert.throws(() => decryptVault("not a vault file", "right-pass"), VaultError);
  assert.throws(() => encryptVault("secret", ""), VaultError);

  const lines = encrypted.trim().split("\n");
  const last = lines[lines.length - 1]!;
  lines[lines.length - 1] = (last[0] === "A" ? "B" : "A") + last.slice(1);
  assert.throws(() => decryptVault(lines.join("\n"), "right-pass"), VaultError);
});

test("parseEnv and parseSecretsContent parse .env and .json formats", () => {
  const envText = [
    "\uFEFF# Database config",
    "",
    "DB_HOST=localhost # inline comment",
    "export DB_USER=app",
    'DB_PASS="line1\\nline2\\t\\"quoted\\""',
    "SINGLE='literal # not comment'",
  ].join("\r\n");
  assert.deepEqual(parseEnv(envText), {
    DB_HOST: "localhost",
    DB_USER: "app",
    DB_PASS: "line1\nline2\t\"quoted\"",
    SINGLE: "literal # not comment",
  });

  assert.deepEqual(
    parseSecretsContent('{"API_KEY":"abc123","PORT":8080,"DEBUG":false}', "prod.json"),
    { API_KEY: "abc123", PORT: "8080", DEBUG: "false" },
  );
  assert.throws(() => parseEnv("BAD LINE WITHOUT EQUALS"), VaultError);
  assert.throws(() => parseSecretsContent('["not","an","object"]', "bad.json"), VaultError);
});

test("vault.read, vault.env, and vault.json decrypt files using keyFile or password", async () => {
  clearVaultState();
  const dir = await mkdtemp(join(tmpdir(), "mizar-vault-"));
  try {
    const keyFile = join(dir, "vault.key");
    const envFile = join(dir, "prod.env.vault");
    const jsonFile = join(dir, "prod.json.vault");
    await writeFile(keyFile, "my-keyfile-pass\n", "utf8");
    await writeFile(envFile, encryptVault("TOKEN=tok_secret_9876\n", "my-keyfile-pass"), "utf8");
    await writeFile(jsonFile, encryptVault('{"apiKey":"key_secret_1234"}', "my-keyfile-pass"), "utf8");

    assert.equal(await vault.read(envFile, { keyFile }), "TOKEN=tok_secret_9876\n");
    assert.deepEqual(await vault.env(envFile, { keyFile }), { TOKEN: "tok_secret_9876" });
    assert.deepEqual(await vault.json<{ apiKey: string }>(jsonFile, { password: "my-keyfile-pass" }), {
      apiKey: "key_secret_1234",
    });

    // Registered secrets are automatically redacted.
    assert.equal(redactSecrets("failed with tok_secret_9876 and key_secret_1234"), "failed with *** and ***");
  } finally {
    clearVaultState();
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveVaultPassword follows priority and caches prompted password", async () => {
  clearVaultState();
  try {
    assert.equal(await resolveVaultPassword({ password: "direct", env: { MIZAR_VAULT_PASSWORD: "env" } }), "direct");
    assert.equal(await resolveVaultPassword({ env: { MIZAR_VAULT_PASSWORD: "from-env" } }), "from-env");

    let promptCount = 0;
    const promptPassword = async () => {
      promptCount++;
      return "prompted-pass";
    };
    assert.equal(await resolveVaultPassword({ env: {}, promptPassword }), "prompted-pass");
    assert.equal(await resolveVaultPassword({ env: {}, promptPassword }), "prompted-pass");
    assert.equal(promptCount, 1);

    await assert.rejects(
      resolveVaultPassword({
        confirm: true,
        env: {},
        promptPassword: async (p) => (p.toLowerCase().includes("confirm") ? "other" : "first"),
      }),
      VaultError,
    );
  } finally {
    clearVaultState();
  }
});

test("run.secret, run.secrets, log redaction, and report redaction mask secret values", () => {
  clearVaultState();
  try {
    registerSecretValue("super_secret_token");
    const { run, getReport } = createRun({
      dryRun: false,
      secrets: { DB_PASS: "super_secret_token" },
    });
    assert.equal(run.secret("DB_PASS"), "super_secret_token");
    assert.equal(run.secrets.DB_PASS, "super_secret_token");
    assert.throws(() => run.secret("MISSING"), ConfigError);

    run.log("connecting with super_secret_token");
    assert.deepEqual(getReport().logs, ["connecting with ***"]);

    const formatted = formatReport({
      dryRun: false,
      ok: false,
      duration: 12,
      hosts: [{
        host: "deploy@web1",
        status: "failed",
        duration: 12,
        steps: [],
        rollbacks: [],
        warnings: [],
        error: new Error("auth failed for super_secret_token"),
      }],
    }, "en");
    assert.ok(!formatted.includes("super_secret_token"));
    assert.ok(formatted.includes("***"));
  } finally {
    clearVaultState();
  }
});
