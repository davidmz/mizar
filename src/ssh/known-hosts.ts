import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { HostKeyError } from "../errors.ts";

export type KnownHostEntry = {
  hosts: string[];
  keyType: string;
  key: string;
  marker?: string;
};

export function computeFingerprint(key: Uint8Array): string {
  return `SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;
}

export function matchesHostPattern(pattern: string, host: string, port: number): boolean {
  return pattern.split(",").some((entry) => {
    if (entry.startsWith("@")) return false;
    if (entry.startsWith("|1|")) {
      const [, version, salt, digest] = entry.split("|");
      if (version !== "1" || !salt || !digest) return false;
      try {
        const expected = Buffer.from(digest, "base64");
        const actual = createHmac("sha1", Buffer.from(salt, "base64"))
          .update(port === 22 ? host : `[${host}]:${port}`)
          .digest();
        return expected.length === actual.length && timingSafeEqual(expected, actual);
      } catch {
        return false;
      }
    }
    if (entry.startsWith("[")) return entry === `[${host}]:${port}`;
    return port === 22 && entry === host;
  });
}

export function parseKnownHosts(content: string): KnownHostEntry[] {
  const entries: KnownHostEntry[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const fields = line.split(/\s+/);
    let marker: string | undefined;
    if (fields[0]?.startsWith("@")) marker = fields.shift();
    if (fields.length < 3) continue;
    const [hosts, keyType, key] = fields;
    if (!hosts || !keyType || !key) continue;
    entries.push({ hosts: hosts.split(","), keyType, key, ...(marker ? { marker } : {}) });
  }
  return entries;
}

export function verifyHostKey(params: {
  host: string;
  port: number;
  key: Uint8Array;
  expectedHostKey?: string;
  knownHostsPath?: string;
}): { ok: true; fingerprint: string } | { ok: false; error: HostKeyError } {
  const fingerprint = computeFingerprint(params.key);
  const normalize = (value: string) => value.replace(/=+$/, "");
  if (params.expectedHostKey !== undefined) {
    return normalize(params.expectedHostKey) === normalize(fingerprint)
      ? { ok: true, fingerprint }
      : { ok: false, error: new HostKeyError({ host: params.host, fingerprint, reason: "mismatch" }) };
  }
  let content = "";
  try {
    content = readFileSync(params.knownHostsPath ?? join(homedir(), ".ssh", "known_hosts"), "utf8");
  } catch {
    return { ok: false, error: new HostKeyError({ host: params.host, fingerprint, reason: "unknown" }) };
  }
  const entries = parseKnownHosts(content).filter((entry) =>
    !entry.marker && entry.hosts.some((pattern) => matchesHostPattern(pattern, params.host, params.port)),
  );
  if (!entries.length) return { ok: false, error: new HostKeyError({ host: params.host, fingerprint, reason: "unknown" }) };
  const keyMatches = entries.some((entry) => {
    try {
      return computeFingerprint(Buffer.from(entry.key, "base64")) === fingerprint;
    } catch {
      return false;
    }
  });
  return keyMatches
    ? { ok: true, fingerprint }
    : { ok: false, error: new HostKeyError({ host: params.host, fingerprint, reason: "mismatch" }) };
}
