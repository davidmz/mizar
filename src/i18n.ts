import type { Language, StepStatus } from "./types.ts";

export function detectLanguage(
  explicit?: string,
  env: Record<string, string | undefined> = process.env,
): Language {
  const raw = explicit ?? env.LC_ALL ?? env.LANG ?? "en";
  const normalized = raw.trim().toLowerCase();
  if (normalized === "ru" || normalized.startsWith("ru_") || normalized.startsWith("ru-")) {
    return "ru";
  }
  return "en";
}

const MESSAGES = {
  en: {
    "mode.apply": "apply",
    "mode.dryRun": "dry-run",
    "status.unchanged": "unchanged",
    "status.planned": "planned",
    "status.changed": "changed",
    "status.failed": "failed",
    "report.header": "Mizar report ({mode}, {duration})",
    "report.hostHeader": "Host {host}: {status} ({duration})",
    "progress.hostStart": "Starting scenario",
    "report.rollbackSucceeded": "Rollback succeeded:",
    "report.rollbackFailedTitle": "Rollback failed:",
    "report.rollbackOk": "rolled back {step}",
    "report.rollbackFailed": "rollback failed for {step}: {error}",
    "report.warnings": "Warnings:",
    "report.error": "Error: {error}",
    "report.summary": "Summary: {ok}/{total} hosts ok ({duration})",
    "cli.usage": [
      "Usage:",
      "  mizar <script.ts> [hosts...|@file...] [options] [-- <script-args...>]",
      "  mizar exec [hosts...|@file...] [options] -- <command...>",
      "  mizar vault <encrypt|decrypt|view|edit> <file> [-o <out>] [--vault-key <file>]",
      "  mizar types [dir]",
      "",
      "Options:",
      "  -H, --hosts <path>           File with target hosts, one per line (repeatable; or pass @path)",
      "  --secrets <path>             Encrypted .env or .json secrets file (repeatable)",
      "  --vault-key <path>           File containing the vault password",
      "  -i, --identity <path>        SSH private key file",
      "  --host-key <host=SHA256:...> Expected server host key fingerprint (repeatable)",
      "  -c, --concurrency <n>        Max hosts processed in parallel (default 5)",
      "  --fail-fast                  Stop launching new hosts after the first failure",
      "  --timeout <ms>               Per-host execution timeout in milliseconds",
      "  --sudo                       Run exec command via sudo -n",
      "  --cwd <dir>                  Working directory for exec command",
      "  --dry                        Dry-run mode (no remote changes)",
      "  --ask-pass                   Prompt for SSH password",
      "  --lang <en|ru>               Output language",
      "  -h, --help                   Show this help",
    ].join("\n"),
    "cli.askPassPrompt": "SSH password: ",
    "cli.sshKeyPassphrasePrompt": "Passphrase for SSH key \"{key}\": ",
    "cli.missingScript": "Missing script path.",
    "cli.missingHosts": "No target hosts specified.",
    "cli.hostsFileReadError": "Failed to read hosts file \"{path}\": {error}",
    "cli.invalidHostInFile": "Invalid host in \"{path}\" at line {line}: {error}",
    "cli.invalidHostKey": "Invalid --host-key format \"{value}\". Expected <host=SHA256:...>.",
    "cli.invalidLang": "Unsupported language \"{value}\". Expected \"en\" or \"ru\".",
    "cli.invalidConcurrency": "Invalid --concurrency value \"{value}\". Expected a positive integer.",
    "cli.invalidTimeout": "Invalid --timeout value \"{value}\". Expected a positive integer (ms).",
    "cli.execMissingCommand": "Missing remote command for exec. Pass it after \"--\".",
    "exec.hostOk": "=== {host} (ok, {duration}) ===",
    "exec.hostExit": "=== {host} (exit {code}, {duration}) ===",
    "exec.hostError": "=== {host} (error, {duration}) ===",
    "cli.typesSkipped": "Local node_modules/@davidmz/mizar found at {path}; skipping mizar.d.ts generation.",
    "cli.typesWritten": "Wrote {path}",
    "cli.vaultPassPrompt": "Vault password: ",
    "cli.vaultPassConfirm": "Confirm vault password: ",
    "cli.vaultPassMismatch": "Vault passwords do not match.",
    "cli.vaultEmptyPass": "Vault password cannot be empty.",
    "cli.vaultEncrypted": "Encrypted {path}",
    "cli.vaultDecrypted": "Decrypted {path}",
    "cli.vaultUpdated": "Updated {path}",
    "cli.vaultMissingFile": "Missing target file path for vault command.",
    "cli.vaultUnknownSubcommand": "Unknown vault subcommand \"{value}\". Expected encrypt, decrypt, view, or edit.",
    "cli.typesMissingBundle": "Bundled mizar.d.ts not found at {path}. Run build first.",
  },
  ru: {
    "mode.apply": "применение",
    "mode.dryRun": "dry-run",
    "status.unchanged": "без изменений",
    "status.planned": "запланировано",
    "status.changed": "изменено",
    "status.failed": "ошибка",
    "report.header": "Отчёт Mizar ({mode}, {duration})",
    "report.hostHeader": "Хост {host}: {status} ({duration})",
    "progress.hostStart": "Запускаю сценарий",
    "report.rollbackSucceeded": "Откат выполнен успешно:",
    "report.rollbackFailedTitle": "Ошибка отката:",
    "report.rollbackOk": "откачен шаг {step}",
    "report.rollbackFailed": "ошибка отката шага {step}: {error}",
    "report.warnings": "Предупреждения:",
    "report.error": "Ошибка: {error}",
    "report.summary": "Итого: {ok}/{total} хостов успешно ({duration})",
    "cli.usage": [
      "Использование:",
      "  mizar <script.ts> [hosts...|@file...] [options] [-- <script-args...>]",
      "  mizar exec [hosts...|@file...] [options] -- <command...>",
      "  mizar vault <encrypt|decrypt|view|edit> <file> [-o <out>] [--vault-key <file>]",
      "  mizar types [dir]",
      "",
      "Опции:",
      "  -H, --hosts <path>           Файл со списком хостов, по одному в строке (можно повторять; или @path)",
      "  --secrets <path>             Зашифрованный файл секретов (.env или .json, можно повторять)",
      "  --vault-key <path>           Файл с паролем от vault",
      "  -i, --identity <path>        Файл приватного ключа SSH",
      "  --host-key <host=SHA256:...> Ожидаемый отпечаток ключа сервера (можно повторять)",
      "  -c, --concurrency <n>        Максимум параллельных хостов (по умолчанию 5)",
      "  --fail-fast                  Не запускать новые хосты после первой ошибки",
      "  --timeout <ms>               Таймаут выполнения на хост в миллисекундах",
      "  --sudo                       Выполнить команду exec через sudo -n",
      "  --cwd <dir>                  Рабочая директория для команды exec",
      "  --dry                        Режим dry-run (без изменений на сервере)",
      "  --ask-pass                   Запросить пароль SSH",
      "  --lang <en|ru>               Язык вывода",
      "  -h, --help                   Показать справку",
    ].join("\n"),
    "cli.askPassPrompt": "Пароль SSH: ",
    "cli.sshKeyPassphrasePrompt": "Пароль для SSH-ключа \"{key}\": ",
    "cli.missingScript": "Не указан путь к сценарию.",
    "cli.missingHosts": "Не указаны целевые хосты.",
    "cli.hostsFileReadError": "Не удалось прочитать файл хостов \"{path}\": {error}",
    "cli.invalidHostInFile": "Некорректный хост в файле \"{path}\" на строке {line}: {error}",
    "cli.invalidHostKey": "Неверный формат --host-key \"{value}\". Ожидается <host=SHA256:...>.",
    "cli.invalidLang": "Неподдерживаемый язык \"{value}\". Ожидается \"en\" или \"ru\".",
    "cli.invalidConcurrency": "Некорректное значение --concurrency \"{value}\". Ожидается положительное целое число.",
    "cli.invalidTimeout": "Некорректное значение --timeout \"{value}\". Ожидается положительное целое число (мс).",
    "cli.execMissingCommand": "Не указана команда для exec. Передайте её после \"--\".",
    "exec.hostOk": "=== {host} (ok, {duration}) ===",
    "exec.hostExit": "=== {host} (код {code}, {duration}) ===",
    "exec.hostError": "=== {host} (ошибка, {duration}) ===",
    "cli.typesSkipped": "Найден локальный node_modules/@davidmz/mizar ({path}); создание mizar.d.ts пропущено.",
    "cli.typesWritten": "Записан файл {path}",
    "cli.vaultPassPrompt": "Пароль vault: ",
    "cli.vaultPassConfirm": "Подтвердите пароль vault: ",
    "cli.vaultPassMismatch": "Пароли vault не совпадают.",
    "cli.vaultEmptyPass": "Пароль vault не может быть пустым.",
    "cli.vaultEncrypted": "Зашифрован файл {path}",
    "cli.vaultDecrypted": "Расшифрован файл {path}",
    "cli.vaultUpdated": "Обновлён файл {path}",
    "cli.vaultMissingFile": "Не указан путь к файлу для команды vault.",
    "cli.vaultUnknownSubcommand": "Неизвестная подкоманда vault \"{value}\". Ожидается encrypt, decrypt, view или edit.",
    "cli.typesMissingBundle": "Не найден собранный mizar.d.ts по пути {path}. Сначала выполните сборку.",
  },
} as const;

export type MessageKey = keyof (typeof MESSAGES)["en"];

export function t(
  lang: Language,
  key: MessageKey,
  params?: Record<string, string | number>,
): string {
  let template: string = MESSAGES[lang][key];
  if (!params) return template;
  for (const [k, v] of Object.entries(params)) {
    template = template.replaceAll(`{${k}}`, String(v));
  }
  return template;
}

export function statusLabel(lang: Language, status: StepStatus): string {
  return t(lang, `status.${status}`);
}
