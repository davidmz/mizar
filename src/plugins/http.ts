import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { CommandError, ConfigError, HostTimeoutError } from "../errors.ts";
import { plugin } from "../plugin.ts";
import { isTransientSshError } from "../ssh/client.ts";
import { planned, unchanged } from "../types.ts";
import type { EnsureResult, Language, WaitForHttpOptions } from "../types.ts";

const messages = {
  en: {
    waiting: "waiting for HTTP endpoint",
    ready: "HTTP endpoint is ready",
    planned: "wait for HTTP endpoint",
    timeout: (detail: string) => `Timed out waiting for HTTP endpoint (${detail})`,
    curl: (diagnostic: string) => `curl failed: ${diagnostic}`,
    invalidUrl: "HTTP URL must be a valid HTTP or HTTPS URL",
    invalidStatus: "HTTP status must be an integer from 100 to 599",
    invalidTimeout: "HTTP timeout must be a finite positive number",
    noResponse: "no response yet",
    noStatus: "curl returned no HTTP status",
    missingCurl: "curl is not installed on the target host (exit code 127)",
    exitCode: (code: number) => `exit code ${code}`,
    sshError: (code: string) => `SSH network error (${code})`,
    disconnected: "connection interrupted",
  },
  ru: {
    waiting: "ожидание HTTP-узла",
    ready: "HTTP-узел доступен",
    planned: "ожидание HTTP-узла",
    timeout: (detail: string) => `Истекло время ожидания HTTP-узла (${detail})`,
    curl: (diagnostic: string) => `Ошибка curl: ${diagnostic}`,
    invalidUrl: "Укажите корректный URL с протоколом HTTP или HTTPS",
    invalidStatus: "Код HTTP должен быть целым числом от 100 до 599",
    invalidTimeout: "Таймаут HTTP должен быть конечным положительным числом",
    noResponse: "ответ пока не получен",
    noStatus: "curl не вернул код HTTP",
    missingCurl: "На целевом хосте не установлен curl (код выхода 127)",
    exitCode: (code: number) => `код выхода ${code}`,
    sshError: (code: string) => `Сетевая ошибка SSH (${code})`,
    disconnected: "соединение прервано",
  },
};

const transientCurlCodes = new Set([5, 6, 7, 18, 28, 35, 52, 55, 56]);

export const createHttpPlugin = (lang: Language) => plugin((h, run) => ({
  async waitForHttp(opts: WaitForHttpOptions): Promise<EnsureResult> {
    return run.step("waitForHttp", async () => {
      const text = messages[lang];
      let url: URL;
      try {
        url = new URL(opts.url);
      } catch {
        throw new ConfigError(text.invalidUrl);
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new ConfigError(text.invalidUrl);
      }
      const status = opts.status ?? 200;
      const timeout = opts.timeout ?? 30_000;
      if (!Number.isInteger(status) || status < 100 || status > 599) {
        throw new ConfigError(text.invalidStatus);
      }
      if (!Number.isFinite(timeout) || timeout <= 0) {
        throw new ConfigError(text.invalidTimeout);
      }
      if (run.dryRun) return planned(text.planned);

      const deadline = performance.now() + timeout;
      let observation = text.noResponse;
      const timeoutError = () => new Error(text.timeout(observation));
      const remaining = () => deadline - performance.now();
      run.log(text.waiting);
      while (true) {
        const left = remaining();
        if (left <= 0) throw timeoutError();
        const maxTime = Math.min(5, left / 1000);
        const command = [
          "curl", "--disable", "--silent", "--show-error", "--output", "/dev/null",
          "--write-out", "%{http_code}", "--max-time", String(maxTime), "--noproxy", "*",
          "--globoff", "--url", opts.url,
        ];
        let result;
        try {
          result = await h.read(command, { check: false, timeout: left });
        } catch (error) {
          if (error instanceof HostTimeoutError || (error instanceof CommandError && error.code === 124)) throw timeoutError();
          if (isTransientSshError(error)) {
            const code = error && typeof error === "object" && "code" in error ? String(error.code) : text.disconnected;
            observation = text.sshError(code);
          } else {
            throw error;
          }
        }
        if (result) {
          if (result.code === 0) {
            const actual = Number(result.stdout.trim());
            observation = Number.isInteger(actual) && actual >= 100 ? `HTTP ${actual}` : text.noStatus;
            if (actual === status && remaining() > 0) return unchanged(text.ready);
          } else if (result.code === 127) {
            throw new Error(text.missingCurl);
          } else {
            const diagnostic = result.stderr.trim().replaceAll(opts.url, "<endpoint>").replaceAll(url.href, "<endpoint>");
            observation = text.curl(diagnostic || text.exitCode(result.code));
            if (!transientCurlCodes.has(result.code)) throw new Error(observation);
          }
        }
        const leftAfter = remaining();
        if (leftAfter <= 0) throw timeoutError();
        await delay(Math.min(250, leftAfter));
      }
    });
  },
}));
