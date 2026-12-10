import { ConfigError } from "../errors.ts";
import { plugin } from "../plugin.ts";
import { changed, planned, unchanged } from "../types.ts";
import type { EnsureAuthorizedKeyOptions, EnsureResult, EnsureUserOptions } from "../types.ts";

export const usersPlugin = plugin((h, run) => ({
  async ensureUser({ name, groups, shell, sudo }: EnsureUserOptions): Promise<EnsureResult> {
    return run.step(`user ${name}`, async () => {
      const passwd = await h.read(["getent", "passwd", "--", name], { sudo, check: false });
      const exists = passwd.code === 0;
      if (!exists) {
        if (run.dryRun) return planned(`create user ${name}`);
        const args = ["useradd", "--create-home"];
        if (shell !== undefined) args.push("--shell", shell);
        if (groups && groups.length > 0) args.push("--groups", groups.join(","));
        args.push("--", name);
        await h.exec(args, { sudo });
        return changed(`created user ${name}`);
      }

      const curShell = passwd.stdout.trim().split(":")[6];
      let missingGroups: string[] = [];
      if (groups && groups.length > 0) {
        const idRes = await h.read(["id", "-Gn", "--", name], { sudo });
        const currentGroups = new Set(idRes.stdout.trim().split(/\s+/).filter(Boolean));
        missingGroups = groups.filter((group) => !currentGroups.has(group));
      }
      const needsShell = shell !== undefined && curShell !== shell;
      const needsGroups = missingGroups.length > 0;
      if (!needsShell && !needsGroups) return unchanged(`user ${name} up to date`);
      if (run.dryRun) return planned(`update user ${name}`);

      const args = ["usermod"];
      if (needsShell) args.push("--shell", shell!);
      if (needsGroups) args.push("--append", "--groups", missingGroups.join(","));
      args.push("--", name);
      await h.exec(args, { sudo });
      return changed(`updated user ${name}`);
    });
  },

  async ensureAuthorizedKey({ user, key, sudo }: EnsureAuthorizedKeyOptions): Promise<EnsureResult> {
    return run.step(`authorized_key ${user}`, async () => {
      const trimmedKey = key.trim();
      if (!trimmedKey || /[\r\n]/.test(trimmedKey)) {
        throw new ConfigError("Authorized key must be a non-empty single line");
      }

      const passwd = await h.read(["getent", "passwd", "--", user], { sudo });
      const fields = passwd.stdout.trim().split(":");
      const homeDir = fields[5];
      if (!homeDir) throw new ConfigError(`Could not determine home directory for ${user}`);
      const groupRes = await h.read(["id", "-gn", "--", user], { sudo });
      const primaryGroup = groupRes.stdout.trim() || user;
      const sshDir = `${homeDir}/.ssh`;
      const authFile = `${sshDir}/authorized_keys`;
      const existing = await h.read(["cat", "--", authFile], { sudo, check: false });
      if (existing.code === 0 && existing.stdout.split(/\r?\n/).some((line) => line.trim() === trimmedKey)) {
        return unchanged(`key already present for ${user}`);
      }
      if (run.dryRun) return planned(`add authorized key for ${user}`);

      await h.exec(["install", "-d", "-m", "0700", "-o", user, "-g", primaryGroup, "--", sshDir], { sudo });
      const currentContent = existing.code === 0 ? existing.stdout : "";
      const nextContent = `${currentContent}${currentContent.length > 0 && !currentContent.endsWith("\n") ? "\n" : ""}${trimmedKey}\n`;
      await h.upload({ content: nextContent }, authFile, { owner: user, group: primaryGroup, mode: "600", sudo });
      return changed(`added authorized key for ${user}`);
    });
  },
}));
