export type Language = "en" | "ru";

export type EnsureStatus = "unchanged" | "planned" | "changed";

export type StepStatus = EnsureStatus | "failed";

export type EnsureResult = {
  status: EnsureStatus;
  message: string;
};

export function unchanged(message: string): EnsureResult {
  return { status: "unchanged", message };
}

export function planned(message: string): EnsureResult {
  return { status: "planned", message };
}

export function changed(message: string): EnsureResult {
  return { status: "changed", message };
}

export type Command = string | readonly string[];

export type CommandOptions = {
  cwd?: string;
  env?: Record<string, string>;
  sudo?: boolean;
  timeout?: number;
  stdin?: string | Uint8Array;
  check?: boolean;
};

export type ReadResult = {
  code: number;
  stdout: string;
  stderr: string;
  duration: number;
};

export type ExecResult =
  | ({ status: "changed" } & ReadResult)
  | { status: "planned" };

export type UploadSource =
  | { src: string; content?: never }
  | { content: string | Uint8Array; src?: never };

export type UploadOptions = {
  owner?: string;
  group?: string;
  mode?: string;
  sudo?: boolean;
};

export type EnsureFileOptions = UploadSource & {
  path: string;
  owner?: string;
  group?: string;
  mode?: string;
  ifMissing?: boolean;
  sudo?: boolean;
};

export type OsInfo = {
  id: string;
  codename: string;
  version: string;
};

export type EnsureLineOptions = {
  path: string;
  line: string;
  sudo?: boolean;
};

export type EnsureDirOptions = {
  path: string;
  owner?: string;
  group?: string;
  mode?: string;
  sudo?: boolean;
};

export type EnsureSymlinkOptions = {
  path: string;
  target: string;
  sudo?: boolean;
};

export type EnsureAbsentOptions = {
  path: string;
  sudo?: boolean;
};

export type UploadDirOptions = {
  src: string;
  dest: string;
  owner?: string;
  group?: string;
  mode?: string;
  dirMode?: string;
  delete?: boolean;
  sudo?: boolean;
};

export type EnsureAptRepoOptions = {
  name: string;
  key: string;
  source: string;
  sudo?: boolean;
};

export type EnsurePackagesOptions = {
  sudo?: boolean;
};

export type EnsureServiceOptions = {
  running?: boolean;
  enabled?: boolean;
  sudo?: boolean;
};

export type UpdateServiceOptions = {
  prepare: () => Promise<unknown>;
  ready?: () => Promise<unknown>;
  enabled?: boolean;
  sudo?: boolean;
};

export type EnsureUserOptions = {
  name: string;
  groups?: readonly string[];
  shell?: string;
  sudo?: boolean;
};

export type EnsureAuthorizedKeyOptions = {
  user: string;
  key: string;
  sudo?: boolean;
};

export type ReconnectOptions = {
  timeout?: number;
  interval?: number;
};

export type RebootOptions = {
  ifRequired?: boolean;
  sudo?: boolean;
  timeout?: number;
  interval?: number;
  delay?: number;
};

export type WaitForHttpOptions = {
  url: string;
  status?: number;
  timeout?: number;
};

export type HostConfig = {
  host: string;
  user: string;
  port?: number;
  name?: string;
  hostKey?: string;
  privateKey?: string | Uint8Array;
  passphrase?: string;
  password?: string;
  sudoPassword?: string;
};

export type HostSpec = string | HostConfig;

export type BaseHost = {
  readonly name: string;
  read(cmd: Command, opts?: CommandOptions): Promise<ReadResult>;
  exec(cmd: Command, opts?: CommandOptions): Promise<ExecResult>;
  upload(source: UploadSource, dest: string, opts?: UploadOptions): Promise<void>;
  reconnect(opts?: ReconnectOptions): Promise<void>;
};

export type BuiltinPluginMethods = {
  os(): Promise<OsInfo>;
  reboot(opts?: RebootOptions): Promise<EnsureResult>;
  waitForHttp(opts: WaitForHttpOptions): Promise<EnsureResult>;
  ensureFile(opts: EnsureFileOptions): Promise<EnsureResult>;
  ensureLine(opts: EnsureLineOptions): Promise<EnsureResult>;
  ensureDir(opts: EnsureDirOptions): Promise<EnsureResult>;
  ensureSymlink(opts: EnsureSymlinkOptions): Promise<EnsureResult>;
  ensureAbsent(opts: EnsureAbsentOptions): Promise<EnsureResult>;
  uploadDir(opts: UploadDirOptions): Promise<EnsureResult>;
  ensureAptRepo(opts: EnsureAptRepoOptions): Promise<EnsureResult>;
  ensurePackages(names: readonly string[], opts?: EnsurePackagesOptions): Promise<EnsureResult>;
  ensureService(name: string, opts: EnsureServiceOptions): Promise<EnsureResult>;
  updateService(name: string, opts: UpdateServiceOptions): Promise<EnsureResult>;
  ensureUser(opts: EnsureUserOptions): Promise<EnsureResult>;
  ensureAuthorizedKey(opts: EnsureAuthorizedKeyOptions): Promise<EnsureResult>;
};

export type Host = BaseHost & BuiltinPluginMethods;

export type VaultReadOptions = {
  password?: string;
  keyFile?: string;
};

export type Run = {
  readonly dryRun: boolean;
  readonly inAttempt: boolean;
  readonly args: readonly string[];
  readonly secrets: Readonly<Record<string, string>>;
  secret(name: string): string;
  step<T>(name: string, fn: () => Promise<T>): Promise<T>;
  sudo<T>(fn: () => Promise<T>): Promise<T>;
  attempt<T>(body: () => Promise<T>, restore?: () => Promise<unknown>): Promise<T>;
  onUndo(undo: () => Promise<unknown>, cleanup?: () => Promise<unknown>): void;
  log(message: string): void;
};

export type PluginMethods = Record<string, (...args: never[]) => unknown>;

export type Plugin<M extends PluginMethods = PluginMethods> = {
  readonly kind: "mizar.plugin";
  readonly make: (h: Host, run: Run) => M;
};

type PluginMethodsOf<P> = P extends Plugin<infer M> ? M : never;

type UnionToIntersection<U> = (
  U extends unknown ? (k: U) => void : never
) extends (k: infer I) => void
  ? I
  : never;

export type MergePlugins<P extends readonly Plugin[]> = P extends readonly []
  ? Record<never, never>
  : UnionToIntersection<PluginMethodsOf<P[number]>>;

export type HostWith<P extends Plugin | readonly Plugin[]> = P extends readonly Plugin[]
  ? Host & MergePlugins<P>
  : Host & PluginMethodsOf<P>;

export type ScenarioOptions<P extends readonly Plugin[] = []> = {
  hosts?: HostSpec[];
  dryRun?: boolean;
  concurrency?: number;
  timeout?: number;
  failFast?: boolean;
  plugins?: P;
  lang?: Language;
  secrets?: Record<string, string>;
  args?: readonly string[];
  progress?: boolean | ((line: string) => void);
};

export type StepReport = {
  name: string;
  status: StepStatus;
  message?: string;
  duration: number;
  error?: unknown;
  steps: StepReport[];
};

export type RollbackReport = {
  step: string;
  ok: boolean;
  error?: unknown;
};

export type HostReport = {
  host: string;
  status: StepStatus;
  duration: number;
  steps: StepReport[];
  rollbacks: RollbackReport[];
  warnings: string[];
  error?: unknown;
};

export type Report = {
  dryRun: boolean;
  ok: boolean;
  duration: number;
  hosts: HostReport[];
};

export type CliContext = {
  hosts: HostConfig[];
  dryRun: boolean;
  lang: Language;
  reports: Report[];
  output?: (text: string) => void;
  secrets?: Record<string, string>;
  args?: readonly string[];
  concurrency?: number;
  failFast?: boolean;
  timeout?: number;
  vaultKeyFile?: string;
  vaultPassword?: string;
  promptPassword?: (prompt: string) => Promise<string>;
  keyPassphrases?: Map<string, string>;
};

export const CLI_CONTEXT_SYMBOL = Symbol.for("mizar.cli");
