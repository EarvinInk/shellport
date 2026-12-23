import clsx from "clsx";
import { ArrowLeftRight, Box, FileUp, FolderOpen, NotebookPen, Pencil, Plus, Search, Server, SquareTerminal, Terminal, Unplug } from "lucide-react";
import { useMemo, useState } from "react";
import { endpointFor, type ContainerEngine } from "../lib/endpoint";
import { api } from "../lib/ipc";
import type { Host } from "../lib/types";
import { useApp } from "../store";
import { IconButton, Input, ProdBadge } from "./ui";

export function openSsh(h: Host) {
  useApp.getState().openTab({ kind: "ssh", title: h.name, hostId: h.id });
}
export function openSftp(h: Host) {
  useApp.getState().openTab({ kind: "sftp", title: `${h.name} · files`, hostId: h.id }, { unique: true });
}
export function openDocker(place: string, name: string, engine: ContainerEngine = "docker") {
  useApp.getState().openTab({ kind: "docker", title: `${name} · ${engine}`, endpoint: endpointFor(engine, place) }, { unique: true });
}

function authLabel(h: Host) {
  switch (h.auth.type) {
    case "password":
      return "password";
    case "vault_key":
      return "vault key";
    case "key_file":
      return "key file";
    case "agent":
      return "agent";
  }
}

export function HostsSidebar() {
  const { hosts, setHostEditor, setImportOpen, openTab } = useApp();
  const [q, setQ] = useState("");
  const groups = useMemo(() => {
    const ql = q.toLowerCase();
    const m = new Map<string, Host[]>();
    for (const h of hosts) {
      if (ql && ![h.name, h.hostname, h.username, h.group, ...h.tags].some((s) => s?.toLowerCase().includes(ql))) continue;
      const g = h.group || "Hosts";
      m.set(g, [...(m.get(g) ?? []), h]);
    }
    return [...m.entries()];
  }, [hosts, q]);

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between px-3 pb-2 pt-3">
        <span className="text-xs font-semibold uppercase tracking-wider text-fg-subtle">Hosts</span>
        <div className="flex">
          <IconButton title="Import from ~/.ssh/config" onClick={() => setImportOpen(true)}>
            <FileUp size={15} />
          </IconButton>
          <IconButton title="New host" onClick={() => setHostEditor("new")}>
            <Plus size={16} />
          </IconButton>
        </div>
      </div>
      <div className="px-3 pb-2">
        <div className="relative">
          <Search size={14} className="absolute left-2 top-2 text-fg-subtle" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter hosts" className="pl-7" />
        </div>
      </div>
      <button
        onClick={() => openTab({ kind: "local", title: "Local" })}
        className="mx-2 mb-2 flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-fg-muted hover:bg-surface-3 hover:text-fg cursor-pointer"
      >
        <Terminal size={15} /> Local terminal
      </button>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {groups.length === 0 && (
          <div className="px-2 py-6 text-center text-sm text-fg-subtle">
            {hosts.length === 0 ? "No hosts yet. Add one or import your ~/.ssh/config." : "No matches"}
          </div>
        )}
        {groups.map(([g, list]) => (
          <div key={g} className="mb-2">
            <div className="px-2 py-1 text-2xs font-semibold uppercase tracking-wider text-fg-subtle">{g}</div>
            {list.map((h) => (
              <HostRow key={h.id} h={h} />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

function HostRow({ h }: { h: Host }) {
  const { setHostEditor, toast, error, setForwardsHost, setNotesHost } = useApp();
  const activeFwd = useApp((st) => st.forwards.filter((f) => f.hostId === h.id).length);
  const up = useApp((st) => st.hostStatus[h.id]);
  const statusOn = useApp((st) => st.settings?.hostStatusChecks ?? true);
  return (
    <div
      className="group relative flex select-none items-center gap-2 rounded-md px-2 py-1.5 hover:bg-surface-3 cursor-pointer"
      onDoubleClick={() => openSsh(h)}
      title="Double-click to connect"
    >
      <div
        className={clsx("relative flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-surface-3 text-fg-muted")}
        style={h.color ? { background: h.color + "33", color: h.color } : undefined}
      >
        <Server size={14} />
        {statusOn && up !== undefined && up !== null && (
          <span
            className={clsx("absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-surface-1", up ? "bg-ok" : "bg-danger")}
            title={up ? "Reachable" : "Not reachable right now"}
          />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 text-sm">
          <span className="truncate">{h.name}</span>
          {h.production && <ProdBadge />}
          {h.notes && <NotebookPen size={11} className="shrink-0 text-fg-subtle" aria-label="Has notes" />}
        </div>
        <div className="truncate text-2xs text-fg-subtle">
          {h.username}@{h.hostname}
          {h.port !== 22 ? `:${h.port}` : ""} · {authLabel(h)}
          {activeFwd > 0 && <span className="ml-1 text-ok">· {activeFwd} fwd</span>}
        </div>
      </div>
      {/* Overlay the actions so they never squeeze the name (as on database rows). */}
      <div className="absolute right-1 top-1/2 hidden -translate-y-1/2 rounded-md bg-surface-3 pl-1 shadow-[-8px_0_8px_var(--color-surface-3)] group-hover:flex group-focus-within:flex"
        // A double-click here is two clicks on one button: act once, and don't open a terminal from the row too.
        onClickCapture={(e) => e.detail > 1 && e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        <IconButton title="Open terminal" onClick={() => openSsh(h)}>
          <SquareTerminal size={14} />
        </IconButton>
        <IconButton title="Files (SFTP)" onClick={() => openSftp(h)}>
          <FolderOpen size={14} />
        </IconButton>
        <IconButton title="Port forwards" onClick={() => setForwardsHost(h.id)}>
          <ArrowLeftRight size={14} />
        </IconButton>
        <IconButton title="Docker" onClick={() => openDocker(h.id, h.name)}>
          <Box size={14} />
        </IconButton>
        <IconButton
          title="Disconnect"
          onClick={() =>
            api
              .hostDisconnect(h.id)
              .then(() => toast(`Disconnected ${h.name}`))
              .catch(error)
          }
        >
          <Unplug size={14} />
        </IconButton>
        <IconButton title="Notes" onClick={() => setNotesHost(h.id)}>
          <NotebookPen size={14} />
        </IconButton>
        <IconButton title="Edit" onClick={() => setHostEditor(h)}>
          <Pencil size={14} />
        </IconButton>
      </div>
    </div>
  );
}

export function DockerSidebar() {
  const { hosts } = useApp();
  const [engine, setEngine] = useState<ContainerEngine>(() => (localStorage.getItem("shellport.engine") === "podman" ? "podman" : "docker"));
  const pick = (e: ContainerEngine) => {
    localStorage.setItem("shellport.engine", e);
    setEngine(e);
  };
  const podman = engine === "podman";
  return (
    <div className="flex h-full flex-col">
      <div className="px-3 pb-2 pt-3 text-xs font-semibold uppercase tracking-wider text-fg-subtle">Containers</div>
      <div className="mx-3 mb-2 flex rounded-md bg-surface-2 p-0.5 text-xs" role="tablist" aria-label="Container engine">
        {(["docker", "podman"] as const).map((e) => (
          <button key={e} role="tab" aria-selected={engine === e} onClick={() => pick(e)} className={clsx("flex-1 cursor-pointer rounded px-2 py-1 capitalize", engine === e ? "bg-surface-4 text-fg" : "text-fg-muted hover:text-fg")}>
            {e}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2">
        <EndpointRow name="Local" detail={podman ? "Your own containers" : "unix:///var/run/docker.sock"} onClick={() => openDocker("local", "Local", engine)} />
        <div className="px-2 pb-1 pt-3 text-2xs font-semibold uppercase tracking-wider text-fg-subtle">Over SSH</div>
        {hosts.length === 0 && <div className="px-2 text-sm text-fg-subtle">Add an SSH host to manage its containers.</div>}
        {hosts.map((h) => (
          <EndpointRow key={h.id} name={h.name} detail={podman ? `${h.hostname} · containers of ${h.username}` : `${h.hostname} · ${h.dockerSocket || "/var/run/docker.sock"}`} onClick={() => openDocker(h.id, h.name, engine)} />
        ))}
      </div>
    </div>
  );
}

function EndpointRow({ name, detail, onClick }: { name: string; detail: string; onClick: () => void }) {
  return (
    <button onClick={onClick} title={`${name}\n${detail}`} className="flex w-full select-none items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-surface-3 cursor-pointer">
      <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-accent/15 text-accent-fg">
        <Box size={14} />
      </div>
      <div className="min-w-0">
        <div className="truncate text-sm">{name}</div>
        <div className="truncate text-2xs text-fg-subtle">{detail}</div>
      </div>
    </button>
  );
}
