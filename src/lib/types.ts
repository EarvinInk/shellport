export type SecretKind = "password" | "private_key" | "token" | "note";

export interface SecretMeta {
  id: string;
  name: string;
  kind: SecretKind;
  username?: string | null;
  notes: string;
  hasPassphrase: boolean;
  updatedAt: number;
}

export interface SecretInput {
  id?: string | null;
  name: string;
  kind: SecretKind;
  username?: string | null;
  value?: string | null;
  passphrase?: string | null;
  notes: string;
}

export interface VaultStatus {
  exists: boolean;
  unlocked: boolean;
  remembered: boolean;
}

export type AuthMethod =
  | { type: "password"; secretId?: string | null; source?: SecretSource | null }
  | { type: "vault_key"; secretId?: string | null }
  | { type: "key_file"; path: string; passphraseSecretId?: string | null; passphraseSource?: SecretSource | null }
  | { type: "agent" };

/** Where to find a secret in a password manager; never the secret itself. */
export interface SecretSource {
  kind: "keyring" | "pass" | "keepassxc" | "bitwarden" | "onepassword";
  reference: string;
  /** KeePassXC database file. */
  database?: string | null;
}

/** `localPort` is the end on this computer, `remoteHost:remotePort` the server's. */
export interface PortForward {
  id: string;
  kind: "local" | "remote" | "dynamic";
  localPort: number;
  remoteHost: string;
  remotePort: number;
  autoStart: boolean;
}

/** A running tunnel and its traffic (M4.1). */
export interface TunnelView {
  id: string;
  hostId: string;
  kind: "local" | "remote" | "dynamic" | "database";
  /** The saved forward or database it belongs to; `once-…` for one-off tunnels. */
  ownerId: string;
  name?: string | null;
  localPort: number;
  remoteHost: string;
  remotePort: number;
  uptime: number;
  up: number;
  down: number;
  open: number;
  total: number;
  error?: string | null;
}

export type Proxy =
  | { type: "socks5"; address: string; port: number; username?: string | null; passwordSecretId?: string | null }
  | { type: "command"; command: string };

export interface Algorithms {
  preset: "default" | "compatible" | "secure" | "custom";
  kex?: string[];
  hostKeys?: string[];
  ciphers?: string[];
  macs?: string[];
}

export type AlgorithmCatalog = Record<"kex" | "hostKeys" | "ciphers" | "macs", { name: string; risk: "strong" | "ok" | "weak" }[]>;

export interface KeyFileInfo {
  exists: boolean;
  tooOpen: boolean;
  /** On a FIDO2 security key. */
  hardware: boolean;
  certificate?: string | null;
}

export interface Host {
  id: string;
  name: string;
  group: string;
  hostname: string;
  port: number;
  username: string;
  auth: AuthMethod;
  jumpHostId?: string | null;
  /** Instead of a jump host. */
  proxy?: Proxy | null;
  /** Local command run before connecting. */
  preConnect?: string | null;
  certificateFile?: string | null;
  agentForward?: boolean;
  x11Forward?: boolean;
  algorithms?: Algorithms;
  dockerSocket?: string | null;
  tags: string[];
  color?: string | null;
  forwards: PortForward[];
  keepaliveSecs?: number | null;
  startupCommand?: string | null;
  /** What a terminal does when the connection drops. */
  onDisconnect?: "reconnect" | "ask" | "close";
  /** Keep each terminal's shell alive in a tmux session on the server. */
  tmuxSession?: boolean;
  /** Production server: risky actions always ask first. */
  production?: boolean;
  /** Markdown notes about this host. */
  notes?: string | null;
  /** Folders saved as favourites in the file browser. */
  favoritePaths?: string[];
  /** Watch terminal output for ZModem (rz/sz) transfers. */
  zmodem?: boolean;
  /** Suggest command names while typing. */
  suggestCommands?: boolean;
  /** Kept in sync with this `Host` entry in ~/.ssh/config. */
  sshConfigAlias?: string | null;
  /** Save terminal output to log files. */
  logTerminal?: boolean;
}

/** One reading of a server; counters grow since boot. */
export interface MonitorSample {
  uptime: number;
  hostname: string;
  os: string;
  kernel: string;
  load: number[];
  /** The first is all cores together. */
  cpus: { total: number; idle: number; iowait: number; steal: number }[];
  mem: { total: number; available: number; swapTotal: number; swapFree: number };
  filesystems: { device: string; mount: string; total: number; used: number; available: number }[];
  disks: { name: string; read: number; written: number }[];
  nets: { name: string; rx: number; tx: number }[];
  processes: { pid: number; user: string; name: string; command: string; state: string; ticks: number; memory: number }[] | null;
  connections: { proto: string; state: string; local: string; peer: string; process: string | null }[] | null;
}

export interface HostStatus {
  id: string;
  /** null: not checked (behind a proxy, or a jump host that is up). */
  up: boolean | null;
}

export interface HostImportPreview {
  names: string[];
  existing: string[];
}

export interface SshConfigEntry {
  alias: string;
  hostname?: string | null;
  user?: string | null;
  port?: number | null;
  identityFile?: string | null;
  proxyJump?: string | null;
  proxyCommand?: string | null;
}

export type TermEvent =
  | { type: "data"; data: string }
  | { type: "exit"; code?: number | null }
  | { type: "error"; message: string }
  | { type: "lost"; reason: string };

export interface FileEntry {
  name: string;
  path: string;
  isDir: boolean;
  isSymlink: boolean;
  size: number;
  mtime?: number | null;
  permissions?: number | null;
}

/** A remote text file opened in the editor. */
export interface TextFile {
  text: string;
  size: number;
  mtime?: number | null;
  /** Not valid UTF-8: shown read-only. */
  readOnly: boolean;
}

/** A remote file's size and modified time after saving. */
export interface Saved {
  size: number;
  mtime?: number | null;
}

/** A remote file open in the user's own editor. */
export interface LocalEditView {
  id: string;
  hostId: string;
  remotePath: string;
  state: "watching" | "uploading" | "uploaded" | "conflict" | "error";
  message?: string | null;
}

/** One end of a transfer. */
export type Endpoint = { kind: "local"; path: string } | { kind: "remote"; hostId: string; path: string; sudo?: boolean };

export type TransferState = "queued" | "running" | "paused" | "done" | "failed" | "cancelled";

/** A transfer in the app-wide queue (M3.1). */
export interface TransferView {
  id: string;
  name: string;
  source: Endpoint;
  destDir: Endpoint;
  state: TransferState;
  bytes: number;
  total: number;
  filesDone: number;
  filesTotal: number;
  current?: string | null;
  /** Bytes per second over the last few seconds. */
  speed: number;
  etaSecs?: number | null;
  error?: string | null;
  /** Nothing was written: this many local files would be overwritten. */
  wouldOverwrite?: number | null;
}

export interface ContainerInfo {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  created: number;
  ports: string[];
  project?: string | null;
}

export interface ImageInfo {
  id: string;
  tags: string[];
  size: number;
  created: number;
  containers: number;
}

export interface EndpointInfo {
  endpoint: string;
  mode: "local" | "ssh-socket" | "ssh-cli";
  serverVersion?: string | null;
}

export type DockerAction = "start" | "stop" | "restart" | "pause" | "unpause" | "kill" | "remove";

/** For diagnostic reports and streamer mode; holds private names. */
export interface SystemInfo {
  version: string;
  os: string;
  kernel: string;
  desktop: string;
  display: string;
  webkit: string;
  package: string;
  user: string;
  hostname: string;
  log: string[];
}

export interface Settings {
  /** The app's colours; "system" follows the desktop. */
  appearance: "system" | "light" | "dark";
  /** Size of the whole interface in percent. */
  interfaceScale: number;
  /** The terminal's colours; "auto" follows the app. */
  theme: string;
  fontFamily: string;
  fontSize: number;
  scrollback: number;
  cursorStyle: "block" | "underline" | "bar";
  cursorBlink: boolean;
  copyOnSelect: boolean;
  autoLockMinutes: number;
  localShell: string;
  dockerLogTail: number;
  restoreTabs: boolean;
  hostStatusChecks: boolean;
  pasteGuard: "production" | "always" | "off";
  backgroundNotices: boolean;
  /** Command for "Open in my editor" (e.g. `code --wait`); empty uses the desktop's default app. */
  externalEditor: string;
  /** Tray icon to start and stop saved port forwards. */
  trayIcon: boolean;
  /** Programs in a terminal that want to set the clipboard (OSC 52). */
  serverClipboard: "off" | "ask";
  /** Lock the vault when the screen locks or the computer sleeps. */
  lockWithScreen: boolean;
  /** Cover addresses, host names and user names on screen. */
  streamerMode: boolean;
}

// ---------- commands, workspaces, activity ----------

export interface CommandScope {
  hosts: string[];
  groups: string[];
}

export interface SavedCommand {
  id: string;
  name: string;
  command: string;
  description: string;
  scope: CommandScope;
  runOnConnect: boolean;
}

/** A pane shows one terminal: local, or SSH to a host. */
export type PaneTarget = { kind: "local" } | { kind: "ssh"; hostId: string };
export type PaneNode = { t: "pane"; id: string; target: PaneTarget } | { t: "split"; dir: "row" | "col"; ratio: number; a: PaneNode; b: PaneNode };

export interface WorkspaceLayout {
  tabs: { title: string; layout: PaneNode }[];
}

export interface Workspace {
  id: string;
  name: string;
  layout: WorkspaceLayout;
}

export interface Library {
  commands: SavedCommand[];
  workspaces: Workspace[];
}

export interface HostResult {
  hostId: string;
  hostName: string;
  ok: boolean;
  exitCode?: number | null;
  output: string;
  durationMs: number;
}

export type ActivityKind = "query" | "multiRun" | "transfer" | "fileAction";

export interface ActivityEntry {
  id: string;
  at: number;
  kind: ActivityKind;
  hostId?: string | null;
  dbId?: string | null;
  title: string;
  detail: string;
  ok: boolean;
  message?: string | null;
  durationMs?: number | null;
  count?: number | null;
  results: HostResult[];
}

export interface ActivityFilter {
  hostId?: string;
  dbId?: string;
  kind?: ActivityKind;
  search?: string;
  limit?: number;
}

export type RunEvent =
  | { type: "started"; hostId: string }
  | { type: "done"; result: HostResult }
  | { type: "finished"; ok: number; failed: number; activityId: string };

export interface AuthPrompt {
  requestId: string;
  host: string;
  name: string;
  instructions: string;
  prompts: { prompt: string; echo: boolean }[];
  /** Asked by this computer (a password manager), not the server. */
  local: boolean;
}

export interface HostKeyPrompt {
  requestId: string;
  host: string;
  port: number;
  algorithm: string;
  fingerprint: string;
  changed: boolean;
  changedLine?: number | null;
}

export interface UsageRow {
  kind: string;
  total: number;
  active: number;
  size?: number | null;
  reclaimable?: number | null;
  sizeText?: string | null;
  reclaimableText?: string | null;
}

export type PruneTarget = "containers" | "images" | "volumes" | "networks" | "build_cache" | "system";

export interface PruneOptions {
  all: boolean;
  volumes: boolean;
}

export interface PruneResult {
  removed: number;
  reclaimed?: number | null;
  reclaimedText?: string | null;
  details: string[];
}

export interface VolumeInfo {
  name: string;
  driver: string;
  mountpoint: string;
  created?: string | null;
  project?: string | null;
  anonymous: boolean;
  usedBy: string[];
}

export interface NetworkInfo {
  id: string;
  name: string;
  driver: string;
  scope: string;
  subnet?: string | null;
  gateway?: string | null;
  internal: boolean;
  project?: string | null;
  builtin: boolean;
  containers: string[];
}

// ---------- databases ----------

/** Must match `db::DbEngine` in the backend. */
export type DbEngine = "postgres" | "mysql" | "sqlite";

export type SslMode = "disable" | "prefer" | "require" | "verify-full";

/** How carefully queries on a connection are treated. */
export type DbSafety = "off" | "confirm" | "read-only";

export type TxState = "idle" | "open" | "failed";

export interface DbProfile {
  id: string;
  name: string;
  group: string;
  engine: DbEngine;
  host: string;
  port: number;
  database: string;
  username: string;
  passwordSecretId?: string | null;
  passwordSource?: SecretSource | null;
  viaHostId?: string | null;
  sslMode: SslMode;
  safety: DbSafety;
  production?: boolean;
  options: Record<string, string>;
  color?: string | null;
  tags: string[];
}

export interface EngineInfo {
  engine: DbEngine;
  label: string;
  defaultPort: number;
  capabilities: { cancel: boolean; transactions: boolean; tls: boolean };
}

export interface SchemaNode {
  name: string;
  path: string[];
  kind: string;
  detail?: string | null;
  hasChildren: boolean;
  previewSql?: string | null;
  insertText?: string | null;
  system: boolean;
}

export type Cell =
  | { t: "null" }
  | { t: "bool"; v: boolean }
  | { t: "int"; v: number }
  | { t: "float"; v: number }
  | { t: "text"; v: string }
  | { t: "json"; v: string }
  | { t: "bytes"; v: string };

export interface StatementResult {
  columns: { name: string; typeName: string }[];
  rows: Cell[][];
  rowsAffected?: number | null;
  truncated: boolean;
  /** The table behind the rows when they can be edited, with the table column behind each result column. */
  source?: { schema: string; table: string; columns: (string | null)[] } | null;
}

export interface DbTableColumn {
  name: string;
  typeName: string;
  primaryKey: boolean;
  nullable: boolean;
  default?: string | null;
  generated: boolean;
  numeric: boolean;
  binary: boolean;
}

export interface DbTableInfo {
  schema: string;
  table: string;
  columns: DbTableColumn[];
  /** Why rows can't be edited, if they can't. */
  locked?: string | null;
}

/** `value: null` is NULL. */
export interface DbNewValue {
  column: string;
  value: string | null;
}

export interface DbKeyPart {
  column: string;
  value: Cell;
}

export type DbRowEdit = { kind: "update"; key: DbKeyPart[]; set: DbNewValue[] } | { kind: "insert"; set: DbNewValue[] } | { kind: "delete"; key: DbKeyPart[] };

export interface DbCompletions {
  defaultSchema: string;
  tables: { schema: string; name: string; columns: string[] }[];
}

export interface PlanNode {
  title: string;
  detail?: string | null;
  rowsEstimated?: number | null;
  rowsActual?: number | null;
  loops?: number | null;
  cost?: number | null;
  timeMs?: number | null;
  /** This step's own part of the whole plan, 0 to 1. */
  share?: number | null;
  warning?: string | null;
  extra: [string, string][];
  children: PlanNode[];
}

export interface QueryPlan {
  nodes: PlanNode[];
  basis: "time" | "cost" | "none";
  planningMs?: number | null;
  executionMs?: number | null;
  raw: string;
}

export interface QueryOutput {
  results: StatementResult[];
  notices: string[];
  elapsedMs: number;
  tx: TxState;
}

export interface QueryRisk {
  statement: string;
  reason: string;
}

export type QueryOutcome = { kind: "done"; output: QueryOutput } | { kind: "needsConfirmation"; risks: QueryRisk[] };

export interface DbConnected {
  sessionId: string;
  serverVersion: string;
  engine: DbEngine;
  safety: DbSafety;
  /** The connection or its SSH host is marked Production. */
  production: boolean;
}

export interface DbUrl {
  engine?: DbEngine | null;
  host: string;
  port?: number | null;
  database: string;
  username: string;
  password?: string | null;
  sslMode?: SslMode | null;
  options: Record<string, string>;
}

// ---------- backup ----------

export interface BackupCounts {
  total: number;
  new: number;
}

export interface BackupSummary {
  createdAt: number;
  app: string;
  hosts: BackupCounts;
  databases: BackupCounts;
  commands: number;
  workspaces: number;
  history: number;
  secrets?: BackupCounts | null;
  vaultExists: boolean;
  vaultUnlocked: boolean;
  /** "host: command" the new hosts would run on this computer. */
  localCommands: string[];
}

export interface BackupRestored {
  hosts: number;
  databases: number;
  secrets: number;
  commands: number;
  workspaces: number;
  history: number;
  settings: boolean;
}
