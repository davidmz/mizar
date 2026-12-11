# Mizar

TypeScript SSH automation library and CLI for Debian/Ubuntu servers.

Write standalone `.ts` deployment and provisioning scripts with full type safety, idempotent `ensure*` primitives, dry-run support, and automatic transactional rollbacks — without needing `package.json` or `node_modules` next to your scripts.

- **Node.js 24+** native TypeScript execution (`@davidmz/mizar` is resolved automatically by the CLI).
- **Safe by default:** strict `known_hosts` / `--host-key` SHA-256 verification, POSIX shell escaping for argv arrays, atomic file uploads (`0600` temp file → `chown`/`chmod` → `mv -f`), and `sudo -n` with `cwd`/`env` applied inside `sudo`.
- **Automatic rollbacks:** reversible operations (`ensureFile`, `ensureLine`) register undo & cleanup hooks automatically when called inside `run.attempt()`.
- **Bilingual reports:** English and Russian (`--lang en|ru`, or auto-detected from `LC_ALL`/`LANG`).

## Requirements

- Node.js `>= 24.0.0`
- Target hosts running Debian or Ubuntu with OpenSSH (`sshd`)

## Installation

```bash
npm install -g @davidmz/mizar
```

Or run without installing globally:

```bash
npx @davidmz/mizar deploy.ts deploy@app.example.com --dry
```

### Editor types for standalone scripts

For a folder containing standalone `.ts` scripts without `node_modules`, generate a self-contained `mizar.d.ts`:

```bash
mizar types ./deploy
```

(If `node_modules/@davidmz/mizar` is already present in the directory or an ancestor, `mizar types` skips generation.)

## Quick Start

```ts
// deploy/release.ts
import { scenario } from "@davidmz/mizar";

await scenario(async (h, run) => {
  await run.attempt(
    async () => {
      await h.ensureFile({
        path: "/etc/caddy/sites/app.caddy",
        src: "./app.caddy",
        owner: "root",
        group: "root",
        mode: "644",
        sudo: true,
      });

      await run.step("reload caddy", async () => {
        await h.exec(["caddy", "validate", "--config", "/etc/caddy/Caddyfile"], { sudo: true });
        await h.exec(["systemctl", "reload", "caddy"], { sudo: true });
      });
    },
    async () => {
      // Called only if at least one step was rolled back and all rollbacks succeeded.
      await h.exec(["systemctl", "reload", "caddy"], { sudo: true });
    },
  );
});
```

Run in dry-run mode first, then apply:

```bash
mizar deploy/release.ts deploy@app1.example.com deploy@app2.example.com --dry
mizar deploy/release.ts deploy@app1.example.com deploy@app2.example.com
```

## CLI

```text
mizar <script.ts> [hosts...|@file...] [options] [-- <script-args...>]
mizar exec [hosts...|@file...] [options] -- <command...>
mizar vault <encrypt|decrypt|view|edit> <file> [out | -o <out>] [--vault-key <file>]
mizar types [dir]
```

Host format: `user@host` or `user@host:port`. You can also load hosts from plain text files (one host per line; blank lines and `#` comments are ignored) using `-H` / `--hosts <file>` or positional `@<file>`, and combine them with inline hosts:

```bash
mizar deploy/release.ts -H prod.hosts --concurrency 1 --fail-fast -- --tag v1.4.2
mizar deploy/release.ts @prod.hosts deploy@canary.example.com --dry
```

Arguments after `--` are forwarded to both `run.args` and `process.argv.slice(2)` (so Node's `parseArgs()` works inside scripts). During CLI runs, Mizar announces each host before connecting and prints completed steps and `run.log()` messages as they happen, followed by the final report.

To run a one-off remote command across hosts without writing a script, use `mizar exec`:

```bash
mizar exec @prod.hosts -- uptime
mizar exec @prod.hosts -- "df -h | grep /dev/sda"
mizar exec @prod.hosts --sudo -- systemctl is-active caddy
```

A single argument after `--` is executed as a shell string (so pipes and `&&` work); multiple arguments are POSIX-escaped as an argv array.

| Option | Description |
| --- | --- |
| `-H, --hosts <path>` | File with target hosts, one per line (repeatable; or pass `@path` positionally) |
| `--secrets <path>` | Encrypted `.env` or `.json` secrets file (repeatable; later files override earlier keys) |
| `--vault-key <path>` | File containing the vault password |
| `-i, --identity <path>` | SSH private key file |
| `--host-key <host=SHA256:...>` | Expected server host key fingerprint (repeatable; matches `host`, `host:port`, or `user@host`) |
| `-c, --concurrency <n>` | Max hosts processed in parallel (default `5`) |
| `--fail-fast` | Stop launching new hosts after the first failure |
| `--timeout <ms>` | Per-host execution timeout in milliseconds |
| `--sudo` | Run `mizar exec` command via `sudo -n` |
| `--cwd <dir>` | Working directory for `mizar exec` command |
| `--dry` | Dry-run mode (no remote changes; `h.read` still runs, `h.exec`/`h.upload` are skipped) |
| `--ask-pass` | Prompt for SSH password (hidden input) |
| `--lang <en\|ru>` | Output language (defaults to `LC_ALL`/`LANG`, fallback `en`) |
| `-h, --help` | Show help |

### Encrypted Secrets (Vault)

Mizar includes a built-in zero-dependency vault (`AES-256-GCM` + `scrypt`) so you can safely commit encrypted `.env`, `.json`, or any secret files to git:

```bash
# Encrypt a file (prompts for password with confirmation, or use --vault-key / MIZAR_VAULT_PASSWORD)
mizar vault encrypt prod.env prod.env.vault   # or: mizar vault encrypt prod.env -o prod.env.vault

# View or edit in $EDITOR (decrypted only in a temporary 0600 file)
mizar vault view prod.env.vault
mizar vault edit prod.env.vault

# Run with encrypted secrets injected into run.secret() / run.secrets
mizar deploy/release.ts @prod.hosts --secrets prod.env.vault
```

Password resolution order: explicit `opts.password` → `--vault-key <file>` → `MIZAR_VAULT_PASSWORD` env var → interactive prompt (cached once per run).

A `--vault-key` file is a plain UTF-8 text file containing the passphrase (a single trailing `\n` or `\r\n` is stripped; empty files are rejected). Keep it out of git (add it to `.gitignore`):

```bash
openssl rand -base64 32 > .vault-key
chmod 600 .vault-key
```

Inside a scenario you can use both CLI-injected secrets (`run.secret("DB_PASS")`, `run.secrets`) and the `vault` helper directly:

```ts
import { scenario, vault } from "@davidmz/mizar";

await scenario(async (h, run) => {
  // Upload an entire encrypted .env file directly
  await h.ensureFile({
    path: "/etc/app/.env",
    content: await vault.read("./prod.env.vault"),
    mode: "600",
    sudo: true,
  });

  // Or read individual keys loaded via --secrets
  const dbPass = run.secret("DB_PASS");
  await h.exec(["./migrate.sh"], { env: { DB_PASS: dbPass } });
});
```

Loaded secret values (≥ 4 chars) are automatically masked as `***` in `run.log()`, reports, and CLI error output.

### SSH Authentication & Host Keys

1. **Authentication order:** explicit `-i` / `privateKey` → `password` (`--ask-pass`) → SSH agent (`SSH_AUTH_SOCK`, or `\\.\pipe\openssh-ssh-agent` on Windows) → `~/.ssh/id_ed25519` → `~/.ssh/id_rsa`. On Windows, the named pipe is used when the agent is running; otherwise the key files are tried. Encrypted private keys without a `passphrase` prompt once per unique key in interactive terminals.
2. **Host key verification:** explicit `--host-key` / `HostConfig.hostKey` takes priority; otherwise `~/.ssh/known_hosts` is checked (supporting `[host]:port`, comma-separated patterns, and `|1|...` hashed entries). Unknown or mismatched keys fail with `HostKeyError`.

## API Overview

### `scenario(fn, opts?)`

Runs `fn(h, run)` against target hosts and returns a `Report`. When invoked via CLI, hosts/flags come from CLI arguments and each `scenario()` call prints its report and contributes to the exit code.

```ts
const report = await scenario(
  async (h, run) => {
    // ...
  },
  {
    hosts: ["deploy@web1", { host: "web2", user: "deploy", port: 2222 }],
    dryRun: false,
    concurrency: 5,
    timeout: 60_000,
    failFast: false,
    plugins: [],
    lang: "en",
  },
);
```

### Host Transport (`h`)

- `h.name` — display label for the host.
- `h.read(cmd, opts?)` — executes a read-only command **even in dry-run**. Returns `{ code, stdout, stderr, duration }`. Throws `CommandError` on non-zero exit unless `check: false`.
- `h.exec(cmd, opts?)` — executes a mutating command. In dry-run returns `{ status: "planned" }`; otherwise `{ status: "changed", code, stdout, stderr, duration }`.
- `h.upload(source, dest, opts?)` — atomically uploads `{ src }` or `{ content }` to `dest` (`owner`, `group`, `mode`, `sudo`). Skipped in dry-run.
- `h.reconnect({ timeout?, interval? })` — replaces the SSH connection for the same host. By default it tries once. Set a retry budget in milliseconds to retry transient connection failures. The default interval is 2,000 ms. Authentication and host key errors fail immediately.

`cmd` accepts either `string[]` (safely POSIX-escaped) or `string` (executed via `sh -c`). `opts` supports `{ cwd, env, sudo, timeout, stdin, check }`.

### Reboot and continue

```ts
await scenario(async (h) => {
  await h.ensurePackages(["linux-image-amd64"], { sudo: true });
  await h.reboot({ ifRequired: true, sudo: true });
  await h.ensureService("docker", { running: true, sudo: true });
});
```

With `ifRequired: true`, Mizar checks `/var/run/reboot-required` and reports whether a reboot is needed. A dry run reports a planned reboot when the check calls for one. During a reboot, progress shows when Mizar requests the reboot and when it starts waiting for a new Linux boot ID. The defaults are `timeout: 300_000`, `interval: 3_000` and `delay: 3_000` (initial wait), all in milliseconds. If you set a scenario timeout, allow enough time for the reboot and the other steps. A reboot cannot be undone by `run.attempt()`.

### Run a group of operations with sudo

```ts
await scenario(async (h, run) => {
  await run.sudo(async () => {
    await h.ensurePackages(["caddy"]);
    await h.ensureService("caddy", { running: true, enabled: true });
  });
});
```

### Run Context (`run`)

- `run.dryRun` — `true` in dry-run mode.
- `run.sudo(fn)` — defaults remote operations in the callback to `sudo: true`. Use `{ sudo: false }` on an individual operation to run it as the SSH user. Undo and cleanup callbacks retain the privilege setting from their registration.
- `run.inAttempt` — `true` while executing inside `run.attempt()`.
- `run.args` — script arguments passed after `--` (or via `ScenarioOptions.args`).
- `run.secrets` / `run.secret(name)` — secrets loaded via `--secrets` or `ScenarioOptions.secrets`.
- `run.step(name, fn)` — creates a timed, nestable step in the report (tracked via `AsyncLocalStorage`, safe across `Promise.all`).
- `run.attempt(body, restore?)` — runs `body`; if it throws, executes registered `onUndo` callbacks in LIFO order, then calls `restore` if at least one undo ran and all succeeded. Always runs registered `cleanup` callbacks in LIFO order (cleanup failures become report warnings). Nested `attempt()` throws `NestedAttemptError`.
- `run.onUndo(undo, cleanup?)` — registers an undo action and optional cleanup inside the active `attempt` (no-op outside `attempt` or in dry-run).
- `run.log(message)` — records a log message (automatically redacts loaded secrets).

The final host report shows whether rollback succeeded, including the result of `restore` when it runs. A failed deployment still returns a nonzero CLI exit code after a successful rollback.

### Built-in Plugins

All built-in methods are attached to `h` automatically:

| Method | Description | Reversible in `attempt` |
| --- | --- | --- |
| `h.os()` | Reads and caches `/etc/os-release` (`{ id, codename, version }`) | — |
| `h.waitForHttp({ url, status?, timeout? })` | Waits for an HTTP endpoint to return the expected status from the target host | — |
| `h.ensureFile({ path, src \| content, owner?, group?, mode?, ifMissing?, sudo? })` | Idempotent file upload via `stat` + `sha256sum` | Yes |
| `h.ensureLine({ path, line, sudo? })` | Ensures a single line exists in a file (preserves metadata; rejects `\r`/`\n`) | Yes |
| `h.ensureDir({ path, owner?, group?, mode?, sudo? })` | Ensures directory exists with given owner/group/mode | No |
| `h.ensureSymlink({ path, target, sudo? })` | Atomically creates/updates a symlink (`ln -s` + `mv -Tf`) | Yes |
| `h.ensureAbsent({ path, sudo? })` | Removes a file, directory, or symlink | Yes |
| `h.uploadDir({ src, dest, owner?, group?, mode?, dirMode?, delete?, sudo? })` | Idempotent directory sync by SHA-256 (uploads only changed files, optional `delete`) | No |
| `h.ensureAptRepo({ name, key, source, sudo? })` | Installs APT keyring and `.list` entry under `/etc/apt/` | No |
| `h.ensurePackages(names, { sudo? })` | Installs missing APT packages (runs `apt-get update` at most once per host) | No |
| `h.ensureService(name, { running?, enabled?, sudo? })` | Manages systemd service state (`start`/`stop`/`enable`/`disable`) | No |
| `h.updateService(name, { prepare, ready?, enabled?, sudo? })` | Deploys a service, waits for readiness, and restores the previous release on failure | Owns an `attempt` |
| `h.ensureUser({ name, groups?, shell?, sudo? })` | Creates or updates a system user (`useradd` / `usermod --append`) | No |
| `h.ensureAuthorizedKey({ user, key, sudo? })` | Ensures an SSH public key is present in `~/.ssh/authorized_keys` | No |

### Deploy a systemd service

```ts
await run.sudo(() => h.updateService("preview-packs", {
  prepare: async () => {
    await h.ensureFile({ path: "/etc/systemd/system/preview-packs.service", src: "./preview-packs.service" });
    await h.ensureSymlink({ path: "/opt/preview-packs/current", target: "/opt/preview-packs/releases/v2" });
  },
  ready: () => h.waitForHttp({ url: "http://127.0.0.1:8080/healthz" }),
  enabled: true,
}));
```

`updateService` opens its own `run.attempt()`. Use reversible file operations in `prepare`. Mizar reloads systemd and restarts the service, then calls `ready` if supplied. Throw from `ready` to fail the deployment. Mizar changes autostart only after readiness succeeds. On failure it stops a newly started service before removing its unit, or reloads and restarts the previous release after restoring its files. The `sudo` option applies to systemd commands. Use `run.sudo()` to set the default for the callbacks too. In dry-run Mizar evaluates `prepare` and reports the planned update, while the readiness callback runs only during apply.

With `enabled` set, an installed unit must have a persistent `enabled` or `disabled` state so Mizar can restore its boot setting. Omit `enabled` to preserve the existing boot setting.

### Wait for HTTP readiness

```ts
await h.waitForHttp({ url: "http://127.0.0.1:8080/healthz", status: 200, timeout: 30_000 });
```

Install `curl` on the target host before using this check. Mizar makes direct GET requests from that host and checks the response status. The defaults are HTTP `200` and a total timeout of `30_000` ms. Unexpected statuses and temporary network failures are retried. A timeout reports the last observed status or network error. Dry-run lists the check as planned.

### Custom Plugins

```ts
import { plugin, scenario, changed, unchanged, type HostWith, type Run } from "@davidmz/mizar";

const docker = plugin((h, run) => ({
  async ensureNetwork(name: string) {
    return run.step(`docker network ${name}`, async () => {
      const check = await h.read(["docker", "network", "inspect", name], { check: false });
      if (check.code === 0) return unchanged(`${name} exists`);
      if (run.dryRun) return { status: "planned" as const, message: `create ${name}` };
      await h.exec(["docker", "network", "create", name]);
      return changed(`created ${name}`);
    });
  },
}));

async function setup(h: HostWith<typeof docker>, _run: Run) {
  await h.ensureNetwork("app-net");
}

await scenario(setup, { plugins: [docker] });
```

Method name collisions with `Host` or other plugins throw `PluginConflictError` before the scenario body starts.

### Error Classes

All errors extend `MizarError`:
- `CommandError` — non-zero command exit (`command`, `code`, `stdout`, `stderr`, `duration`)
- `RollbackError` — rollback or `restore` failed (`cause` = original error, `errors` = rollback failures)
- `HostKeyError` — unknown or mismatched SSH host key (`host`, `fingerprint`, `reason`)
- `PluginConflictError` — duplicate plugin method name (`methodName`)
- `NestedAttemptError` — nested `run.attempt()` call
- `HostTimeoutError` — per-host `timeout` exceeded (`host`, `timeout`)
- `ConfigError` — invalid CLI flags, host specs, or options

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
npm run test:integration   # requires local Docker daemon
```

## License

[MIT](LICENSE)
