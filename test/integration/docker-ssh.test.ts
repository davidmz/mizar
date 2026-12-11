import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { after, before, test } from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HostKeyError } from "../../src/errors.ts";
import { scenario } from "../../src/scenario.ts";
import type { HostConfig, HostWith, Report, Run } from "../../src/types.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
let tempRoot: string;
let containerId: string | undefined;
let port: number;
let keyPath: string;
let fingerprint: string;

function command(program: string, args: string[], input?: string) {
  const windowsNpx = program === "npx" && process.platform === "win32";
  const commandLine = `npx ${args.map((arg) => /\s/.test(arg) ? `"${arg}"` : arg).join(" ")}`;
  const result = spawnSync(
    windowsNpx ? process.env.ComSpec ?? "cmd.exe" : program,
    windowsNpx ? ["/d", "/s", "/c", commandLine] : args,
    {
      cwd: repoRoot,
      encoding: "utf8",
      ...(input === undefined ? {} : { input }),
    },
  );
  if (result.error) throw result.error;
  return result;
}

function checked(program: string, args: string[], input?: string): string {
  const result = command(program, args, input);
  assert.equal(result.status, 0, `${program} ${args.join(" ")} failed:\n${result.stderr}`);
  return result.stdout.trim();
}

function hostConfig(hostKey?: string): HostConfig {
  return {
    host: "127.0.0.1",
    port,
    user: "deploy",
    privateKey: keyPath,
    ...(hostKey === undefined ? {} : { hostKey }),
  };
}

async function runOnHost(
  fn: (host: HostWith<[]>, run: Run) => Promise<void>,
  hostKey?: string,
  dryRun = false,
) {
  return scenario(fn, { hosts: [hostConfig(hostKey)], lang: "en", dryRun });
}

before(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "mizar-docker-ssh-"));
  const context = join(tempRoot, "image");
  await mkdir(context);
  const dockerfile = [
    "FROM debian:bookworm-slim",
    "RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends openssh-server sudo ca-certificates curl busybox && rm -rf /var/lib/apt/lists/*",
    "RUN useradd --create-home --shell /bin/bash deploy && echo 'deploy ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/deploy && chmod 0440 /etc/sudoers.d/deploy && install -d -m 0755 /run/sshd && ssh-keygen -A",
    "RUN printf '%s\\n' 'PubkeyAuthentication yes' 'PasswordAuthentication no' 'PermitRootLogin no' 'UsePAM no' >> /etc/ssh/sshd_config",
    "EXPOSE 22",
    "CMD [\"/usr/sbin/sshd\", \"-D\", \"-e\"]",
    "",
  ].join("\n");
  await writeFile(join(context, "Dockerfile"), dockerfile);
  checked("docker", ["build", "-t", "mizar-test-sshd:local", context]);

  keyPath = join(tempRoot, "id_ed25519");
  checked("ssh-keygen", ["-t", "ed25519", "-N", "", "-f", keyPath]);
  const publicKey = await readFile(`${keyPath}.pub`, "utf8");
  containerId = checked("docker", ["run", "-d", "-p", "127.0.0.1:0:22", "mizar-test-sshd:local"]);
  checked("docker", ["exec", containerId, "install", "-d", "-m", "0700", "-o", "deploy", "-g", "deploy", "/home/deploy/.ssh"]);
  checked("docker", ["exec", "-i", containerId, "sh", "-c", "cat > /home/deploy/.ssh/authorized_keys"], publicKey);
  checked("docker", ["exec", containerId, "chown", "deploy:deploy", "/home/deploy/.ssh/authorized_keys"]);
  checked("docker", ["exec", containerId, "chmod", "0600", "/home/deploy/.ssh/authorized_keys"]);
  const portOutput = checked("docker", ["port", containerId, "22/tcp"]);
  port = Number(portOutput.slice(portOutput.lastIndexOf(":") + 1));
  assert.ok(Number.isInteger(port) && port > 0);
  fingerprint = checked("docker", [
    "exec", containerId, "ssh-keygen", "-lf", "/etc/ssh/ssh_host_ed25519_key.pub", "-E", "sha256",
  ]).split(/\s+/)[1] ?? "";
  assert.match(fingerprint, /^SHA256:/);

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const result = command("ssh", [
      "-p", String(port), "-i", keyPath, "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=no",
      "-o", "UserKnownHostsFile=/dev/null", "-o", "ConnectTimeout=2", "deploy@127.0.0.1", "true",
    ]);
    if (result.status === 0) return;
    // Docker starts sshd asynchronously, so readiness must be polled against the real service.
    const { promise, resolve: resume } = Promise.withResolvers<void>();
    setTimeout(resume, 250);
    await promise;
  }
  throw new Error("sshd did not become ready within 30 seconds");
});

after(async () => {
  if (containerId) command("docker", ["rm", "-f", containerId]);
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
});

test("Docker SSH integration", async (t) => {
  await t.test("verifies unknown, mismatched, and valid host keys", async () => {
    const emptyHome = join(tempRoot, "empty-home");
    const emptySshDir = join(emptyHome, ".ssh");
    await mkdir(emptySshDir, { recursive: true });
    await writeFile(join(emptySshDir, "known_hosts"), "");
    const homeVariable = process.platform === "win32" ? "USERPROFILE" : "HOME";
    const originalHome = process.env[homeVariable];
    let unknown: Report;
    try {
      process.env[homeVariable] = emptyHome;
      unknown = await runOnHost(async () => {});
    } finally {
      if (originalHome === undefined) delete process.env[homeVariable];
      else process.env[homeVariable] = originalHome;
    }
    const unknownError = unknown.hosts[0]?.error;
    assert.ok(unknownError instanceof HostKeyError);
    assert.equal(unknownError.reason, "unknown");

    const mismatch = await runOnHost(async () => {}, "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    const mismatchError = mismatch.hosts[0]?.error;
    assert.ok(mismatchError instanceof HostKeyError);
    assert.equal(mismatchError.reason, "mismatch");

    let username = "";
    const valid = await runOnHost(async (host) => {
      username = (await host.read(["whoami"])).stdout.trim();
    }, fingerprint);
    assert.equal(valid.hosts[0]?.error, undefined);
    assert.equal(username, "deploy");
  });

  await t.test("runs commands and uploads privileged files", async () => {
    let readUser = "";
    let normalExec = "";
    let sudoExec = "";
    let fileText = "";
    let fileMetadata = "";
    let stagedFiles = "";
    const report = await runOnHost(async (host) => {
      readUser = (await host.read(["whoami"])).stdout.trim();
      const normalRes = await host.exec(["printf", "normal"]);
      assert.equal(normalRes.status, "changed");
      normalExec = normalRes.stdout;
      const sudoRes = await host.exec(["whoami"], { sudo: true });
      assert.equal(sudoRes.status, "changed");
      sudoExec = sudoRes.stdout.trim();
      await host.upload({ content: "secret\n" }, "/etc/mizar-it/secret.conf", {
        owner: "root", group: "root", mode: "600", sudo: true,
      });
      fileText = (await host.read(["cat", "/etc/mizar-it/secret.conf"], { sudo: true })).stdout;
      const previousSession = (await host.read('printf "%s" "$SSH_CONNECTION"')).stdout;
      await host.reconnect();
      const currentSession = (await host.read('printf "%s" "$SSH_CONNECTION"')).stdout;
      assert.ok(previousSession && currentSession);
      assert.notEqual(currentSession, previousSession);
      fileMetadata = (await host.read(["stat", "-c", "%U:%G:%a", "/etc/mizar-it/secret.conf"], { sudo: true })).stdout.trim();
      stagedFiles = (await host.read(["find", "/tmp", "-maxdepth", "1", "-name", "mizar-upload-*", "-print"])).stdout.trim();
    }, fingerprint);
    assert.equal(report.hosts[0]?.error, undefined);
    assert.equal(readUser, "deploy");
    assert.equal(normalExec, "normal");
    assert.equal(sudoExec, "root");
    assert.equal(fileText, "secret\n");
    assert.equal(fileMetadata, "root:root:600");
    assert.equal(stagedFiles, "");
  });

  await t.test("ensures files and rolls back attempt changes", async () => {
    const target = "/home/deploy/app/config.txt";
    const original = "original\n";
    let firstStatus = "";
    let secondStatus = "";
    let dryStatus = "";
    let contentAfterDryRun = "";
    let contentAfterRollback = "";
    let contentAfterSuccess = "";
    let restored = false;
    let backupsAfterRollback = "";
    let backupsAfterSuccess = "";
    const report = await runOnHost(async (host, run) => {
      firstStatus = (await host.ensureFile({ path: target, content: original })).status;
      secondStatus = (await host.ensureFile({ path: target, content: original })).status;
      await assert.rejects(run.attempt(async () => {
        await host.ensureFile({ path: target, content: "rollback me\n" });
        throw new Error("trigger rollback");
      }, async () => { restored = true; }), /trigger rollback/);
      contentAfterRollback = (await host.read(["cat", target])).stdout;
      backupsAfterRollback = (await host.read(["find", "/home/deploy/app", "-name", "*.mizar-backup-*", "-print"])).stdout.trim();
      await run.attempt(async () => {
        await host.ensureFile({ path: target, content: "committed\n" });
      });
      contentAfterSuccess = (await host.read(["cat", target])).stdout;
      backupsAfterSuccess = (await host.read(["find", "/home/deploy/app", "-name", "*.mizar-backup-*", "-print"])).stdout.trim();
    }, fingerprint);
    const dryReport = await runOnHost(async (host) => {
      dryStatus = (await host.ensureFile({ path: target, content: "dry-run\n" })).status;
      contentAfterDryRun = (await host.read(["cat", target])).stdout;
    }, fingerprint, true);
    assert.equal(report.hosts[0]?.error, undefined);
    assert.equal(dryReport.hosts[0]?.error, undefined);
    assert.equal(firstStatus, "changed");
    assert.equal(secondStatus, "unchanged");
    assert.equal(dryStatus, "planned");
    assert.equal(contentAfterDryRun, "committed\n");
    assert.equal(restored, true);
    assert.equal(contentAfterRollback, original);
    assert.equal(backupsAfterRollback, "");
    assert.equal(contentAfterSuccess, "committed\n");
    assert.equal(backupsAfterSuccess, "");
  });

  await t.test("scopes sudo to public scenario branches and rollback callbacks", async () => {
    const ensureTarget = "/etc/mizar-it/scoped-sudo-ensure.conf";
    const uploadTarget = "/etc/mizar-it/scoped-sudo-upload.conf";
    const rollbackTarget = "/etc/mizar-it/scoped-sudo-rollback.conf";
    const backupName = "scoped-sudo-rollback.conf.mizar-backup-*";
    let ensureContent = "";
    let uploadContent = "";
    let explicitUnprivilegedUser = "";
    let siblingUser = "";
    let rollbackContent = "";

    const report = await runOnHost(async (host, run) => {
      await run.sudo(async () => {
        await host.ensureFile({ path: ensureTarget, content: "ensured as root\n" });
        await host.upload({ content: "uploaded as root\n" }, uploadTarget);
        ensureContent = (await host.read(["cat", ensureTarget])).stdout;
        uploadContent = (await host.read(["cat", uploadTarget])).stdout;
        const unprivileged = await host.exec(["id", "-un"], { sudo: false });
        assert.equal(unprivileged.status, "changed");
        explicitUnprivilegedUser = unprivileged.stdout.trim();
      });

      const [sudoUser] = await Promise.all([
        run.sudo(async () => (await host.read(["id", "-un"])).stdout.trim()),
        host.read(["id", "-un"]).then((result) => { siblingUser = result.stdout.trim(); }),
      ]);
      assert.equal(sudoUser, "root");

      await run.sudo(async () => {
        await host.ensureFile({ path: rollbackTarget, content: "original\n" });
      });
      await run.attempt(() => run.sudo(() => host.ensureFile({ path: rollbackTarget, content: "committed\n" })));
      assert.equal((await host.read(["find", "/etc/mizar-it", "-name", backupName])).stdout, "");
      await assert.rejects(run.attempt(async () => {
        await run.sudo(async () => {
          await host.ensureFile({ path: rollbackTarget, content: "updated\n" });
        });
        throw new Error("rollback after sudo block");
      }), /rollback after sudo block/);

      await run.sudo(async () => {
        rollbackContent = (await host.read(["cat", rollbackTarget])).stdout;
      });
    }, fingerprint);

    assert.equal(report.hosts[0]?.error, undefined);
    assert.equal(ensureContent, "ensured as root\n");
    assert.equal(uploadContent, "uploaded as root\n");
    assert.equal(explicitUnprivilegedUser, "deploy");
    assert.equal(siblingUser, "deploy");
    assert.equal(rollbackContent, "committed\n");
  });

  await t.test("checks HTTP readiness on the SSH host loopback interface", async () => {
    const report = await runOnHost(async (host) => {
      await host.ensureFile({ path: "/home/deploy/health/healthz", content: "ready\n" });
      await host.exec(["busybox", "httpd", "-p", "127.0.0.1:8080", "-h", "/home/deploy/health"]);
      const result = await host.waitForHttp({ url: "http://127.0.0.1:8080/healthz", timeout: 5_000 });
      assert.equal(result.status, "unchanged");
    }, fingerprint);
    assert.equal(report.hosts[0]?.error, undefined);
    assert.equal(report.ok, true);
  });

  await t.test("runs the built CLI and checks standalone declarations", async () => {
    const isolated = await mkdtemp(join(tmpdir(), "mizar-release-"));
    try {
      const cli = join(repoRoot, "dist", "cli.js");
      const types = command("node", [cli, "types", isolated]);
      assert.equal(types.status, 0, types.stderr);
      const declarations = join(isolated, "mizar.d.ts");
      await writeFile(join(isolated, "package.json"), '{"type":"module"}');
      await readFile(declarations, "utf8");
      const emptyTypes = join(isolated, "empty-types");
      await mkdir(emptyTypes);
      const release = join(isolated, "release.ts");
      await writeFile(release, [
        'import { scenario, plugin, changed, unchanged, type HostWith, type Run } from "@davidmz/mizar";',
        "void plugin; void changed; void unchanged;",
        "const releaseCheck = async (h: HostWith<[]>, run: Run) => {",
        '  await h.ensureFile({ path: "/home/deploy/release.txt", content: "release\\n" });',
        "  void run;",
        "};",
        "await scenario(releaseCheck);",
        'await scenario(async (h) => {',
        '  const result = await h.updateService("preview-packs", {',
        '    prepare: () => h.ensureFile({ path: "/home/deploy/preview-packs.service", content: "unit\\n" }),',
        '    ready: () => { throw new Error("Dry run called ready"); },',
        '  });',
        '  if (result.status !== "planned") throw new Error("Expected a planned service update");',
        '}, { dryRun: true });',
        "",
      ].join("\n"));
      const typecheck = command("npx", [
        "tsc", "--noEmit", "--target", "ES2024", "--module", "NodeNext", "--moduleResolution", "NodeNext",
        "--strict", "--lib", "ES2024", "--typeRoots", emptyTypes, release, declarations,
      ]);
      assert.equal(typecheck.status, 0, typecheck.stdout + typecheck.stderr);

      const cliRun = command("node", [
        cli, release, `deploy@127.0.0.1:${port}`, "-i", keyPath,
        "--host-key", `127.0.0.1=${fingerprint}`, "--lang", "ru",
      ]);
      assert.equal(cliRun.status, 0, cliRun.stdout + cliRun.stderr);
      assert.match(cliRun.stdout, /изменено|Итого|хостов успешно/);
      assert.match(cliRun.stdout, /preview-packs\.service/);
    } finally {
      await rm(isolated, { recursive: true, force: true });
    }
  });

  await t.test("runs Iteration 2 built-ins (os, dir, line rollback, user, authorized_key)", async () => {
    let osId = "";
    let dirStatus = "";
    let lineRolledBack = "";
    let fileRolledBack = "";
    let userStatus = "";
    let keyStatus = "";
    let keySecondStatus = "";
    const pubKey = (await readFile(`${keyPath}.pub`, "utf8")).trim();
    const report = await runOnHost(async (host, run) => {
      const os = await host.os();
      osId = os.id;

      dirStatus = (await host.ensureDir({ path: "/opt/mizar-app", owner: "deploy", group: "deploy", mode: "755", sudo: true })).status;
      assert.equal((await host.ensureDir({ path: "/opt/mizar-app", owner: "deploy", group: "deploy", mode: "755", sudo: true })).status, "unchanged");

      // Joint rollback of ensureLine + ensureFile inside one attempt (like Caddyfile + site).
      await host.ensureFile({ path: "/opt/mizar-app/main.conf", content: "base\n" });
      await assert.rejects(run.attempt(async () => {
        await host.ensureLine({ path: "/opt/mizar-app/main.conf", line: "import sites/*.conf" });
        await host.ensureFile({ path: "/opt/mizar-app/site.conf", content: "site\n" });
        throw new Error("validation failed");
      }), /validation failed/);
      lineRolledBack = (await host.read(["cat", "/opt/mizar-app/main.conf"])).stdout;
      fileRolledBack = String((await host.read(["test", "-e", "/opt/mizar-app/site.conf"], { check: false })).code);

      // Create a new user and add an authorized SSH key.
      userStatus = (await host.ensureUser({ name: "appuser", shell: "/bin/bash", sudo: true })).status;
      assert.equal((await host.ensureUser({ name: "appuser", shell: "/bin/bash", sudo: true })).status, "unchanged");
      keyStatus = (await host.ensureAuthorizedKey({ user: "appuser", key: pubKey, sudo: true })).status;
      keySecondStatus = (await host.ensureAuthorizedKey({ user: "appuser", key: pubKey, sudo: true })).status;
    }, fingerprint);
    assert.equal(report.hosts[0]?.error, undefined);
    assert.equal(osId, "debian");
    assert.equal(dirStatus, "changed");
    assert.equal(lineRolledBack, "base\n");
    assert.equal(fileRolledBack, "1");
    assert.equal(userStatus, "changed");
    assert.equal(keyStatus, "changed");
    assert.equal(keySecondStatus, "unchanged");
  });

  await t.test("runs uploadDir, ensureSymlink rollback, and ensureAbsent rollback over SSH", async () => {
    const localDir = await mkdtemp(join(tmpdir(), "mizar-it-dir-"));
    try {
      await mkdir(join(localDir, "sub"), { recursive: true });
      await writeFile(join(localDir, "a.txt"), "hello\n");
      await writeFile(join(localDir, "sub", "b.txt"), "world\n");

      let upload1 = "";
      let upload2 = "";
      let linkAfterRollback = "";
      let keptAfterRollback = "";
      let removedAfterDirect = "";
      const report = await runOnHost(async (host, run) => {
        upload1 = (await host.uploadDir({ src: localDir, dest: "/opt/mizar-rel/v1", sudo: true })).status;
        upload2 = (await host.uploadDir({ src: localDir, dest: "/opt/mizar-rel/v1", sudo: true })).status;
        await host.ensureDir({ path: "/opt/mizar-rel/v2", sudo: true });
        await host.ensureSymlink({ path: "/opt/mizar-rel/current", target: "/opt/mizar-rel/v1", sudo: true });
        await host.ensureFile({ path: "/opt/mizar-rel/keep.txt", content: "stay\n", sudo: true });

        await assert.rejects(run.attempt(async () => {
          await host.ensureSymlink({ path: "/opt/mizar-rel/current", target: "/opt/mizar-rel/v2", sudo: true });
          await host.ensureAbsent({ path: "/opt/mizar-rel/keep.txt", sudo: true });
          throw new Error("rollback trigger");
        }), /rollback trigger/);

        linkAfterRollback = (await host.read(["readlink", "/opt/mizar-rel/current"])).stdout.trim();
        keptAfterRollback = (await host.read(["cat", "/opt/mizar-rel/keep.txt"], { sudo: true })).stdout;
        await host.ensureAbsent({ path: "/opt/mizar-rel/keep.txt", sudo: true });
        removedAfterDirect = String((await host.read(["stat", "/opt/mizar-rel/keep.txt"], { check: false })).code);
      }, fingerprint);
      assert.equal(report.hosts[0]?.error, undefined);
      assert.equal(upload1, "changed");
      assert.equal(upload2, "unchanged");
      assert.equal(linkAfterRollback, "/opt/mizar-rel/v1");
      assert.equal(keptAfterRollback, "stay\n");
      assert.notEqual(removedAfterDirect, "0");
    } finally {
      await rm(localDir, { recursive: true, force: true });
    }
  });
  await t.test("runs built CLI mizar exec command over SSH", () => {
    const res = spawnSync(
      process.execPath,
      [
        join(repoRoot, "dist", "cli.js"),
        "exec",
        `deploy@127.0.0.1:${port}`,
        "-i", keyPath,
        "--host-key", `127.0.0.1:${port}=${fingerprint}`,
        "--lang", "en",
        "--",
        "echo hello-from-exec && uname -s",
      ],
      { encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /=== deploy@127\.0\.0\.1:\d+ \(ok, .+\) ===/);
    assert.match(res.stdout, /Linux/);
    assert.match(res.stdout, /Summary: 1\/1 hosts ok/);
  });
});
