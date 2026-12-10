import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { ConfigError } from "../errors.ts";
import { changed, planned, unchanged } from "../types.ts";
import type { EnsureDirOptions, EnsureFileOptions, EnsureLineOptions, EnsureResult, Host } from "../types.ts";
import { plugin } from "../plugin.ts";

export const filesPlugin = plugin((h, run) => ({
  async ensureFile({ path, src, content, owner, group, mode, ifMissing, sudo }: EnsureFileOptions): Promise<EnsureResult> {
    return run.step(`file ${path}`, async () => {
      const target = content !== undefined
        ? typeof content === "string" ? Buffer.from(content, "utf8") : content
        : await readFile(src);
      const hash = createHash("sha256").update(target).digest("hex");
      const probe = await h.read(["stat", "-c", "%U %G %a", "--", path], { sudo, check: false });
      const exists = probe.code === 0;
      if (exists && ifMissing) return unchanged(`${path} already exists`);
      if (exists) {
        const [curOwner, curGroup, curMode] = probe.stdout.trim().split(/\s+/);
        const normMode = mode?.replace(/^0+/, "") || (mode === undefined ? undefined : "0");
        const metadataMatches = (!owner || curOwner === owner) && (!group || curGroup === group) &&
          (!mode || curMode === normMode);
        if (metadataMatches) {
          const remoteHash = await h.read(["sha256sum", "--", path], { sudo, check: false });
          if (remoteHash.stdout.trim().split(/\s+/)[0] === hash) return unchanged(`${path} up to date`);
        }
      }
      if (run.dryRun) return planned(`${exists ? "update" : "create"} ${path}`);
      const backup = run.inAttempt && exists ? `${path}.mizar-backup-${randomUUID()}` : undefined;
      if (backup) await h.exec(["cp", "-a", "--", path, backup], { sudo });
      try {
        await h.upload({ content: target }, path, { owner, group, mode, sudo });
      } catch (error) {
        if (backup) await h.exec(["rm", "-f", "--", backup], { sudo, check: false });
        throw error;
      }
      if (run.inAttempt) {
        run.onUndo(
          () => backup
            ? h.exec(["mv", "-f", "--", backup, path], { sudo })
            : h.exec(["rm", "-f", "--", path], { sudo }),
          backup ? () => h.exec(["rm", "-f", "--", backup], { sudo, check: false }) : undefined,
        );
      }
      return changed(`${exists ? "updated" : "created"} ${path}`);
    });
  },
  async ensureLine({ path, line, sudo }: EnsureLineOptions): Promise<EnsureResult> {
    return run.step(`line ${path}`, async () => {
      if (/[\r\n]/.test(line)) {
        throw new ConfigError("ensureLine requires a single line without line breaks");
      }
      const probe = await h.read(["cat", "--", path], { sudo, check: false });
      const exists = probe.code === 0;
      if (exists && probe.stdout.split(/\r?\n/).some((current) => current === line)) {
        return unchanged(`${path} already contains line`);
      }
      if (run.dryRun) return planned(`add line to ${path}`);
      const content = !exists || probe.stdout === ""
        ? `${line}\n`
        : probe.stdout.endsWith("\n") ? `${probe.stdout}${line}\n` : `${probe.stdout}\n${line}\n`;
      const backup = run.inAttempt && exists ? `${path}.mizar-backup-${randomUUID()}` : undefined;
      if (backup) await h.exec(["cp", "-a", "--", path, backup], { sudo });
      try {
        const metadata = exists
          ? await h.read(["stat", "-c", "%U %G %a", "--", path], { sudo })
          : undefined;
        const [owner, group, fileMode] = metadata?.stdout.trim().split(/\s+/) ?? [];
        await h.upload({ content }, path, { owner, group, mode: fileMode, sudo });
      } catch (error) {
        if (backup) await h.exec(["rm", "-f", "--", backup], { sudo, check: false });
        throw error;
      }
      if (run.inAttempt) {
        run.onUndo(
          () => backup
            ? h.exec(["mv", "-f", "--", backup, path], { sudo })
            : h.exec(["rm", "-f", "--", path], { sudo }),
          backup ? () => h.exec(["rm", "-f", "--", backup], { sudo, check: false }) : undefined,
        );
      }
      return changed(`added line to ${path}`);
    });
  },
  async ensureDir({ path, owner, group, mode, sudo }: EnsureDirOptions): Promise<EnsureResult> {
    return run.step(`dir ${path}`, async () => {
      const probe = await h.read(["stat", "-c", "%F\t%U\t%G\t%a", "--", path], { sudo, check: false });
      const exists = probe.code === 0;
      if (exists) {
        const [fileType, curOwner, curGroup, curMode] = probe.stdout.trim().split("\t");
        if (fileType !== "directory") throw new Error(`${path} exists and is not a directory (${fileType})`);
        const normMode = mode?.replace(/^0+/, "") || (mode === undefined ? undefined : "0");
        if ((!owner || curOwner === owner) && (!group || curGroup === group) && (!mode || curMode === normMode)) {
          return unchanged(`${path} up to date`);
        }
      }
      if (run.dryRun) return planned(`${exists ? "update" : "create"} dir ${path}`);
      if (!exists) await h.exec(["mkdir", "-p", "--", path], { sudo });
      if (owner || group) await h.exec(["chown", `${owner ?? ""}:${group ?? ""}`, "--", path], { sudo });
      if (mode) await h.exec(["chmod", mode, "--", path], { sudo });
      return changed(`${exists ? "updated" : "created"} dir ${path}`);
    });
  },
}));
