import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { ConfigError } from "../src/errors.ts";
import { parseCliArgs, parseHostsFile, runCli, runTypesCommand } from "../src/cli.ts";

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
