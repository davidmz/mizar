import { ConfigError } from "../errors.ts";
import { plugin } from "../plugin.ts";
import { changed, planned, unchanged } from "../types.ts";
import type { EnsureAptRepoOptions, EnsurePackagesOptions, EnsureResult } from "../types.ts";

function validateRepoName(name: string): void {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new ConfigError(`Invalid apt repository name: ${name}`);
}

function repoSource(source: string, keyPath: string): string {
  const line = source.trim();
  if (!/^deb(-src)?\s/.test(line)) return `deb [signed-by=${keyPath}] ${line}\n`;
  if (line.includes("signed-by=")) return `${line}\n`;
  const match = /^(deb(?:-src)?)\s+(\[[^\]]*\])\s*(.*)$/.exec(line);
  return match
    ? `${match[1]} [${match[2]!.slice(1, -1)} signed-by=${keyPath}] ${match[3]}\n`
    : `${line.replace(/^(deb(?:-src)?)\s+/, `$1 [signed-by=${keyPath}] `)}\n`;
}

export const aptPlugin = plugin((h, run) => {
  let updated = false;

  const aptUpdate = async (sudo?: boolean): Promise<void> => {
    await h.exec(["apt-get", "update", "-o", "DPkg::Lock::Timeout=120"], {
      sudo,
      env: { DEBIAN_FRONTEND: "noninteractive" },
    });
    updated = true;
  };

  return {
    async ensureAptRepo({ name, key, source, sudo }: EnsureAptRepoOptions): Promise<EnsureResult> {
      return run.step(`apt repo ${name}`, async () => {
        validateRepoName(name);
        const keyPath = `/etc/apt/keyrings/${name}.asc`;
        const listPath = `/etc/apt/sources.list.d/${name}.list`;
        const expectedList = repoSource(source, keyPath);
        const keyState = await h.read(["test", "-s", keyPath], { sudo, check: false });
        const listState = await h.read(["cat", "--", listPath], { sudo, check: false });
        if (keyState.code === 0 && listState.code === 0 && listState.stdout === expectedList) {
          return unchanged(`apt repo ${name} up to date`);
        }
        if (run.dryRun) return planned(`configure apt repo ${name}`);

        await h.exec(["install", "-d", "-m", "0755", "/etc/apt/keyrings"], { sudo });
        if (keyState.code !== 0) {
          const content = /^https?:\/\//.test(key)
            ? await (async () => {
              const response = await fetch(key);
              if (!response.ok) throw new Error(`Failed to fetch apt repository key: ${response.status} ${response.statusText}`);
              return new Uint8Array(await response.arrayBuffer());
            })()
            : key;
          await h.upload({ content }, keyPath, { mode: "644", sudo });
        }
        await h.upload({ content: expectedList }, listPath, { mode: "644", sudo });
        await aptUpdate(sudo);
        return changed(`configured apt repo ${name}`);
      });
    },

    async ensurePackages(names: readonly string[], opts?: EnsurePackagesOptions): Promise<EnsureResult> {
      return run.step(`packages ${names.join(", ")}`, async () => {
        if (names.length === 0) return unchanged("no packages requested");
        const uniqueNames = [...new Set(names)];
        const result = await h.read(
          ["dpkg-query", "-W", "-f=${Package}\t${Status}\n", "--", ...uniqueNames],
          { sudo: opts?.sudo, check: false },
        );
        const installed = new Set(
          result.stdout.split("\n")
            .filter((line) => line.slice(line.indexOf("\t") + 1) === "install ok installed")
            .map((line) => line.slice(0, line.indexOf("\t"))),
        );
        const missing = uniqueNames.filter((pkg) => !installed.has(pkg));
        if (missing.length === 0) return unchanged("all packages installed");
        if (run.dryRun) return planned(`install ${missing.join(", ")}`);
        if (!updated) await aptUpdate(opts?.sudo);
        await h.exec(["apt-get", "install", "-y", "-o", "DPkg::Lock::Timeout=120", "--", ...missing], {
          sudo: opts?.sudo,
          env: { DEBIAN_FRONTEND: "noninteractive" },
        });
        return changed(`installed ${missing.join(", ")}`);
      });
    },
  };
});
