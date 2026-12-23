import { Channel, invoke } from "@tauri-apps/api/core";
import type {
  AlgorithmCatalog,
  KeyFileInfo,
  SecretSource,
  TunnelView,
  MonitorSample,
  BackupRestored,
  BackupSummary,
  ActivityEntry,
  ActivityFilter,
  ContainerInfo,
  Library,
  RunEvent,
  SavedCommand,
  Workspace,
  DbUrl,
  HostImportPreview,
  HostStatus,
  DbCompletions,
  DbConnected,
  DbRowEdit,
  DbTableInfo,
  QueryPlan,
  DbProfile,
  EngineInfo,
  QueryOutcome,
  TxState,
  SchemaNode,
  DockerAction,
  EndpointInfo,
  FileEntry,
  Host,
  ImageInfo,
  NetworkInfo,
  PruneOptions,
  PruneResult,
  PruneTarget,
  UsageRow,
  VolumeInfo,
  SecretInput,
  SecretMeta,
  Settings,
  SystemInfo,
  SshConfigEntry,
  TermEvent,
  TransferView,
  Endpoint,
  TextFile,
  Saved,
  LocalEditView,
  VaultStatus,
} from "./types";

/** A picked local file or folder entry. */
export interface LocalEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
}

export type Opener = (cols: number, rows: number, ch: Channel<TermEvent>) => Promise<string>;

export const api = {
  // vault
  vaultStatus: () => invoke<VaultStatus>("vault_status"),
  vaultCreate: (password: string, remember: boolean) => invoke<VaultStatus>("vault_create", { password, remember }),
  vaultUnlock: (password: string, remember: boolean) => invoke<VaultStatus>("vault_unlock", { password, remember }),
  vaultUnlockKeyring: () => invoke<VaultStatus>("vault_unlock_keyring"),
  vaultLock: () => invoke<VaultStatus>("vault_lock"),
  vaultForgetDevice: () => invoke<VaultStatus>("vault_forget_device"),
  vaultChangePassword: (old: string, next: string) => invoke<void>("vault_change_password", { old, new: next }),
  secretsList: () => invoke<SecretMeta[]>("secrets_list"),
  secretSave: (input: SecretInput) => invoke<SecretMeta>("secret_save", { input }),
  secretDelete: (id: string) => invoke<void>("secret_delete", { id }),
  secretReveal: (id: string) => invoke<{ value: string; passphrase?: string | null }>("secret_reveal", { id }),
  /** Copies in the backend and wipes the clipboard later; returns after how many seconds. */
  secretCopy: (id: string) => invoke<number>("secret_copy", { id }),
  secretSourceTest: (source: SecretSource) => invoke<void>("secret_source_test", { source }),
  keySetup: (hostId: string) => invoke<Host>("key_setup", { hostId }),
  keyFileInfo: (path: string) => invoke<KeyFileInfo>("key_file_info", { path }),
  keyFileFix: (path: string) => invoke<KeyFileInfo>("key_file_fix", { path }),
  algorithmCatalog: () => invoke<AlgorithmCatalog>("algorithm_catalog"),
  secretPublicKey: (id: string) => invoke<string>("secret_public_key", { id }),
  secretGenerateKey: (name: string) => invoke<SecretMeta>("secret_generate_key", { name }),

  // hosts
  hostsList: () => invoke<Host[]>("hosts_list"),
  hostSave: (host: Host) => invoke<Host>("host_save", { host }),
  hostDelete: (id: string) => invoke<void>("host_delete", { id }),
  hostDisconnect: (id: string) => invoke<void>("host_disconnect", { id }),
  hostTest: (id: string) => invoke<string>("host_test", { id }),
  hostsStatus: () => invoke<HostStatus[]>("hosts_status"),
  hostsExport: (format: "json" | "csv") => invoke<string | null>("hosts_export", { format }),
  textSave: (title: string, fileName: string, text: string) => invoke<string | null>("text_save", { title, fileName, text }),
  hostsImportPreview: (path: string) => invoke<HostImportPreview>("hosts_import_preview", { path }),
  hostsImportFile: (path: string) => invoke<number>("hosts_import_file", { path }),
  dbParseUrl: (url: string) => invoke<DbUrl>("db_parse_url", { url }),
  hostkeyRespond: (requestId: string, decision: "reject" | "once" | "trust") => invoke<void>("hostkey_respond", { requestId, decision }),
  authPromptRespond: (requestId: string, answers: string[] | null) => invoke<void>("auth_prompt_respond", { requestId, answers }),
  forwardsActive: () => invoke<{ hostId: string; forwardId: string }[]>("forwards_active"),
  forwardStop: (hostId: string, forwardId: string) => invoke<boolean>("forward_stop", { hostId, forwardId }),
  sshConfigPreview: (path?: string) => invoke<SshConfigEntry[]>("ssh_config_preview", { path }),
  sshConfigImport: (aliases: string[], path?: string) => invoke<number>("ssh_config_import", { aliases, path }),
  tunnelsList: () => invoke<TunnelView[]>("tunnels_list"),
  tunnelOpen: (hostId: string, host: string, port: number) => invoke<number>("tunnel_open", { hostId, host, port }),
  tunnelStop: (id: string) => invoke<boolean>("tunnel_stop", { id }),
  forwardStart: (hostId: string, forwardId: string) => invoke<string>("forward_start", { hostId, forwardId }),
  taskCancel: (taskId: string) => invoke<boolean>("task_cancel", { taskId }),
  tasksActive: () => invoke<string[]>("tasks_active"),

  // databases
  dbEngines: () => invoke<EngineInfo[]>("db_engines"),
  dbsList: () => invoke<DbProfile[]>("dbs_list"),
  dbSave: (db: DbProfile) => invoke<DbProfile>("db_save", { db }),
  dbDelete: (id: string) => invoke<void>("db_delete", { id }),
  dbTest: (db: DbProfile) => invoke<string>("db_test", { db }),
  dbConnect: (id: string) => invoke<DbConnected>("db_connect", { id }),
  dbDisconnect: (sessionId: string) => invoke<void>("db_disconnect", { sessionId }),
  dbChildren: (sessionId: string, path: string[]) => invoke<SchemaNode[]>("db_children", { sessionId, path }),
  dbQuery: (sessionId: string, sql: string, rowLimit: number, confirmed = false) => invoke<QueryOutcome>("db_query", { sessionId, sql, rowLimit, confirmed }),
  dbCompletions: (sessionId: string) => invoke<DbCompletions>("db_completions", { sessionId }),
  dbDefinition: (sessionId: string, path: string[]) => invoke<string>("db_definition", { sessionId, path }),
  dbExplain: (sessionId: string, sql: string, analyze: boolean) => invoke<QueryPlan>("db_explain", { sessionId, sql, analyze }),
  dbTableInfo: (sessionId: string, schema: string, table: string) => invoke<DbTableInfo>("db_table_info", { sessionId, schema, table }),
  /** Without `confirmed` nothing runs: the statements come back for review. */
  dbEditRows: (sessionId: string, schema: string, table: string, edits: DbRowEdit[], confirmed: boolean) =>
    invoke<string[]>("db_edit_rows", { sessionId, schema, table, edits, confirmed }),
  dbPickFile: () => invoke<string | null>("db_pick_file"),
  /** Ask where to save, then write. Null when cancelled. */
  dbExport: (fileName: string, text: string) => invoke<string | null>("db_export", { fileName, text }),
  dbTxState: (sessionId: string) => invoke<TxState>("db_tx_state", { sessionId }),
  dbCancel: (sessionId: string) => invoke<void>("db_cancel", { sessionId }),

  // commands, workspaces, activity, multi-host runs
  libraryGet: () => invoke<Library>("library_get"),
  commandSave: (command: SavedCommand) => invoke<SavedCommand>("command_save", { command }),
  commandDelete: (id: string) => invoke<void>("command_delete", { id }),
  workspaceSave: (workspace: Workspace) => invoke<Workspace>("workspace_save", { workspace }),
  workspaceDelete: (id: string) => invoke<void>("workspace_delete", { id }),
  activityList: (filter: ActivityFilter) => invoke<ActivityEntry[]>("activity_list", { filter }),
  activityDelete: (id: string) => invoke<void>("activity_delete", { id }),
  activityClear: (hostId?: string, dbId?: string) => invoke<void>("activity_clear", { hostId, dbId }),
  hostsRun: (hostIds: string[], command: string, timeoutSecs: number, confirmedProduction: boolean, onEvent: Channel<RunEvent>) =>
    invoke<string>("hosts_run", { hostIds, command, timeoutSecs, confirmedProduction, onEvent }),
  hostLogsDir: (hostId: string) => invoke<string>("host_logs_dir", { hostId }),

  // backup
  backupExport: (passphrase: string, includeSecrets: boolean, includeHistory = false) =>
    invoke<string | null>("backup_export", { passphrase, includeSecrets, includeHistory }),
  backupPick: () => invoke<string | null>("backup_pick"),
  backupPreview: (path: string, passphrase: string) => invoke<BackupSummary>("backup_preview", { path, passphrase }),
  backupImport: (path: string, passphrase: string, replaceSettings: boolean) =>
    invoke<BackupRestored>("backup_import", { path, passphrase, replaceSettings }),

  // terminals
  termOpenLocal: (cols: number, rows: number, onEvent: Channel<TermEvent>, cwd?: string) =>
    invoke<string>("term_open_local", { cols, rows, cwd, onEvent }),
  termOpenSsh: (hostId: string, cols: number, rows: number, onEvent: Channel<TermEvent>, sessionKey?: string) =>
    invoke<string>("term_open_ssh", { hostId, cols, rows, sessionKey, onEvent }),
  termFlow: (id: string, paused: boolean) => invoke<void>("term_flow", { id, paused }),
  termKillTmux: (hostId: string, sessionKey: string) => invoke<void>("term_kill_tmux", { hostId, sessionKey }),
  sshProbe: (hostId: string) => invoke<boolean>("ssh_probe", { hostId }),
  termWrite: (id: string, data: string) => invoke<void>("term_write", { id, data }),
  termWriteB64: (id: string, data: string) => invoke<void>("term_write_b64", { id, data }),
  termResize: (id: string, cols: number, rows: number) => invoke<void>("term_resize", { id, cols, rows }),
  termClose: (id: string) => invoke<void>("term_close", { id }),

  // sftp
  sftpHome: (hostId: string) => invoke<string>("sftp_home", { hostId }),
  sftpList: (hostId: string, path: string, sudo = false) => invoke<FileEntry[]>("sftp_list", { hostId, path, sudo }),
  localList: (path: string) => invoke<FileEntry[]>("local_list", { path }),
  localHome: () => invoke<string>("local_home"),
  localReadText: (path: string) => invoke<string>("local_read_text", { path }),
  openUrl: (url: string) => invoke<void>("open_url", { url }),
  /** Native file picker run by the backend; only files picked here can be read by path. */
  localPickFile: (title: string, directory?: string) => invoke<string | null>("local_pick_file", { title, directory }),
  sftpMkdir: (hostId: string, path: string, sudo = false) => invoke<void>("sftp_mkdir", { hostId, path, sudo }),
  sftpRename: (hostId: string, from: string, to: string, sudo = false) => invoke<void>("sftp_rename", { hostId, from, to, sudo }),
  sftpRemove: (hostId: string, path: string, sudo = false) => invoke<void>("sftp_remove", { hostId, path, sudo }),
  sftpChmod: (hostId: string, path: string, mode: number, sudo = false) => invoke<void>("sftp_chmod", { hostId, path, mode, sudo }),
  sftpReadText: (hostId: string, path: string, sudo = false) => invoke<TextFile>("sftp_read_text", { hostId, path, sudo }),
  sftpWriteText: (hostId: string, path: string, text: string, expectedSize: number | null, expectedMtime: number | null, force = false, sudo = false) =>
    invoke<Saved>("sftp_write_text", { hostId, path, text, expectedSize, expectedMtime, force, sudo }),
  /** Start the root SFTP session (M3.3); the password is only needed when sudo asks for one. */
  sftpSudoOpen: (hostId: string, password?: string) => invoke<void>("sftp_sudo_open", { hostId, password }),
  sftpSudoClose: (hostId: string) => invoke<void>("sftp_sudo_close", { hostId }),
  remoteCompress: (hostId: string, dir: string, names: string[], archive: string, format: "targz" | "zip", sudo: boolean, password: string | undefined, taskId: string) =>
    invoke<string>("remote_compress", { hostId, dir, names, archive, format, sudo, password, taskId }),
  remoteExtract: (hostId: string, archive: string, overwrite: boolean, sudo: boolean, password: string | undefined, taskId: string) =>
    invoke<string>("remote_extract", { hostId, archive, overwrite, sudo, password, taskId }),
  // Local files for in-terminal transfers; only picked files and folders are reachable.
  localFsPick: (folder: boolean, multiple: boolean, write: boolean, title: string) => invoke<string[]>("local_fs_pick", { folder, multiple, write, title }),
  localFsStat: (path: string) => invoke<LocalEntry>("local_fs_stat", { path }),
  localFsList: (path: string) => invoke<LocalEntry[]>("local_fs_list", { path }),
  localFsRead: (path: string, offset: number, len: number) => invoke<ArrayBuffer>("local_fs_read", { path, offset, len }),
  localFsCreate: (dir: string, name: string, folder: boolean) => invoke<string>("local_fs_create", { dir, name, folder }),
  localFsAppend: (path: string, data: string) => invoke<void>("local_fs_append", { path, data }),
  /** Append raw bytes (no base64 on the way). */
  localFsAppendBytes: (path: string, data: Uint8Array) => invoke<void>("local_fs_append_raw", data, { headers: { "x-path": encodeURIComponent(path) } }),
  localEditOpen: (hostId: string, path: string) => invoke<LocalEditView>("local_edit_open", { hostId, path }),
  localEditList: () => invoke<LocalEditView[]>("local_edit_list"),
  localEditPush: (id: string, force = false) => invoke<void>("local_edit_push", { id, force }),
  localEditStop: (id: string) => invoke<void>("local_edit_stop", { id }),
  transferAdd: (source: Endpoint, destDir: Endpoint, overwrite = false) => invoke<string>("transfer_add", { source, destDir, overwrite }),
  transferList: () => invoke<TransferView[]>("transfer_list"),
  transferPause: (id: string) => invoke<void>("transfer_pause", { id }),
  transferResume: (id: string, overwrite = false) => invoke<void>("transfer_resume", { id, overwrite }),
  transferCancel: (id: string) => invoke<void>("transfer_cancel", { id }),
  transferStartNow: (id: string) => invoke<void>("transfer_start_now", { id }),
  transferClear: (ids?: string[]) => invoke<void>("transfer_clear", { ids }),

  // server monitor, command suggestions
  monitorSample: (hostId: string | null, processes: boolean, connections: boolean) => invoke<MonitorSample>("monitor_sample", { hostId, processes, connections }),
  hostCommands: (hostId: string) => invoke<string[]>("host_commands", { hostId }),

  // docker
  dockerInfo: (endpoint: string) => invoke<EndpointInfo>("docker_info", { endpoint }),
  dockerList: (endpoint: string, all: boolean) => invoke<ContainerInfo[]>("docker_list", { endpoint, all }),
  dockerImages: (endpoint: string) => invoke<ImageInfo[]>("docker_images", { endpoint }),
  dockerAction: (endpoint: string, id: string, action: DockerAction) =>
    invoke<void>("docker_action", { endpoint, id, action }),
  dockerInspect: (endpoint: string, id: string) => invoke<unknown>("docker_inspect", { endpoint, id }),
  dockerLogs: (endpoint: string, id: string, tail: number, timestamps: boolean, follow: boolean, onEvent: Channel<TermEvent>) =>
    invoke<string>("docker_logs", { endpoint, id, tail, timestamps, follow, onEvent }),
  dockerExec: (endpoint: string, id: string, cols: number, rows: number, onEvent: Channel<TermEvent>, shell?: string, user?: string) =>
    invoke<string>("docker_exec", { endpoint, id, shell, user, cols, rows, onEvent }),
  dockerReset: (endpoint: string) => invoke<void>("docker_reset", { endpoint }),
  dockerDiskUsage: (endpoint: string) => invoke<UsageRow[]>("docker_disk_usage", { endpoint }),
  dockerPrune: (endpoint: string, target: PruneTarget, options: PruneOptions) => invoke<PruneResult>("docker_prune", { endpoint, target, options }),
  dockerVolumes: (endpoint: string) => invoke<VolumeInfo[]>("docker_volumes", { endpoint }),
  dockerVolumeCreate: (endpoint: string, name: string) => invoke<void>("docker_volume_create", { endpoint, name }),
  dockerVolumeRemove: (endpoint: string, name: string, force: boolean) => invoke<void>("docker_volume_remove", { endpoint, name, force }),
  dockerVolumeInspect: (endpoint: string, name: string) => invoke<unknown>("docker_volume_inspect", { endpoint, name }),
  dockerNetworks: (endpoint: string) => invoke<NetworkInfo[]>("docker_networks", { endpoint }),
  dockerNetworkCreate: (endpoint: string, name: string, internal: boolean) => invoke<void>("docker_network_create", { endpoint, name, internal }),
  dockerNetworkRemove: (endpoint: string, id: string) => invoke<void>("docker_network_remove", { endpoint, id }),
  dockerNetworkInspect: (endpoint: string, id: string) => invoke<unknown>("docker_network_inspect", { endpoint, id }),
  dockerImageRemove: (endpoint: string, reference: string, force: boolean) => invoke<string[]>("docker_image_remove", { endpoint, reference, force }),
  dockerImagePull: (endpoint: string, reference: string, secretId: string | null, onEvent: Channel<TermEvent>) =>
    invoke<string>("docker_image_pull", { endpoint, reference, secretId, onEvent }),
  dockerProjectAction: (endpoint: string, project: string, action: DockerAction) => invoke<number>("docker_project_action", { endpoint, project, action }),
  dockerLogsMulti: (endpoint: string, containers: { id: string; name: string }[], tail: number, timestamps: boolean, follow: boolean, onEvent: Channel<TermEvent>) =>
    invoke<string>("docker_logs_multi", { endpoint, containers, tail, timestamps, follow, onEvent }),

  // settings
  systemDark: () => invoke<boolean>("system_dark"),
  systemInfo: () => invoke<SystemInfo>("system_info"),
  settingsGet: () => invoke<Settings>("settings_get"),
  sessionLoad: () => invoke<unknown>("session_load"),
  sessionSave: (session: unknown) => invoke<void>("session_save", { session }),
  settingsSave: (settings: Settings) => invoke<Settings>("settings_save", { settings }),
};

export function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function binaryStringToB64(s: string): string {
  return btoa(s);
}

export function errMsg(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return JSON.stringify(e);
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

export function modeString(mode?: number | null, isDir = false): string {
  if (mode == null) return "";
  const t = isDir ? "d" : "-";
  const r = (m: number, s: number) =>
    (m & (4 << s) ? "r" : "-") + (m & (2 << s) ? "w" : "-") + (m & (1 << s) ? "x" : "-");
  return t + r(mode, 6) + r(mode, 3) + r(mode, 0);
}
