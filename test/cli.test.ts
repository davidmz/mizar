import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { ConfigError, VaultError } from "../src/errors.ts";
import { parseCliArgs, parseHostsFile, runCli, runTypesCommand, runVaultCommand } from "../src/cli.ts";
import { clearVaultState, encryptVault, isVaultContent } from "../src/vault.ts";

test("parseCliArgs handles help and types command", () => {
  assert.deepEqual(parseCliArgs(["--help"], {}), { kind: "help", lang: "en" });
  assert.deepEqual(parseCliArgs(["types"], {}), { kind: "types", dir: process.cwd(), lang: "en" });
  assert.deepEqual(parseCliArgs(["types", "./project"], {}), {
    kind: "types",
    dir: join(process.cwd(), "project"),
    lang: "en",
  });
});

test("parseCliArgs parses hosts and run options", () => {
  assert.deepEqual(parseCliArgs([
    "deploy.ts",
    "alice@web",
    "bob@db:2222",
    "-i", "./id_ed25519",
    "--host-key", "web=SHA256:webkey",
    "--host-key", "db:2222=SHA256:dbkey",
    "--dry",
    "--ask-pass",
    "--lang", "ru",
  ], {}), {
    kind: "run",
    script: "deploy.ts",
    hosts: [
      { user: "alice", host: "web", privateKey: "./id_ed25519", hostKey: "SHA256:webkey" },
      { user: "bob", host: "db", port: 2222, privateKey: "./id_ed25519", hostKey: "SHA256:dbkey" },
    ],
    dryRun: true,
    askPass: true,
    secretFiles: [],
    args: [],
    failFast: false,
    lang: "ru",
  });
  assert.equal(parseCliArgs(["script.ts", "user@host"], { LANG: "ru_RU.UTF-8" }).kind, "run");
});

test("parseCliArgs rejects missing values and malformed options", () => {
  assert.throws(() => parseCliArgs([], {}), ConfigError);
  assert.throws(() => parseCliArgs(["script.ts"], {}), ConfigError);
  assert.throws(() => parseCliArgs(["script.ts", "user@host", "--host-key", "host=MD5:abc"], {}), ConfigError);
  assert.throws(() => parseCliArgs(["script.ts", "user@host", "--lang", "fr"], {}), ConfigError);
});

test("runTypesCommand copies the declaration bundle", async () => {
  const root = await mkdtemp(join(tmpdir(), "mizar-types-"));
  try {
    const bundle = join(root, "bundle.d.ts");
    const target = join(root, "nested", "types");
    await writeFile(bundle, "export type Example = string;\n");
    const stdout: string[] = [];
    assert.equal(await runTypesCommand(target, {
      bundledDtsPath: bundle,
      stdout: (text) => stdout.push(text),
      stderr: (text) => assert.fail(text),
    }), 0);
    assert.equal(await readFile(join(target, "mizar.d.ts"), "utf8"), "export type Example = string;\n");
    assert.deepEqual(stdout, [`Wrote ${join(target, "mizar.d.ts")}`]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runTypesCommand skips local packages with localized warnings", async () => {
  const root = await mkdtemp(join(tmpdir(), "mizar-types-skip-"));
  try {
    const target = join(root, "work", "project");
    const packagePath = join(root, "node_modules", "@davidmz", "mizar");
    await mkdir(target, { recursive: true });
    await mkdir(packagePath, { recursive: true });
    for (const [lang, expected] of [
      ["en", "Local node_modules/@davidmz/mizar found"],
      ["ru", "Найден локальный node_modules/@davidmz/mizar"],
    ] as const) {
      const stderr: string[] = [];
      assert.equal(await runTypesCommand(target, {
        lang,
        bundledDtsPath: join(root, "missing.d.ts"),
        stdout: (text) => assert.fail(text),
        stderr: (text) => stderr.push(text),
      }), 0);
      assert.match(stderr[0] ?? "", new RegExp(expected));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runCli resolves the package import from an external TypeScript script", async () => {
  const root = await mkdtemp(join(tmpdir(), "mizar-cli-"));
  try {
    const entry = join(root, "entry.mjs");
    const script = join(root, "scenario.ts");
    await writeFile(entry, "export const unchanged = (value) => value;\n");
    await writeFile(script, [
      'import { unchanged } from "@davidmz/mizar";',
      'if (unchanged("ok") !== "ok") throw new Error("package import failed");',
    ].join("\n"));
    const errors: string[] = [];
    assert.equal(await runCli([script, "alice@host"], {
      entryUrl: pathToFileURL(entry).href,
      stdout: () => undefined,
      stderr: (text) => errors.push(text),
    }), 0);
    assert.deepEqual(errors, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runCli prompts for password when --ask-pass is passed", async () => {
  const root = await mkdtemp(join(tmpdir(), "mizar-cli-pass-"));
  try {
    const script = join(root, "check-pass.ts");
    await writeFile(script, [
      'const ctx = (globalThis as Record<PropertyKey, unknown>)[Symbol.for("mizar.cli")] as { hosts: Array<{ password?: string }> };',
      'if (ctx.hosts[0]?.password !== "s3cr3t") throw new Error("missing password");',
      "",
    ].join("\n"));
    let seenPrompt = "";
    const code = await runCli([script, "root@example.com", "--ask-pass", "--lang", "ru"], {
      entryUrl: pathToFileURL(join(process.cwd(), "src", "index.ts")).href,
      promptPassword: async (prompt) => {
        seenPrompt = prompt;
        return "s3cr3t";
      },
      stderr: () => {},
    });
    assert.equal(code, 0);
    assert.equal(seenPrompt, "Пароль SSH: ");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("parseHostsFile ignores blank lines, comments, BOM, and trims whitespace", () => {
  const content = "\uFEFF  # production servers\r\n\r\n  deploy@web1  \n# staging\ndeploy@web2:2222 # canary\n   \n";
  assert.deepEqual(parseHostsFile(content), [
    { spec: "deploy@web1", line: 3 },
    { spec: "deploy@web2:2222", line: 5 },
  ]);
});

test("parseCliArgs loads hosts from -H/--hosts and @file and combines with positional hosts", async () => {
  const root = await mkdtemp(join(tmpdir(), "mizar-hosts-"));
  try {
    const fileA = join(root, "a.hosts");
    const fileB = join(root, "b.hosts");
    await writeFile(fileA, "# group A\nalice@web1\nalice@web2:2222 # custom port\n");
    await writeFile(fileB, "\n  bob@db1  \n");
    const parsed = parseCliArgs([
      "deploy.ts",
      "-H", fileA,
      `@${fileB}`,
      "carol@extra",
      "-i", "./id_ed25519",
      "--host-key", "web2:2222=SHA256:web2key",
    ], {});
    assert.deepEqual(parsed, {
      kind: "run",
      script: "deploy.ts",
      hosts: [
        { user: "alice", host: "web1", privateKey: "./id_ed25519" },
        { user: "alice", host: "web2", port: 2222, privateKey: "./id_ed25519", hostKey: "SHA256:web2key" },
        { user: "bob", host: "db1", privateKey: "./id_ed25519" },
        { user: "carol", host: "extra", privateKey: "./id_ed25519" },
      ],
      dryRun: false,
      askPass: false,
      secretFiles: [],
      args: [],
      failFast: false,
      lang: "en",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("parseCliArgs rejects missing, empty, or malformed hosts files", async () => {
  const root = await mkdtemp(join(tmpdir(), "mizar-hosts-err-"));
  try {
    const missing = join(root, "missing.hosts");
    const emptyFile = join(root, "empty.hosts");
    const badFile = join(root, "bad.hosts");
    await writeFile(emptyFile, "# only comments\n\n");
    await writeFile(badFile, "deploy@ok\nnot-a-host\n");

    assert.throws(() => parseCliArgs(["deploy.ts", "-H", missing], {}), ConfigError);
    assert.throws(() => parseCliArgs(["deploy.ts", `@${missing}`], {}), ConfigError);
    assert.throws(() => parseCliArgs(["deploy.ts", "@"], {}), ConfigError);
    assert.throws(() => parseCliArgs(["deploy.ts", "-H", emptyFile], {}), ConfigError);
    assert.throws(
      () => parseCliArgs(["deploy.ts", `@${badFile}`], {}),
      (err) => err instanceof ConfigError && err.message.includes("line 2"),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("parseCliArgs parses vault subcommands and --secrets / --vault-key flags", () => {
  assert.deepEqual(parseCliArgs(["vault", "encrypt", "prod.env", "-o", "prod.env.vault", "--vault-key", "k.txt"], {}), {
    kind: "vault",
    action: "encrypt",
    file: "prod.env",
    output: "prod.env.vault",
    vaultKeyFile: "k.txt",
    lang: "en",
  });
  assert.deepEqual(parseCliArgs(["vault", "encrypt", "prod.env", "prod.env.vault"], {}), {
    kind: "vault",
    action: "encrypt",
    file: "prod.env",
    output: "prod.env.vault",
    lang: "en",
  });
  assert.deepEqual(parseCliArgs(["vault", "decrypt", "prod.env.vault", "prod.env"], {}), {
    kind: "vault",
    action: "decrypt",
    file: "prod.env.vault",
    output: "prod.env",
    lang: "en",
  });
  assert.throws(() => parseCliArgs(["vault", "encrypt", "a", "b", "-o", "c"], {}), ConfigError);
  assert.throws(() => parseCliArgs(["vault", "encrypt", "a", "b", "c"], {}), ConfigError);
  assert.throws(() => parseCliArgs(["vault", "view", "a", "b"], {}), ConfigError);
  assert.throws(() => parseCliArgs(["vault", "view", "a", "-o", "b"], {}), ConfigError);
  assert.throws(() => parseCliArgs(["vault", "edit", "a", "b"], {}), ConfigError);
  assert.throws(() => parseCliArgs(["vault", "edit", "a", "-o", "b"], {}), ConfigError);
  assert.throws(() => parseCliArgs(["vault", "unknown", "a"], {}), ConfigError);
  assert.throws(() => parseCliArgs(["vault", "view"], {}), ConfigError);

  const parsed = parseCliArgs([
    "deploy.ts",
    "deploy@web1",
    "--secrets", "common.env.vault",
    "--secrets", "prod.json.vault",
    "--vault-key", "vault.key",
  ], {});
  assert.equal(parsed.kind, "run");
  if (parsed.kind === "run") {
    assert.deepEqual(parsed.secretFiles, ["common.env.vault", "prod.json.vault"]);
    assert.equal(parsed.vaultKeyFile, "vault.key");
  }
});

test("runVaultCommand encrypts, views, and decrypts files", async () => {
  clearVaultState();
  const root = await mkdtemp(join(tmpdir(), "mizar-vault-cli-"));
  try {
    const keyFile = join(root, "vault.key");
    const plainFile = join(root, "app.env");
    const encFile = join(root, "app.env.vault");
    const decFile = join(root, "app.env.dec");
    await writeFile(keyFile, "cli-secret-pass\n", "utf8");
    await writeFile(plainFile, "SECRET_KEY=top_secret_value\n", "utf8");

    const out: string[] = [];
    assert.equal(await runVaultCommand(
      { action: "encrypt", file: plainFile, output: encFile, vaultKeyFile: keyFile, lang: "en" },
      { stdout: (s) => out.push(s) },
    ), 0);
    assert.equal(isVaultContent(await readFile(encFile, "utf8")), true);
    assert.equal(await readFile(plainFile, "utf8"), "SECRET_KEY=top_secret_value\n");

    await assert.rejects(
      runVaultCommand({ action: "encrypt", file: encFile, vaultKeyFile: keyFile, lang: "en" }),
      VaultError,
    );

    const viewed: string[] = [];
    assert.equal(await runVaultCommand(
      { action: "view", file: encFile, vaultKeyFile: keyFile, lang: "en" },
      { stdout: (s) => viewed.push(s) },
    ), 0);
    assert.deepEqual(viewed, ["SECRET_KEY=top_secret_value"]);

    assert.equal(await runVaultCommand(
      { action: "decrypt", file: encFile, output: decFile, vaultKeyFile: keyFile, lang: "en" },
      { stdout: () => {} },
    ), 0);
    assert.equal(await readFile(decFile, "utf8"), "SECRET_KEY=top_secret_value\n");
  } finally {
    clearVaultState();
    await rm(root, { recursive: true, force: true });
  }
});

test("runCli decrypts --secrets files and exposes them to scripts and vault.read()", async () => {
  clearVaultState();
  const root = await mkdtemp(join(tmpdir(), "mizar-cli-secrets-"));
  try {
    const keyFile = join(root, "vault.key");
    const commonFile = join(root, "common.env.vault");
    const prodFile = join(root, "prod.json.vault");
    const rawFile = join(root, "cert.vault");
    await writeFile(keyFile, "run-pass\n", "utf8");
    await writeFile(commonFile, encryptVault("APP_ENV=prod\nDB_PASS=from_common\n", "run-pass"), "utf8");
    await writeFile(prodFile, encryptVault('{"DB_PASS":"from_prod_override"}', "run-pass"), "utf8");
    await writeFile(rawFile, encryptVault("CERT-BODY", "run-pass"), "utf8");

    const script = join(root, "check-secrets.ts");
    await writeFile(script, [
      'import { vault } from "@davidmz/mizar";',
      'const ctx = (globalThis as Record<PropertyKey, unknown>)[Symbol.for("mizar.cli")] as { secrets?: Record<string, string> };',
      'if (ctx.secrets?.APP_ENV !== "prod") throw new Error("missing APP_ENV");',
      'if (ctx.secrets?.DB_PASS !== "from_prod_override") throw new Error("override failed");',
      `const cert = await vault.read(${JSON.stringify(rawFile)});`,
      'if (cert !== "CERT-BODY") throw new Error("vault.read failed");',
      "",
    ].join("\n"));

    const code = await runCli([
      script,
      "deploy@example.com",
      "--secrets", commonFile,
      "--secrets", prodFile,
      "--vault-key", keyFile,
    ], {
      entryUrl: pathToFileURL(join(process.cwd(), "src", "index.ts")).href,
      stderr: (s) => { throw new Error(s); },
    });
    assert.equal(code, 0);
  } finally {
    clearVaultState();
    await rm(root, { recursive: true, force: true });
  }
});

test("parseCliArgs parses -- script args and --concurrency/--fail-fast/--timeout", () => {
  const parsed = parseCliArgs([
    "deploy.ts",
    "deploy@web1",
    "-c", "2",
    "--fail-fast",
    "--timeout", "15000",
    "--",
    "--tag", "v1.4.2",
    "--dry",
  ], {});
  assert.equal(parsed.kind, "run");
  if (parsed.kind === "run") {
    assert.equal(parsed.dryRun, false);
    assert.equal(parsed.concurrency, 2);
    assert.equal(parsed.failFast, true);
    assert.equal(parsed.timeout, 15000);
    assert.deepEqual(parsed.args, ["--tag", "v1.4.2", "--dry"]);
  }
  assert.throws(() => parseCliArgs(["deploy.ts", "deploy@web1", "--concurrency", "0"], {}), ConfigError);
  assert.throws(() => parseCliArgs(["deploy.ts", "deploy@web1", "--concurrency", "abc"], {}), ConfigError);
  assert.throws(() => parseCliArgs(["deploy.ts", "deploy@web1", "--timeout=-5"], {}), ConfigError);
});

test("runCli forwards -- args to process.argv and CliContext.args and restores process.argv", async () => {
  const root = await mkdtemp(join(tmpdir(), "mizar-cli-args-"));
  const beforeArgv = [...process.argv];
  try {
    const script = join(root, "check-args.ts");
    await writeFile(script, [
      'import { parseArgs } from "node:util";',
      'const { values } = parseArgs({ options: { tag: { type: "string" } } });',
      'if (values.tag !== "v2.0.0") throw new Error(`unexpected tag: ${values.tag}`);',
      'const ctx = (globalThis as Record<PropertyKey, unknown>)[Symbol.for("mizar.cli")] as { args?: string[]; concurrency?: number; failFast?: boolean; timeout?: number };',
      'if (JSON.stringify(ctx.args) !== JSON.stringify(["--tag", "v2.0.0"])) throw new Error("ctx.args mismatch");',
      'if (ctx.concurrency !== 1 || ctx.failFast !== true || ctx.timeout !== 5000) throw new Error("cli opts mismatch");',
      "",
    ].join("\n"));

    const code = await runCli([
      script,
      "deploy@example.com",
      "--concurrency", "1",
      "--fail-fast",
      "--timeout", "5000",
      "--",
      "--tag", "v2.0.0",
    ], {
      entryUrl: pathToFileURL(join(process.cwd(), "src", "index.ts")).href,
      stderr: (s) => { throw new Error(s); },
    });
    assert.equal(code, 0);
    assert.deepEqual(process.argv, beforeArgv);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("parseCliArgs parses exec subcommand with single-string and multi-arg commands", () => {
  const single = parseCliArgs([
    "exec",
    "deploy@web1",
    "deploy@web2",
    "--sudo",
    "--cwd", "/srv/app",
    "-c", "2",
    "--fail-fast",
    "--timeout", "5000",
    "--",
    "df -h | head -n 5",
  ], {});
  assert.equal(single.kind, "exec");
  if (single.kind === "exec") {
    assert.equal(single.hosts.length, 2);
    assert.equal(single.command, "df -h | head -n 5");
    assert.equal(single.sudo, true);
    assert.equal(single.cwd, "/srv/app");
    assert.equal(single.concurrency, 2);
    assert.equal(single.failFast, true);
    assert.equal(single.timeout, 5000);
  }

  const multi = parseCliArgs(["exec", "deploy@web1", "--", "systemctl", "is-active", "nginx"], {});
  assert.equal(multi.kind, "exec");
  if (multi.kind === "exec") {
    assert.deepEqual(multi.command, ["systemctl", "is-active", "nginx"]);
    assert.equal(multi.sudo, false);
  }

  assert.throws(() => parseCliArgs(["exec", "deploy@web1"], {}), ConfigError);
  assert.throws(() => parseCliArgs(["exec", "deploy@web1", "--"], {}), ConfigError);
  assert.throws(() => parseCliArgs(["exec", "--", "uptime"], {}), ConfigError);
});

test("runCli exec runs command across hosts, prints per-host output, and reports exit code", async () => {
  const seenCommands: string[] = [];
  const okOut: string[] = [];
  const okCode = await runCli(
    ["exec", "deploy@web1", "--sudo", "--cwd", "/srv/app", "--lang", "en", "--", "uptime"],
    {
      stdout: (line) => okOut.push(line),
      stderr: (line) => { throw new Error(line); },
      connect: async () => ({
        exec: async (command) => {
          seenCommands.push(command);
          return { code: 0, stdout: "up 10 days\n", stderr: "", duration: 12 };
        },
        putFile: async () => {},
        close: async () => {},
      }),
    },
  );
  assert.equal(okCode, 0);
  assert.equal(seenCommands[0], "sudo -n -- sh -c 'cd /srv/app && uptime'");
  assert.match(okOut.join("\n"), /=== deploy@web1 \(ok, 12ms\) ===\nup 10 days/);
  assert.match(okOut.join("\n"), /Summary: 1\/1 hosts ok/);

  const mixedOut: string[] = [];
  const mixedCode = await runCli(
    ["exec", "deploy@web1", "deploy@web2", "deploy@web3", "--lang", "en", "--", "check"],
    {
      stdout: (line) => mixedOut.push(line),
      stderr: (line) => { throw new Error(line); },
      connect: async (cfg) => {
        if (cfg.host === "web3") throw new Error("connection refused");
        return {
          exec: async () => cfg.host === "web1"
            ? { code: 0, stdout: "healthy\n", stderr: "", duration: 5 }
            : { code: 2, stdout: "", stderr: "permission denied\n", duration: 8 },
          putFile: async () => {},
          close: async () => {},
        };
      },
    },
  );
  assert.equal(mixedCode, 1);
  const joined = mixedOut.join("\n");
  assert.match(joined, /=== deploy@web1 \(ok, 5ms\) ===\nhealthy/);
  assert.match(joined, /=== deploy@web2 \(exit 2, 8ms\) ===\n\[stderr\]\npermission denied/);
  assert.match(joined, /=== deploy@web3 \(error, .+\) ===\nError: connection refused/);
  assert.match(joined, /Summary: 1\/3 hosts ok/);
});
