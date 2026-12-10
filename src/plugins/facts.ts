import { plugin } from "../plugin.ts";
import type { OsInfo } from "../types.ts";

export function parseOsRelease(content: string): OsInfo {
  const values = new Map<string, string>();
  for (const line of content.split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1];
    const raw = match[2];
    if (key === undefined || raw === undefined) continue;
    const value = raw.startsWith('"') && raw.endsWith('"') || raw.startsWith("'") && raw.endsWith("'")
      ? raw.slice(1, -1)
      : raw;
    values.set(key, value);
  }

  const id = values.get("ID");
  if (!id) throw new Error("Could not determine OS ID from /etc/os-release");
  return {
    id,
    codename: values.get("VERSION_CODENAME") ?? values.get("UBUNTU_CODENAME") ?? "",
    version: values.get("VERSION_ID") ?? "",
  };
}

export const factsPlugin = plugin((h) => {
  let cached: Promise<OsInfo> | undefined;
  return {
    os(): Promise<OsInfo> {
      if (!cached) {
        cached = h.read(["cat", "/etc/os-release"]).then((res) => parseOsRelease(res.stdout)).catch((error: unknown) => {
          cached = undefined;
          throw error;
        });
      }
      return cached;
    },
  };
});
