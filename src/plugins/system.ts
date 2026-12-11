import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { ConfigError, HostTimeoutError } from "../errors.ts";
import { detectLanguage } from "../i18n.ts";
import { plugin } from "../plugin.ts";
import { isTransientSshError } from "../ssh/client.ts";
import { changed, planned, unchanged } from "../types.ts";
import type { EnsureResult, Language, RebootOptions } from "../types.ts";

const DEFAULT_TIMEOUT = 300_000;
const DEFAULT_INTERVAL = 3_000;
const DEFAULT_DELAY = 3_000;
const BOOT_ID = ["cat", "/proc/sys/kernel/random/boot_id"] as const;
const REBOOT_REQUIRED = "/var/run/reboot-required";

const messages = {
  en: {
    noReboot: "reboot not required",
    required: "reboot required",
    planned: "reboot",
    rebooting: "rebooting",
    waiting: "waiting for the system to reboot",
    changed: "rebooted",
  },
  ru: {
    noReboot: "перезагрузка не требуется",
    required: "требуется перезагрузка",
    planned: "перезагрузка",
    rebooting: "выполняется перезагрузка",
    waiting: "ожидание перезагрузки системы",
    changed: "перезагрузка выполнена",
  },
};

export const createSystemPlugin = (lang: Language = detectLanguage()) => plugin((h, run) => ({
  async reboot(opts: RebootOptions = {}): Promise<EnsureResult> {
    return run.step("reboot", async () => {
      const text = messages[lang];
      const timeout = opts.timeout ?? DEFAULT_TIMEOUT;
      const interval = opts.interval ?? DEFAULT_INTERVAL;
      const delayMs = opts.delay ?? DEFAULT_DELAY;
      if (!Number.isFinite(timeout) || timeout <= 0) throw new ConfigError("Reboot timeout must be a finite positive number");
      if (!Number.isFinite(interval) || interval <= 0) throw new ConfigError("Reboot interval must be a finite positive number");
      if (!Number.isFinite(delayMs) || delayMs < 0) throw new ConfigError("Reboot delay must be a finite nonnegative number");
      const deadline = performance.now() + timeout;
      const remaining = () => {
        const value = deadline - performance.now();
        if (value <= 0) throw new HostTimeoutError(h.name, timeout);
        return value;
      };
      if (opts.ifRequired) {
        const required = await h.read(["test", "-e", REBOOT_REQUIRED], {
          sudo: opts.sudo,
          check: false,
          timeout: remaining(),
        });
        if (required.code === 1) run.log(text.noReboot);
        else if (required.code === 0) run.log(text.required);
        remaining();
        if (required.code === 1) return unchanged(text.noReboot);
        if (required.code !== 0) throw new Error(`Could not check ${REBOOT_REQUIRED}: ${required.stderr}`);
      }
      if (run.dryRun) return planned(text.planned);

      const readBootId = async () => {
        const result = await h.read(BOOT_ID, { timeout: remaining() });
        remaining();
        if (result.code !== 0) throw new Error(`Could not read system boot ID: ${result.stderr}`);
        const bootId = result.stdout.trim();
        if (!bootId) throw new Error("System returned an empty boot ID");
        return bootId;
      };

      const oldBootId = await readBootId();
      run.log(text.rebooting);
      try {
        await h.exec(["systemctl", "reboot"], { sudo: opts.sudo, timeout: remaining() });
      } catch (error) {
        if (!isTransientSshError(error)) throw error;
      }
      run.log(text.waiting);

      await delay(Math.min(delayMs, remaining()));
      while (true) {
        try {
          await h.reconnect({ timeout: remaining(), interval: Math.min(interval, remaining()) });
          if (await readBootId() !== oldBootId) return changed(text.changed);
        } catch (error) {
          if (!isTransientSshError(error)) throw error;
        }
        await delay(Math.min(interval, remaining()));
      }
    });
  },
}));
