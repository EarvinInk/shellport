import clsx from "clsx";
import { AlertTriangle, ArrowLeft, ArrowRight, Copy, Database, Globe, Loader2, Play, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, formatBytes } from "../lib/ipc";
import type { Host, PortForward, TunnelView } from "../lib/types";
import { useApp } from "../store";
import { Badge, Button, Empty, IconButton, Modal } from "./ui";

export const FORWARD_KINDS: { value: PortForward["kind"]; label: string; hint: string }[] = [
  { value: "local", label: "Local", hint: "A port here opens something the server can reach (-L)" },
  { value: "remote", label: "Remote", hint: "A port on the server opens something on this computer (-R)" },
  { value: "dynamic", label: "SOCKS5", hint: "A SOCKS5 proxy here; connections come from the server (-D)" },
];

/** The two ends of a forward, with the arrow pointing where connections go. */
export function ForwardEnds({ f }: { f: { kind: string; localPort: number; remoteHost: string; remotePort: number } }) {
  return (
    <span className="flex min-w-0 items-center gap-2 font-mono text-sm">
      <span>{f.kind === "remote" ? "this computer" : "127.0.0.1"}:{f.localPort}</span>
      {f.kind === "remote" ? <ArrowLeft size={14} className="shrink-0 text-fg-subtle" /> : <ArrowRight size={14} className="shrink-0 text-fg-subtle" />}
      {f.kind === "dynamic" ? (
        <span className="flex items-center gap-1.5 text-fg-muted">
          <Globe size={13} /> anywhere (SOCKS5)
        </span>
      ) : (
        <span className="truncate text-fg-muted">
          {f.kind === "remote" && "server "}
          {f.remoteHost}:{f.remotePort}
        </span>
      )}
    </span>
  );
}

export async function toggleForward(host: Host, f: PortForward) {
  const st = useApp.getState();
  const on = st.forwards.some((x) => x.hostId === host.id && x.forwardId === f.id);
  const what = f.kind === "remote" ? `${host.name} port ${f.remotePort}` : f.kind === "dynamic" ? `SOCKS5 proxy on 127.0.0.1:${f.localPort}` : `127.0.0.1:${f.localPort}`;
  try {
    if (on) await api.forwardStop(host.id, f.id);
    else await api.forwardStart(host.id, f.id);
    st.toast(on ? `Stopped ${what}` : `Forwarding ${what}`, on ? undefined : "success");
    await st.refreshForwards();
  } catch (e) {
    st.error(e);
  }
}

function uptime(secs: number): string {
  if (secs < 60) return `${secs}s`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ${Math.floor((secs % 3600) / 60)}m`;
  return `${Math.floor(secs / 86400)}d ${Math.floor((secs % 86400) / 3600)}h`;
}

type Rates = Record<string, { up: number; down: number }>;

/** Every tunnel in one place. Traffic is only measured while this is open. */
export function TunnelsPanel() {
  const open = useApp((s) => s.tunnelsOpen);
  return open ? <Panel /> : null;
}

function Panel() {
  const hosts = useApp((s) => s.hosts);
  const setOpen = useApp((s) => s.setTunnelsOpen);
  const [running, setRunning] = useState<TunnelView[]>([]);
  const [rates, setRates] = useState<Rates>({});
  const [busy, setBusy] = useState<string | null>(null);
  const last = useRef<{ at: number; by: Record<string, TunnelView> } | null>(null);

  const load = async () => {
    const list = await api.tunnelsList().catch(() => null);
    if (!list) return;
    const now = performance.now();
    const prev = last.current;
    if (prev && now > prev.at) {
      const secs = (now - prev.at) / 1000;
      const r: Rates = {};
      for (const t of list) {
        const p = prev.by[t.id];
        if (p) r[t.id] = { up: Math.max(0, t.up - p.up) / secs, down: Math.max(0, t.down - p.down) / secs };
      }
      setRates(r);
    }
    last.current = { at: now, by: Object.fromEntries(list.map((t) => [t.id, t])) };
    setRunning(list);
  };
  useEffect(() => {
    load();
    const t = setInterval(() => document.visibilityState === "visible" && load(), 1000);
    return () => clearInterval(t);
  }, []);

  const name = (id: string) => hosts.find((h) => h.id === id)?.name ?? "?";
  const act = async (id: string, f: () => Promise<unknown>) => {
    setBusy(id);
    try {
      await f();
    } catch (e) {
      useApp.getState().error(e);
    }
    await load();
    setBusy(null);
  };
  const stopped = hosts.flatMap((h) => h.forwards.filter((f) => !running.some((t) => t.hostId === h.id && t.ownerId === f.id)).map((f) => ({ h, f })));

  return (
    <Modal
      title="Tunnels"
      onClose={() => setOpen(false)}
      width="max-w-4xl"
      footer={
        <>
          <span className="flex-1 text-xs text-fg-subtle">Local ports listen on 127.0.0.1 only. Add saved forwards in a host's settings.</span>
          <Button variant="primary" onClick={() => setOpen(false)}>
            Done
          </Button>
        </>
      }
    >
      {running.length + stopped.length === 0 && <Empty title="No tunnels">Add a port forward in a host's settings, or Ctrl+click an address in a terminal to open one.</Empty>}
      <div className="max-h-[60vh] space-y-4 overflow-y-auto">
        {running.length > 0 && (
          <div className="divide-y divide-border overflow-hidden rounded-xl border border-border">
            {running.map((t) => (
              <div key={t.id} className="bg-surface-1 px-4 py-2.5" data-tunnel={t.id}>
                <div className="flex items-center gap-3">
                  <span className={clsx("h-2 w-2 shrink-0 rounded-full", t.error ? "bg-warn" : "bg-ok")} />
                  <div className="min-w-0 flex-1">
                    <ForwardEnds f={t} />
                    <div className="mt-0.5 flex items-center gap-2 text-xs text-fg-subtle">
                      <span>{name(t.hostId)}</span>
                      {t.kind === "database" && (
                        <span className="flex items-center gap-1">
                          <Database size={11} /> {t.name}
                        </span>
                      )}
                      {t.kind === "local" && t.ownerId.startsWith("once-") && <span>one-off</span>}
                      <span>up {uptime(t.uptime)}</span>
                      <span>
                        {t.open} open · {t.total} total
                      </span>
                    </div>
                  </div>
                  <div className="w-56 shrink-0 text-right text-xs tabular-nums text-fg-muted">
                    <div>
                      ↓ {formatBytes(rates[t.id]?.down ?? 0)}/s · ↑ {formatBytes(rates[t.id]?.up ?? 0)}/s
                    </div>
                    <div className="text-fg-subtle">
                      {formatBytes(t.down)} received · {formatBytes(t.up)} sent
                    </div>
                  </div>
                  {t.kind !== "remote" && (
                    <IconButton
                      title="Copy local address"
                      onClick={() => navigator.clipboard.writeText(`${t.kind === "dynamic" ? "socks5://" : ""}127.0.0.1:${t.localPort}`).then(() => useApp.getState().toast("Address copied"))}
                    >
                      <Copy size={14} />
                    </IconButton>
                  )}
                  {t.kind === "database" ? (
                    <span className="w-20 text-center text-xs text-fg-subtle" title="Closes with its database tab">
                      in use
                    </span>
                  ) : (
                    <Button size="sm" className="w-20" disabled={busy === t.id} onClick={() => act(t.id, () => api.tunnelStop(t.id))}>
                      <Square size={13} /> Stop
                    </Button>
                  )}
                </div>
                {t.error && (
                  <div className="mt-1.5 flex items-start gap-1.5 pl-5 text-xs text-warn">
                    <AlertTriangle size={12} className="mt-0.5 shrink-0" /> <span className="break-words">{t.error}</span>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
        {stopped.length > 0 && (
          <div>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-fg-subtle">Saved, not running</h3>
            <div className="divide-y divide-border overflow-hidden rounded-xl border border-border">
              {stopped.map(({ h, f }) => (
                <div key={h.id + f.id} className="flex items-center gap-3 bg-surface-1 px-4 py-2.5">
                  <span className="h-2 w-2 shrink-0 rounded-full bg-fg-subtle" />
                  <div className="min-w-0 flex-1">
                    <ForwardEnds f={f} />
                    <div className="mt-0.5 text-xs text-fg-subtle">{h.name}</div>
                  </div>
                  {f.autoStart && <Badge tone="info">auto</Badge>}
                  <Button size="sm" variant="primary" className="w-20" disabled={busy === h.id + f.id} onClick={() => act(h.id + f.id, () => toggleForward(h, f))}>
                    {busy === h.id + f.id ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />} Start
                  </Button>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
