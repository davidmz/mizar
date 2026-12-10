import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { VaultError } from "./errors.ts";
import { detectLanguage, t } from "./i18n.ts";
import { promptHidden } from "./prompt.ts";
import type { CliContext, Language, VaultReadOptions } from "./types.ts";
import { CLI_CONTEXT_SYMBOL } from "./types.ts";

export const VAULT_HEADER = "$MIZAR_VAULT;1;AES256GCM";
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 } as const;
const MIN_REDACT_LENGTH = 4;

const registeredSecrets = new Set<string>();
let cachedPassword: string | undefined;

function getCliContext(): CliContext | undefined {
  return (globalThis as Record<PropertyKey, unknown>)[CLI_CONTEXT_SYMBOL] as CliContext | undefined;
}

export function registerSecretValue(value: string): void {
  if (value.length >= MIN_REDACT_LENGTH) {
    registeredSecrets.add(value);
  }
}

export function registerSecretsRecord(value: unknown): void {
  if (typeof value === "string") {
    registerSecretValue(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) registerSecretsRecord(item);
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const entry of Object.values(value)) registerSecretsRecord(entry);
  }
}

export function redactSecrets(text: string, extra?: Iterable<string>): string {
  const values = new Set<string>(registeredSecrets);
  if (extra) {
    for (const item of extra) {
      if (item.length >= MIN_REDACT_LENGTH) values.add(item);
    }
  }
  if (values.size === 0) return text;
  const sorted = [...values].sort((a, b) => b.length - a.length);
  let output = text;
  for (const secret of sorted) {
    if (output.includes(secret)) {
      output = output.replaceAll(secret, "***");
    }
  }
  return output;
}

export function clearVaultState(): void {
  registeredSecrets.clear();
  cachedPassword = undefined;
}

export function isVaultContent(data: string | Uint8Array): boolean {
  const text = typeof data === "string" ? data : Buffer.from(data).toString("utf8");
  const firstLine = text.replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0]?.trim();
  return firstLine === VAULT_HEADER;
}

export function encryptVault(plaintext: string | Uint8Array, password: string): string {
  if (password.length === 0) {
    throw new VaultError("Vault password cannot be empty");
  }
  const input = typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : Buffer.from(plaintext);
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = scryptSync(password, salt, KEY_BYTES, SCRYPT_OPTIONS);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(VAULT_HEADER, "utf8"));
  const encrypted = Buffer.concat([cipher.update(input), cipher.final()]);
  const tag = cipher.getAuthTag();
  const payload = Buffer.concat([salt, iv, tag, encrypted]).toString("base64");
  const wrapped = payload.match(/.{1,80}/g)?.join("\n") ?? "";
  return `${VAULT_HEADER}\n${wrapped}\n`;
}

export function decryptVault(ciphertext: string | Uint8Array, password: string): Uint8Array {
  if (password.length === 0) {
    throw new VaultError("Vault password cannot be empty");
  }
  const text = (typeof ciphertext === "string" ? ciphertext : Buffer.from(ciphertext).toString("utf8"))
    .replace(/^\uFEFF/, "");
  const newline = text.indexOf("\n");
  const header = (newline === -1 ? text : text.slice(0, newline)).trim();
  if (header !== VAULT_HEADER) {
    throw new VaultError("Input is not a valid Mizar vault file");
  }
  const body = (newline === -1 ? "" : text.slice(newline + 1)).replace(/\s+/g, "");
  const raw = Buffer.from(body, "base64");
  const minLength = SALT_BYTES + IV_BYTES + TAG_BYTES;
  if (raw.length < minLength) {
    throw new VaultError("Corrupted Mizar vault payload");
  }
  const salt = raw.subarray(0, SALT_BYTES);
  const iv = raw.subarray(SALT_BYTES, SALT_BYTES + IV_BYTES);
  const tag = raw.subarray(SALT_BYTES + IV_BYTES, minLength);
  const encrypted = raw.subarray(minLength);
  const key = scryptSync(password, salt, KEY_BYTES, SCRYPT_OPTIONS);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(VAULT_HEADER, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]);
  } catch (error) {
    throw new VaultError("Failed to decrypt vault: wrong password or corrupted data", { cause: error });
  }
}

export function parseEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = (lines[i] ?? "").trim();
    if (raw.length === 0 || raw.startsWith("#")) continue;
    const line = raw.startsWith("export ") ? raw.slice(7).trimStart() : raw;
    const eq = line.indexOf("=");
    if (eq <= 0) {
      throw new VaultError(`Invalid .env entry at line ${i + 1}`);
    }
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new VaultError(`Invalid .env variable name "${key}" at line ${i + 1}`);
    }
    const rawValue = line.slice(eq + 1).trim();
    if (rawValue.startsWith("\"") && rawValue.endsWith("\"") && rawValue.length >= 2) {
      const inner = rawValue.slice(1, -1);
      result[key] = inner.replace(/\\([nrt"\\])/g, (_m, ch: string) => {
        if (ch === "n") return "\n";
        if (ch === "r") return "\r";
        if (ch === "t") return "\t";
        return ch;
      });
    } else if (rawValue.startsWith("'") && rawValue.endsWith("'") && rawValue.length >= 2) {
      result[key] = rawValue.slice(1, -1);
    } else {
      const inlineComment = rawValue.search(/\s+#/);
      result[key] = (inlineComment === -1 ? rawValue : rawValue.slice(0, inlineComment)).trim();
    }
  }
  return result;
}

export function parseSecretsContent(content: string, filePath?: string): Record<string, string> {
  const trimmed = content.replace(/^\uFEFF/, "").trim();
  const isJson = filePath?.toLowerCase().endsWith(".json") || trimmed.startsWith("{");
  if (!isJson) {
    return parseEnv(content);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new VaultError(`Invalid JSON secrets${filePath ? ` in "${filePath}"` : ""}`, { cause: error });
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new VaultError(`JSON secrets${filePath ? ` in "${filePath}"` : ""} must be a flat object`);
  }
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(parsed)) {
    if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
      out[key] = String(val);
    } else {
      throw new VaultError(`Secret "${key}" must be a string, number, or boolean`);
    }
  }
  return out;
}

export async function resolveVaultPassword(
  opts: VaultReadOptions & {
    confirm?: boolean;
    lang?: Language;
    promptPassword?: (prompt: string) => Promise<string>;
    env?: Record<string, string | undefined>;
  } = {},
): Promise<string> {
  if (opts.password !== undefined) {
    if (opts.password.length === 0) throw new VaultError("Vault password cannot be empty");
    return opts.password;
  }
  const cli = getCliContext();
  const lang = opts.lang ?? cli?.lang ?? detectLanguage(undefined, opts.env);
  const keyFile = opts.keyFile ?? cli?.vaultKeyFile;
  if (keyFile !== undefined) {
    let raw: string;
    try {
      raw = await readFile(resolve(keyFile), "utf8");
    } catch (error) {
      throw new VaultError(`Failed to read vault key file "${keyFile}"`, { cause: error });
    }
    const password = raw.replace(/\r?\n$/, "");
    if (password.length === 0) throw new VaultError(t(lang, "cli.vaultEmptyPass"));
    return password;
  }
  if (!opts.confirm && cli?.vaultPassword !== undefined) {
    return cli.vaultPassword;
  }
  const envPass = (opts.env ?? process.env).MIZAR_VAULT_PASSWORD;
  if (envPass !== undefined && envPass.length > 0) {
    return envPass;
  }
  if (!opts.confirm && cachedPassword !== undefined) {
    return cachedPassword;
  }
  const promptFn = opts.promptPassword ?? cli?.promptPassword ?? promptHidden;
  const password = await promptFn(t(lang, "cli.vaultPassPrompt"));
  if (password.length === 0) {
    throw new VaultError(t(lang, "cli.vaultEmptyPass"));
  }
  if (opts.confirm) {
    const confirm = await promptFn(t(lang, "cli.vaultPassConfirm"));
    if (confirm !== password) {
      throw new VaultError(t(lang, "cli.vaultPassMismatch"));
    }
  }
  if (cli) {
    cli.vaultPassword = password;
  } else {
    cachedPassword = password;
  }
  return password;
}

async function readVaultBytes(filePath: string, opts?: VaultReadOptions): Promise<Uint8Array> {
  let raw: string;
  try {
    raw = await readFile(resolve(filePath), "utf8");
  } catch (error) {
    throw new VaultError(`Failed to read vault file "${filePath}"`, { cause: error });
  }
  const password = await resolveVaultPassword(opts);
  return decryptVault(raw, password);
}

export const vault = {
  isEncrypted: isVaultContent,
  encrypt: encryptVault,
  decrypt: decryptVault,
  async readBytes(filePath: string, opts?: VaultReadOptions): Promise<Uint8Array> {
    return readVaultBytes(filePath, opts);
  },
  async read(filePath: string, opts?: VaultReadOptions): Promise<string> {
    const bytes = await readVaultBytes(filePath, opts);
    return Buffer.from(bytes).toString("utf8");
  },
  async env(filePath: string, opts?: VaultReadOptions): Promise<Record<string, string>> {
    const text = await vault.read(filePath, opts);
    const parsed = parseEnv(text);
    registerSecretsRecord(parsed);
    return parsed;
  },
  async json<T = Record<string, unknown>>(filePath: string, opts?: VaultReadOptions): Promise<T> {
    const text = await vault.read(filePath, opts);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new VaultError(`Invalid JSON in vault file "${filePath}"`, { cause: error });
    }
    registerSecretsRecord(parsed);
    return parsed as T;
  },
};
