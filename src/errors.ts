export class MizarError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class CommandError extends MizarError {
  readonly command: string;
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly duration: number;

  constructor(params: {
    command: string;
    code: number;
    stdout: string;
    stderr: string;
    duration: number;
    message?: string;
  }) {
    const detail = params.stderr.trim() || params.stdout.trim();
    const defaultMsg = detail
      ? `Command failed with exit code ${params.code}: ${params.command}\n${detail}`
      : `Command failed with exit code ${params.code}: ${params.command}`;
    super(params.message ?? defaultMsg);
    this.command = params.command;
    this.code = params.code;
    this.stdout = params.stdout;
    this.stderr = params.stderr;
    this.duration = params.duration;
  }
}

export class RollbackError extends MizarError {
  readonly errors: unknown[];

  constructor(cause: unknown, errors: unknown[], message?: string) {
    const causeMsg = cause instanceof Error ? cause.message : String(cause);
    super(
      message ?? `Rollback failed with ${errors.length} error(s) after: ${causeMsg}`,
      { cause },
    );
    this.errors = errors;
  }
}

export class HostKeyError extends MizarError {
  readonly host: string;
  readonly fingerprint: string;
  readonly reason: "unknown" | "mismatch";

  constructor(params: {
    host: string;
    fingerprint: string;
    reason: "unknown" | "mismatch";
    message?: string;
  }) {
    const defaultMsg =
      params.reason === "mismatch"
        ? `Host key mismatch for ${params.host} (received ${params.fingerprint})`
        : `Unknown host key for ${params.host} (fingerprint ${params.fingerprint}). Add it to ~/.ssh/known_hosts or pass --host-key.`;
    super(params.message ?? defaultMsg);
    this.host = params.host;
    this.fingerprint = params.fingerprint;
    this.reason = params.reason;
  }
}

export class PluginConflictError extends MizarError {
  readonly methodName: string;

  constructor(methodName: string) {
    super(`Plugin method conflict: "${methodName}" is already defined on Host`);
    this.methodName = methodName;
  }
}

export class NestedAttemptError extends MizarError {
  constructor() {
    super("Nested run.attempt() calls are not allowed");
  }
}

export class HostTimeoutError extends MizarError {
  readonly host: string;
  readonly timeout: number;

  constructor(host: string, timeout: number) {
    super(`Host ${host} timed out after ${timeout}ms`);
    this.host = host;
    this.timeout = timeout;
  }
}

export class ConfigError extends MizarError {
  constructor(message: string) {
    super(message);
  }
}

export class VaultError extends MizarError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}
