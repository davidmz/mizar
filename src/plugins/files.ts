import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, posix } from "node:path";
import { ConfigError } from "../errors.ts";
import { changed, planned, unchanged } from "../types.ts";
import type {
  EnsureAbsentOptions,
  EnsureDirOptions,
  EnsureFileOptions,
  EnsureLineOptions,
  EnsureResult,
  EnsureSymlinkOptions,
  UploadDirOptions,
} from "../types.ts";
import { plugin } from "../plugin.ts";

async function walkLocalDir(rootDir: string, prefix = ""): Promise<{
  dirs: string[];
  files: Array<{ rel: string; localPath: string; hash: string }>;
}> {
  const dirs: string[] = [];
  const files: Array<{ rel: string; localPath: string; hash: string }> = [];
  const entries = await readdir(prefix ? join(rootDir, prefix) : rootDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const localPath = join(rootDir, rel);
    if (entry.isDirectory()) {
      dirs.push(rel);
      const sub = await walkLocalDir(rootDir, rel);
      dirs.push(...sub.dirs);
      files.push(...sub.files);
    } else if (entry.isFile()) {
      const data = await readFile(localPath);
      const hash = createHash("sha256").update(data).digest("hex");
      files.push({ rel, localPath, hash });
    }
  }
  return { dirs, files };
}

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
  async ensureSymlink({ path, target, sudo }: EnsureSymlinkOptions): Promise<EnsureResult> {
    return run.step(`symlink ${path}`, async () => {
      const probe = await h.read(["stat", "-c", "%F", "--", path], { sudo, check: false });
      const exists = probe.code === 0;
      let prevTarget: string | undefined;
      if (exists) {
        const fileType = probe.stdout.trim();
        if (fileType !== "symbolic link") {
          throw new Error(`${path} exists and is not a symlink (${fileType})`);
        }
        const cur = await h.read(["readlink", "--", path], { sudo });
        prevTarget = cur.stdout.replace(/\r?\n$/, "");
        if (prevTarget === target) return unchanged(`${path} -> ${target}`);
      }
      if (run.dryRun) {
        return planned(`${exists ? "update" : "create"} symlink ${path} -> ${target}`);
      }
      const setLink = async (linkTarget: string) => {
        const parent = posix.dirname(path);
        if (parent && parent !== "." && parent !== "/") {
          await h.exec(["mkdir", "-p", "--", parent], { sudo });
        }
        const tmp = `${path}.mizar-link-${randomUUID()}`;
        await h.exec(["ln", "-s", "--", linkTarget, tmp], { sudo });
        try {
          await h.exec(["mv", "-Tf", "--", tmp, path], { sudo });
        } catch (error) {
          await h.exec(["rm", "-f", "--", tmp], { sudo, check: false });
          throw error;
        }
      };
      await setLink(target);
      if (run.inAttempt) {
        run.onUndo(() =>
          prevTarget !== undefined
            ? setLink(prevTarget)
            : h.exec(["rm", "-f", "--", path], { sudo }),
        );
      }
      return changed(`${exists ? "updated" : "created"} symlink ${path} -> ${target}`);
    });
  },
  async ensureAbsent({ path, sudo }: EnsureAbsentOptions): Promise<EnsureResult> {
    return run.step(`absent ${path}`, async () => {
      const probe = await h.read(["stat", "--", path], { sudo, check: false });
      if (probe.code !== 0) return unchanged(`${path} already absent`);
      if (run.dryRun) return planned(`remove ${path}`);
      if (run.inAttempt) {
        const backup = `${path}.mizar-removed-${randomUUID()}`;
        await h.exec(["mv", "-f", "--", path, backup], { sudo });
        run.onUndo(
          () => h.exec(["mv", "-f", "--", backup, path], { sudo }),
          () => h.exec(["rm", "-rf", "--", backup], { sudo, check: false }),
        );
      } else {
        await h.exec(["rm", "-rf", "--", path], { sudo });
      }
      return changed(`removed ${path}`);
    });
  },
  async uploadDir({ src, dest, owner, group, mode, dirMode, delete: clean, sudo }: UploadDirOptions): Promise<EnsureResult> {
    return run.step(`uploadDir ${dest}`, async () => {
      let info;
      try {
        info = await stat(src);
      } catch (error) {
        throw new ConfigError(`Source directory "${src}" is not readable: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!info.isDirectory()) {
        throw new ConfigError(`Source "${src}" is not a directory`);
      }
      const { dirs, files } = await walkLocalDir(src);
      const destClean = dest.replace(/\/+$/, "") || "/";
      const prefix = destClean === "/" ? "/" : `${destClean}/`;

      const probe = await h.read(["stat", "-c", "%F", "--", destClean], { sudo, check: false });
      const destExists = probe.code === 0;
      const remoteHashes = new Map<string, string>();
      if (destExists) {
        const fileType = probe.stdout.trim();
        if (fileType !== "directory") {
          throw new Error(`${dest} exists and is not a directory (${fileType})`);
        }
        const sumRes = await h.read(["find", destClean, "-type", "f", "-exec", "sha256sum", "--", "{}", "+"], {
          sudo,
          check: false,
        });
        if (sumRes.code === 0) {
          for (const line of sumRes.stdout.split(/\r?\n/)) {
            const match = /^([0-9a-f]{64})  (.+)$/.exec(line);
            if (!match) continue;
            const [, hash, fullPath] = match;
            if (hash && fullPath && fullPath.startsWith(prefix)) {
              remoteHashes.set(fullPath.slice(prefix.length), hash);
            }
          }
        }
      }

      const toUpload = files.filter((file) => remoteHashes.get(file.rel) !== file.hash);
      const localSet = new Set(files.map((file) => file.rel));
      const toDelete = clean ? [...remoteHashes.keys()].filter((rel) => !localSet.has(rel)) : [];

      if (destExists && toUpload.length === 0 && toDelete.length === 0) {
        return unchanged(`${dest} up to date`);
      }
      const summaryParts: string[] = [];
      if (!destExists) summaryParts.push("create dir");
      if (toUpload.length > 0) summaryParts.push(`upload ${toUpload.length} file${toUpload.length === 1 ? "" : "s"}`);
      if (toDelete.length > 0) summaryParts.push(`delete ${toDelete.length} file${toDelete.length === 1 ? "" : "s"}`);
      const summary = `${summaryParts.join(", ")} in ${dest}`;
      if (run.dryRun) return planned(summary);

      const allDirs = [destClean, ...dirs.map((d) => posix.join(destClean, d))];
      await h.exec(["mkdir", "-p", "--", ...allDirs], { sudo });
      for (const file of toUpload) {
        await h.upload({ src: file.localPath }, posix.join(destClean, file.rel), { owner, group, mode, sudo });
      }
      if (toDelete.length > 0) {
        await h.exec(["rm", "-f", "--", ...toDelete.map((rel) => posix.join(destClean, rel))], { sudo });
        await h.exec(["find", destClean, "-mindepth", "1", "-type", "d", "-empty", "-delete"], { sudo, check: false });
      }
      if (owner || group) {
        await h.exec(["chown", "-R", `${owner ?? ""}:${group ?? ""}`, "--", destClean], { sudo });
      }
      if (dirMode) {
        await h.exec(["chmod", dirMode, "--", ...allDirs], { sudo });
      }
      return changed(summary);
    });
  },
}));
