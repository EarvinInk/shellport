import { listen } from "@tauri-apps/api/event";
import clsx from "clsx";
import { ArrowDownUp, ArrowLeftRight, Box, Columns2, Database, FileText, History, ScrollText, Search, FolderOpen, PanelLeftClose, PanelLeftOpen, Lock, LockOpen, Play, Plus, Server, Settings as SettingsIcon, ShieldCheck, SquareTerminal, Terminal, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AuthPromptDialog, HostKeyDialog, Toasts, UnlockDialog, useAppErrors } from "./components/Dialogs";
import { DatabasesSidebar } from "./components/DatabasesSidebar";
import { CommandPalette } from "./components/CommandPalette";
import "./components/workPalette";
import { DbEditor } from "./components/DbEditor";
import { NotesDialog } from "./components/NotesDialog";
import { PanesView } from "./components/PanesView";
import { RunDialog } from "./components/RunDialog";
import { TunnelsPanel } from "./components/TunnelsPanel";
import { TransfersPanel, activeTransfers } from "./components/TransfersPanel";
import type { TransferView } from "./lib/types";
import { ActivityView } from "./views/ActivityView";
import { CommandsView, VariablesPrompt } from "./views/CommandsView";
import { ForwardsDialog } from "./components/ForwardsDialog";
import { HostEditor } from "./components/HostEditor";
import { endpointHost } from "./lib/endpoint";
import { DockerSidebar, HostsSidebar } from "./components/HostsSidebar";
import { ImportDialog } from "./components/ImportDialog";
import { Button, Empty, ProdBadge } from "./components/ui";
import { StreamerMode } from "./components/Privacy";
import { api } from "./lib/ipc";
import { applyTheme } from "./lib/theme";
import { onWindowFocus } from "./lib/windowFocus";
import { paneHosts, useApp, type Tab } from "./store";
import { DbView } from "./views/DbView";
import { DockerView, ExecView, LogsView, MultiLogsView } from "./views/DockerView";
import { SettingsView } from "./views/SettingsView";
import { SftpView } from "./views/SftpView";
import { EditFileView } from "./views/EditFileView";
import { VaultView } from "./views/VaultView";

function TabIcon({ t }: { t: Tab }) {
  const s = 13;
  switch (t.kind) {
    case "local":
      return <Terminal size={s} />;
    case "ssh":
      return <SquareTerminal size={s} />;
    case "panes":
      return <Columns2 size={s} />;
    case "commands":
      return <ScrollText size={s} />;
    case "activity":
      return <History size={s} />;
    case "sftp":
      return <FolderOpen size={s} />;
    case "edit":
      return <FileText size={s} />;
    case "docker":
    case "logs":
    case "exec":
    case "mlogs":
      return <Box size={s} />;
    case "db":
      return <Database size={s} />;
    case "vault":
      return <ShieldCheck size={s} />;
    case "settings":
      return <SettingsIcon size={s} />;
  }
}

function TabContent({ t, active }: { t: Tab; active: boolean }) {
  switch (t.kind) {
    // One component for every terminal tab, so splitting never restarts a running terminal.
    case "local":
    case "ssh":
    case "panes":
      return <PanesView tab={t} active={active} />;
    case "commands":
      return <CommandsView />;
    case "activity":
      return <ActivityView hostId={t.hostId} dbId={t.dbId} />;
    case "sftp":
      return <SftpView hostId={t.hostId} active={active} />;
    case "edit":
      return <EditFileView tabId={t.id} hostId={t.hostId} path={t.path} sudo={!!t.sudo} active={active} />;
    case "docker":
      return <DockerView endpoint={t.endpoint} active={active} />;
    case "logs":
      return <LogsView endpoint={t.endpoint} containerId={t.containerId} active={active} />;
    case "exec":
      return <ExecView endpoint={t.endpoint} containerId={t.containerId} active={active} onTitle={() => {}} />;
    case "mlogs":
      return <MultiLogsView endpoint={t.endpoint} containers={t.containers} active={active} />;
    case "db":
      return <DbView tabId={t.id} dbId={t.dbId} active={active} />;
    case "vault":
      return <VaultView />;
    case "settings":
      return <SettingsView />;
  }
}

export default function App() {
  useAppErrors();
  useApp((s) => s.dbs);
  useApp((s) => s.hosts);
  const tabActivity = useApp((s) => s.tabActivity);
  const { tabs, activeTab, setActive, closeTab, openTab, sidebar, setSidebar, sidebarCollapsed, toggleSidebar, vault, refreshVault, refreshHosts, refreshDbs, loadSettings, toast } = useApp();

  useEffect(() => {
    // Settings first: streamer mode must be on before any name is shown.
    loadSettings()
      .then(() => Promise.all([refreshHosts(), refreshDbs(), useApp.getState().refreshLibrary()]))
      .then(() => useApp.getState().restoreSession());
    useApp.getState().refreshForwards();
    refreshVault().then(async () => {
      const v = useApp.getState().vault;
      if (v.exists && !v.unlocked && v.remembered) {
        try {
          await api.vaultUnlockKeyring();
          await refreshVault();
        } catch {
          /* fall back to manual unlock */
        }
      }
    });
    // The transfer queue lives in the backend; keep a copy in step with it.
    api.transferList().then(useApp.getState().setTransfers).catch(() => {});
    const unT = listen<TransferView>("transfer-update", (e) => useApp.getState().upsertTransfer(e.payload));
    const un = listen("vault-locked", () => {
      refreshVault();
      toast("Vault locked after inactivity");
    });
    return () => {
      un.then((f) => f());
      unT.then((f) => f());
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Host up/down dots (M1.5): a brief check every 5 minutes and on focus,
  // only while the window is visible and the setting is on.
  const statusOn = useApp((s) => s.settings?.hostStatusChecks ?? true);
  const hostCount = useApp((s) => s.hosts.length);
  useEffect(() => {
    if (!statusOn || hostCount === 0) return;
    let last = 0;
    const check = () => {
      if (document.visibilityState !== "visible" || Date.now() - last < 60_000) return;
      last = Date.now();
      useApp.getState().refreshHostStatus();
    };
    check();
    const iv = setInterval(() => ((last = 0), check()), 5 * 60_000);
    const offFocus = onWindowFocus(check);
    document.addEventListener("visibilitychange", check);
    return () => {
      clearInterval(iv);
      offFocus();
      document.removeEventListener("visibilitychange", check);
    };
  }, [statusOn, hostCount]);

  // Hosts linked to ~/.ssh/config: pick up edits made in the file when the
  // window comes back into focus.
  const linked = useApp((s) => s.hosts.some((h) => h.sshConfigAlias));
  useEffect(() => {
    if (!linked) return;
    return onWindowFocus(() => useApp.getState().refreshHosts());
  }, [linked]);

  // Persist open tabs (debounced) once the previous session has been restored.
  const sessionReady = useApp((s) => s.sessionReady);
  useEffect(() => {
    if (!sessionReady) return;
    const t = setTimeout(() => api.sessionSave({ tabs, activeTab }).catch(() => {}), 400);
    return () => clearTimeout(t);
  }, [tabs, activeTab, sessionReady]);

  // Keep the active tab in view when there are more than fit.
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    strip.current?.querySelector(`[data-tab="${activeTab}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTab, tabs.length]);

  // Light or dark: the saved choice, or what the desktop prefers.
  const appearance = useApp((s) => s.settings?.appearance);
  const systemDark = useRef<boolean | null>(null);
  useEffect(() => {
    if (!appearance) return;
    const show = (dark: boolean) => applyTheme(appearance, (systemDark.current = dark));
    if (systemDark.current !== null) show(systemDark.current);
    else api.systemDark().then(show, () => show(true));
    const un = listen<boolean>("system-theme", (e) => show(e.payload));
    return () => void un.then((f) => f());
  }, [appearance]);

  // Mount a tab's content only once it has been shown, so restored tabs connect lazily.
  const [visited, setVisited] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (activeTab && !visited.has(activeTab)) setVisited((v) => new Set(v).add(activeTab));
  }, [activeTab, visited]);

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.shiftKey && e.code === "KeyT") {
        e.preventDefault();
        openTab({ kind: "local", title: "Local" });
      }
      if (e.ctrlKey && e.shiftKey && e.code === "KeyP") {
        e.preventDefault();
        useApp.getState().setPaletteOpen(!useApp.getState().paletteOpen);
      }
      if (e.ctrlKey && e.shiftKey && e.code === "KeyB") {
        e.preventDefault();
        toggleSidebar();
      }
      if (e.ctrlKey && e.shiftKey && e.code === "KeyW" && activeTab) {
        e.preventDefault();
        closeTab(activeTab);
      }
      if (e.ctrlKey && e.code === "PageDown") {
        const i = tabs.findIndex((t) => t.id === activeTab);
        if (tabs.length) setActive(tabs[(i + 1) % tabs.length].id);
      }
      if (e.ctrlKey && e.code === "PageUp") {
        const i = tabs.findIndex((t) => t.id === activeTab);
        if (tabs.length) setActive(tabs[(i - 1 + tabs.length) % tabs.length].id);
      }
    };
    window.addEventListener("keydown", h, true);
    return () => window.removeEventListener("keydown", h, true);
  }, [tabs, activeTab, openTab, closeTab, setActive, toggleSidebar]);

  return (
    <div className="flex h-full">
      {/* Rail */}
      <nav className="flex w-12 shrink-0 flex-col overflow-y-auto [scrollbar-width:none] items-center gap-1 border-r border-border bg-surface-1 py-2">
        <img src="/logo.svg" alt="Shellport" className="mb-2 h-9 w-9" draggable={false} />
        <RailButton title="Hosts" active={!sidebarCollapsed && sidebar === "hosts"} onClick={() => (!sidebarCollapsed && sidebar === "hosts" ? toggleSidebar() : setSidebar("hosts"))}>
          <Server size={18} />
        </RailButton>
        <RailButton title="Databases" active={!sidebarCollapsed && sidebar === "databases"} onClick={() => (!sidebarCollapsed && sidebar === "databases" ? toggleSidebar() : setSidebar("databases"))}>
          <Database size={18} />
        </RailButton>
        <RailButton title="Containers" active={!sidebarCollapsed && sidebar === "docker"} onClick={() => (!sidebarCollapsed && sidebar === "docker" ? toggleSidebar() : setSidebar("docker"))}>
          <Box size={18} />
        </RailButton>
        <RailButton title="Commands library" onClick={() => openTab({ kind: "commands", title: "Commands" }, { unique: true })}>
          <ScrollText size={18} />
        </RailButton>
        <RailButton title="Run on several hosts" onClick={() => useApp.getState().setRunDialog({ hostIds: [] })}>
          <Play size={18} />
        </RailButton>
        <RailButton title="Activity & history" onClick={() => openTab({ kind: "activity", title: "Activity" }, { unique: true })}>
          <History size={18} />
        </RailButton>
        <RailButton title="Vault" onClick={() => openTab({ kind: "vault", title: "Vault" }, { unique: true })}>
          <ShieldCheck size={18} />
        </RailButton>
        <div className="flex-1" />
        <RailButton
          title={vault.unlocked ? "Lock vault" : vault.exists ? "Unlock vault" : "Create vault"}
          onClick={async () => {
            if (vault.unlocked) {
              await api.vaultLock();
              await refreshVault();
              toast("Vault locked");
            } else if (vault.exists) useApp.getState().setUnlockPrompt(true);
            else openTab({ kind: "vault", title: "Vault" }, { unique: true });
          }}
        >
          {vault.unlocked ? <LockOpen size={18} className="text-ok" /> : <Lock size={18} />}
        </RailButton>
        <RailButton title="Settings" onClick={() => openTab({ kind: "settings", title: "Settings" }, { unique: true })}>
          <SettingsIcon size={18} />
        </RailButton>
      </nav>

      {/* Sidebar */}
      {!sidebarCollapsed && (
        <aside className="w-72 shrink-0 max-[1000px]:w-60 border-r border-border bg-surface-1">{sidebar === "hosts" ? <HostsSidebar /> : sidebar === "databases" ? <DatabasesSidebar /> : <DockerSidebar />}</aside>
      )}

      {/* Workspace */}
      <main className="flex min-w-0 flex-1 flex-col">
        <div className="@container flex h-9 shrink-0 items-end gap-0.5 border-b border-border bg-surface-1 px-1">
          <button
            title={sidebarCollapsed ? "Show sidebar (Ctrl+Shift+B)" : "Hide sidebar (Ctrl+Shift+B)"}
            aria-label={sidebarCollapsed ? "Show sidebar" : "Hide sidebar"}
            className="mb-1 mr-1 shrink-0 rounded p-1 text-fg-muted hover:bg-surface-3 hover:text-fg cursor-pointer"
            onClick={toggleSidebar}
          >
            {sidebarCollapsed ? <PanelLeftOpen size={14} /> : <PanelLeftClose size={14} />}
          </button>
          {/* Only the tabs scroll; the buttons beside them stay in reach. */}
          <div
            ref={strip}
            role="tablist"
            className="flex min-w-0 items-end gap-0.5 overflow-x-auto [scrollbar-width:none]"
            onWheel={(e) => {
              if (!e.deltaX) e.currentTarget.scrollLeft += e.deltaY;
            }}
          >
          {tabs.map((t) => (
            <div
              key={t.id}
              role="tab"
              aria-selected={t.id === activeTab}
              data-tab={t.id}
              title={t.title}
              style={tabColor(t) ? { boxShadow: `inset 0 2px 0 ${tabColor(t)}` } : undefined}
              onMouseDown={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  closeTab(t.id);
                } else setActive(t.id);
              }}
              className={clsx(
                "group flex h-8 max-w-56 shrink-0 cursor-pointer items-center gap-2 rounded-t-md border border-b-0 px-3 text-xs",
                t.id === activeTab ? "border-border bg-surface-0 text-fg" : "border-transparent text-fg-muted hover:bg-surface-2",
              )}
            >
              <span className="flex shrink-0">
                <TabIcon t={t} />
              </span>
              <span className="truncate">{t.title}</span>
              {tabActivity[t.id] && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" title="New output" aria-label="New output" />}
              {tabProduction(t) && <ProdBadge />}
              <button
                className="-mr-1 rounded p-1 opacity-60 hover:bg-surface-4 hover:opacity-100 cursor-pointer"
                onMouseDown={(e) => e.stopPropagation()}
                onClick={() => closeTab(t.id)}
                aria-label="Close tab"
              >
                <X size={12} />
              </button>
            </div>
          ))}
          </div>
          <button
            title="New local terminal (Ctrl+Shift+T)"
            aria-label="New local terminal"
            className="mb-1 ml-1 shrink-0 rounded p-1 text-fg-muted hover:bg-surface-3 hover:text-fg cursor-pointer"
            onClick={() => openTab({ kind: "local", title: "Local" })}
          >
            <Plus size={14} />
          </button>
          <div className="flex-1" />
          <StreamerMode />
          <TunnelsButton />
          <TransfersButton />
          <button
            title="Search hosts, tabs and actions (Ctrl+Shift+P)"
            aria-label="Open command palette"
            className="mb-1 mr-1 flex shrink-0 items-center gap-1.5 rounded px-2 py-1 text-xs text-fg-muted hover:bg-surface-3 hover:text-fg cursor-pointer"
            onClick={() => useApp.getState().setPaletteOpen(true)}
          >
            <Search size={13} /> <kbd className="hidden font-mono text-2xs text-fg-subtle @[640px]:inline">Ctrl+Shift+P</kbd>
          </button>
        </div>
        <div className="relative min-h-0 flex-1">
          {tabs.length === 0 && (
            <Empty icon={<img src="/logo.svg" alt="" className="h-14 w-14" draggable={false} />} title="Welcome to Shellport">
              <p>Double-click a host to connect, or press Ctrl+Shift+P to find anything.</p>
              <div className="mt-4 flex flex-wrap justify-center gap-2">
                <Button variant="primary" onClick={() => useApp.getState().setHostEditor("new")}>
                  <Plus size={14} /> Add a host
                </Button>
                <Button onClick={() => useApp.getState().setImportOpen(true)}>Import hosts…</Button>
                <Button onClick={() => openTab({ kind: "local", title: "Local" })}>
                  <Terminal size={14} /> Local terminal
                </Button>
              </div>
            </Empty>
          )}
          {tabs.map((t) => (
            <div key={t.id} className={clsx("absolute inset-0", t.id === activeTab ? "visible" : "invisible")}>
              {(visited.has(t.id) || t.id === activeTab) && <TabContent t={t} active={t.id === activeTab} />}
            </div>
          ))}
        </div>
      </main>

      <HostEditor />
      <DbEditor />
      <ImportDialog />
      <HostKeyDialog />
      <AuthPromptDialog />
      <ForwardsDialog />
      <UnlockDialog />
      <NotesDialog />
      <CommandPalette />
      <RunDialog />
      <TransfersPanel />
      <TunnelsPanel />
      <VariablesPrompt />
      <Toasts />
    </div>
  );
}

/** Whether a tab belongs to a Production host or database (directly or via its SSH host). */
function tabProduction(t: Tab): boolean {
  const { hosts, dbs } = useApp.getState();
  if (t.kind === "db") {
    const d = dbs.find((x) => x.id === t.dbId);
    return !!d && (!!d.production || !!hosts.find((h) => h.id === d.viaHostId)?.production);
  }
  if (t.kind === "panes") return paneHosts(t.layout).some((id) => hosts.find((h) => h.id === id)?.production);
  if (t.kind === "activity") return false;
  if ("hostId" in t) return !!hosts.find((h) => h.id === t.hostId)?.production;
  if ("endpoint" in t) return !!endpointHost(t.endpoint, hosts)?.production;
  return false;
}

/** The colour of the host or database a tab belongs to, shown as a stripe so production stands out. */
function tabColor(t: Tab): string | null {
  const { hosts, dbs } = useApp.getState();
  if (t.kind === "db") return dbs.find((d) => d.id === t.dbId)?.color ?? null;
  if (t.kind === "panes") return paneHosts(t.layout).map((id) => hosts.find((h) => h.id === id)?.color).find(Boolean) ?? null;
  if (t.kind === "activity") return null;
  if ("hostId" in t) return hosts.find((h) => h.id === t.hostId)?.color ?? null;
  return null;
}

function RailButton({ title, active, onClick, children }: { title: string; active?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      title={title}
      aria-label={title}
      onClick={onClick}
      className={clsx(
        "flex h-9 w-9 shrink-0 items-center justify-center rounded-lg cursor-pointer",
        active ? "bg-surface-3 text-fg" : "text-fg-muted hover:bg-surface-3 hover:text-fg",
      )}
    >
      {children}
    </button>
  );
}

/** Opens the Tunnels panel; shown once there is a forward to see. */
function TunnelsButton() {
  const n = useApp((s) => s.forwards.length);
  const any = useApp((s) => s.hosts.some((h) => h.forwards.length > 0));
  if (!any && !n) return null;
  return (
    <button
      title="Tunnels"
      aria-label="Open tunnels"
      className="mb-1 mr-1 flex shrink-0 items-center gap-1.5 rounded px-2 py-1 text-xs text-fg-muted hover:bg-surface-3 hover:text-fg cursor-pointer"
      onClick={() => useApp.getState().setTunnelsOpen(true)}
    >
      <ArrowLeftRight size={13} className={n ? "text-accent-fg" : ""} />
      {n > 0 ? `${n} tunnel${n === 1 ? "" : "s"}` : "Tunnels"}
    </button>
  );
}

/** Opens the Transfers panel; shows how many are running or waiting. */
function TransfersButton() {
  const n = useApp((s) => activeTransfers(s.transfers));
  const any = useApp((s) => s.transfers.length > 0);
  if (!any) return null;
  return (
    <button
      title="Transfers"
      aria-label="Open transfers"
      className="mb-1 mr-1 flex shrink-0 items-center gap-1.5 rounded px-2 py-1 text-xs text-fg-muted hover:bg-surface-3 hover:text-fg cursor-pointer"
      onClick={() => useApp.getState().setTransfersOpen(true)}
    >
      <ArrowDownUp size={13} className={n ? "text-accent-fg" : ""} />
      {n > 0 ? `${n} transfer${n === 1 ? "" : "s"}` : "Transfers"}
    </button>
  );
}
