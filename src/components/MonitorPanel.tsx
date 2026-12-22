import clsx from "clsx";
import { Search, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api, errMsg, formatBytes } from "../lib/ipc";
import type { MonitorSample } from "../lib/types";
import { useApp } from "../store";
import { Button, IconButton, Input } from "./ui";

const EVERY = 3000;
/** Points kept for the graphs (three minutes). */
const KEEP = 60;

interface Rates {
  /** 0-100: all cores together, then each one. */
  cpu: number[];
  iowait: number;
  steal: number;
  nets: { name: string; rx: number; tx: number }[];
  disks: { name: string; read: number; written: number }[];
  /** Percent of one core, by pid. */
  procs: Map<number, number> | null;
}

/** Two samples of ever-growing counters → what happened between them. */
export function rates(a: MonitorSample, b: MonitorSample): Rates | null {
  const secs = b.uptime - a.uptime;
  // Rebooted in between (or a different machine answered).
  if (secs <= 0 || a.cpus.length !== b.cpus.length) return null;
  const share = (x: number, whole: number) => (whole > 0 ? Math.min(100, Math.max(0, (x / whole) * 100)) : 0);
  const all = b.cpus[0].total - a.cpus[0].total;
  const per = (now: number, before: number | undefined) => (before === undefined ? 0 : Math.max(0, now - before) / secs);
  const cores = Math.max(1, b.cpus.length - 1);
  const before = a.processes && new Map(a.processes.map((p) => [p.pid, p.ticks]));
  return {
    cpu: b.cpus.map((c, i) => {
      const total = c.total - a.cpus[i].total;
      return share(total - (c.idle - a.cpus[i].idle) - (c.iowait - a.cpus[i].iowait), total);
    }),
    iowait: share(b.cpus[0].iowait - a.cpus[0].iowait, all),
    steal: share(b.cpus[0].steal - a.cpus[0].steal, all),
    nets: b.nets.map((n) => {
      const o = a.nets.find((x) => x.name === n.name);
      return { name: n.name, rx: per(n.rx, o?.rx), tx: per(n.tx, o?.tx) };
    }),
    disks: b.disks.map((d) => {
      const o = a.disks.find((x) => x.name === d.name);
      return { name: d.name, read: per(d.read, o?.read), written: per(d.written, o?.written) };
    }),
    procs:
      before && b.processes
        ? new Map(b.processes.map((p) => [p.pid, all > 0 && before.has(p.pid) ? (Math.max(0, p.ticks - before.get(p.pid)!) / all) * cores * 100 : 0]))
        : null,
  };
}

const sum = <T,>(l: T[], f: (x: T) => number) => l.reduce((n, x) => n + f(x), 0);
const rate = (n: number) => `${formatBytes(Math.round(n))}/s`;
const tone = (pct: number) => (pct >= 90 ? "bg-danger" : pct >= 75 ? "bg-warn" : "bg-accent");

function uptime(s: number): string {
  const d = Math.floor(s / 86400);
  const h = Math.floor(s / 3600) % 24;
  const m = Math.floor(s / 60) % 60;
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}

type View = "overview" | "processes" | "connections";

/** System monitor beside a terminal (M5.1): reads the server only while it is on screen. */
export function MonitorPanel({ hostId, active, onClose }: { hostId: string | null; active: boolean; onClose: () => void }) {
  const host = useApp((s) => s.hosts.find((h) => h.id === hostId));
  const [view, setView] = useState<View>("overview");
  const [sample, setSample] = useState<MonitorSample | null>(null);
  const [history, setHistory] = useState<Rates[]>([]);
  const [error, setError] = useState<string | null>(null);

  // A new server starts from nothing.
  useEffect(() => {
    setSample(null);
    setHistory([]);
    setError(null);
  }, [hostId]);

  useEffect(() => {
    if (!active) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let last: MonitorSample | null = null;
    const tick = async () => {
      timer = null;
      if (stop || document.hidden) return;
      let first = !last;
      try {
        const s = await api.monitorSample(hostId, view === "processes", view === "connections");
        if (stop) return;
        const r = last && rates(last, s);
        if (last && !r) first = true;
        last = s;
        setSample(s);
        setError(null);
        if (r) setHistory((h) => [...h.slice(1 - KEEP), r]);
      } catch (e) {
        if (stop) return;
        last = null;
        setError(errMsg(e));
      }
      // The second reading comes quickly, so rates appear at once.
      timer = setTimeout(tick, first ? 1000 : EVERY);
    };
    const wake = () => {
      if (!document.hidden && !timer) {
        last = null;
        void tick();
      }
    };
    void tick();
    document.addEventListener("visibilitychange", wake);
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [hostId, active, view]);

  const now = history[history.length - 1];
  return (
    <aside className="flex h-full w-80 shrink-0 flex-col border-l border-border bg-surface-1 text-xs" aria-label="System monitor">
      <div className="flex items-start gap-2 px-3 pb-2 pt-2.5">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium">{host?.name ?? (hostId ? "Server" : "This computer")}</div>
          <div className="truncate text-[11px] text-fg-subtle" title={sample ? `${sample.hostname} · ${sample.os} · Linux ${sample.kernel}` : undefined}>
            {sample ? `${sample.os} · up ${uptime(sample.uptime)}` : error ? "" : "Reading…"}
          </div>
        </div>
        <IconButton title="Close monitor" onClick={onClose}>
          <X size={14} />
        </IconButton>
      </div>
      <div className="mx-3 mb-2 flex rounded-md bg-surface-2 p-0.5" role="tablist">
        {(["overview", "processes", "connections"] as const).map((v) => (
          <button
            key={v}
            role="tab"
            aria-selected={view === v}
            onClick={() => setView(v)}
            className={clsx("flex-1 cursor-pointer rounded px-1.5 py-1 capitalize", view === v ? "bg-surface-4 text-fg" : "text-fg-muted hover:text-fg")}
          >
            {v}
          </button>
        ))}
      </div>
      {error && <div className="mx-3 mb-2 rounded-md border border-warn/40 bg-warn/10 px-2.5 py-2 text-warn">{error}</div>}
      {sample && (
        <div className={clsx("min-h-0 flex-1 overflow-y-auto px-3 pb-3", error && "opacity-50")}>
          {view === "overview" && <Overview s={sample} now={now} history={history} />}
          {view === "processes" && <Processes s={sample} cpu={now?.procs ?? null} />}
          {view === "connections" && <Connections s={sample} />}
        </div>
      )}
    </aside>
  );
}

function Section({ title, value, children }: { title: string; value?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="mb-4">
      <div className="mb-1.5 flex items-baseline justify-between gap-2">
        <h3 className="text-[11px] font-semibold uppercase tracking-wider text-fg-subtle">{title}</h3>
        <span className="truncate font-mono text-[11px] text-fg-muted">{value}</span>
      </div>
      {children}
    </section>
  );
}

function Bar({ pct, label }: { pct: number; label: string }) {
  return (
    <div className="h-1.5 overflow-hidden rounded-full bg-surface-3" role="meter" aria-label={label} aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
      <div className={clsx("h-full rounded-full", tone(pct))} style={{ width: `${pct}%` }} />
    </div>
  );
}

/** Newest value at the right edge; `max` fixes the scale (otherwise the highest point does). */
function Graph({ lines, max, label }: { lines: { values: number[]; color: string }[]; max?: number; label: string }) {
  const top = max ?? Math.max(1024, ...lines.flatMap((l) => l.values));
  const x = (i: number, n: number) => 100 - ((n - 1 - i) / (KEEP - 1)) * 100;
  return (
    <svg viewBox="0 0 100 32" preserveAspectRatio="none" className="mb-1.5 h-12 w-full rounded-md bg-surface-2" role="img" aria-label={label}>
      {lines.map(({ values: v, color }, k) => {
        if (v.length < 2) return null;
        const pts = v.map((y, i) => `${x(i, v.length).toFixed(2)},${(31 - (Math.min(y, top) / top) * 29).toFixed(2)}`);
        return (
          <g key={k}>
            {k === 0 && <polygon points={`${x(0, v.length).toFixed(2)},32 ${pts.join(" ")} 100,32`} fill={color} opacity={0.15} />}
            <polyline points={pts.join(" ")} fill="none" stroke={color} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
          </g>
        );
      })}
    </svg>
  );
}

const MAIN = "var(--color-accent)";
const SECOND = "var(--color-ok)";

function Overview({ s, now, history }: { s: MonitorSample; now?: Rates; history: Rates[] }) {
  const cores = s.cpus.length - 1;
  const used = s.mem.total - s.mem.available;
  const swap = s.mem.swapTotal - s.mem.swapFree;
  const nets = now?.nets.filter((n) => n.rx + n.tx > 0 || now.nets.length < 4).sort((a, b) => b.rx + b.tx - a.rx - a.tx) ?? [];
  const pct = (a: number, b: number) => (b > 0 ? (a / b) * 100 : 0);
  return (
    <>
      <Section title="CPU" value={now ? `${Math.round(now.cpu[0])}%` : "…"}>
        <Graph label="CPU over the last three minutes" max={100} lines={[{ values: history.map((h) => h.cpu[0]), color: MAIN }]} />
        {cores > 1 && now && (
          <div className="mb-1.5 flex h-4 items-end gap-px" aria-hidden title="Each core">
            {now.cpu.slice(1).map((c, i) => (
              <div key={i} className="flex h-full min-w-0 flex-1 items-end rounded-sm bg-surface-3">
                <div className={clsx("w-full rounded-sm", tone(c))} style={{ height: `${Math.max(c, 4)}%` }} />
              </div>
            ))}
          </div>
        )}
        <div className="text-fg-muted" title="Average number of busy tasks over 1, 5 and 15 minutes">
          Load {s.load.map((l) => l.toFixed(2)).join(" · ")} on {cores} core{cores === 1 ? "" : "s"}
        </div>
        {now && now.iowait >= 5 && <div className="text-warn">Waiting for disks {Math.round(now.iowait)}% of the time</div>}
        {now && now.steal >= 5 && <div className="text-warn">The host machine is taking {Math.round(now.steal)}% (steal)</div>}
      </Section>
      <Section title="Memory" value={`${formatBytes(used)} of ${formatBytes(s.mem.total)}`}>
        <Bar label="Memory used" pct={pct(used, s.mem.total)} />
        {s.mem.swapTotal > 0 && (
          <div className="mt-2">
            <div className="mb-1 flex justify-between text-fg-muted">
              <span>Swap</span>
              <span className="font-mono text-[11px]">
                {formatBytes(swap)} of {formatBytes(s.mem.swapTotal)}
              </span>
            </div>
            <Bar label="Swap used" pct={pct(swap, s.mem.swapTotal)} />
          </div>
        )}
      </Section>
      <Section title="Disks" value={now && `read ${rate(sum(now.disks, (d) => d.read))} · write ${rate(sum(now.disks, (d) => d.written))}`}>
        {s.filesystems.map((f) => (
          <div key={f.device + f.mount} className="mb-2" title={`${f.device}: ${formatBytes(f.available)} free`}>
            <div className="mb-1 flex justify-between gap-2 text-fg-muted">
              <span className="truncate font-mono text-[11px]">{f.mount}</span>
              <span className="shrink-0 font-mono text-[11px]">
                {formatBytes(f.used)} of {formatBytes(f.total)}
              </span>
            </div>
            <Bar label={`Used on ${f.mount}`} pct={pct(f.used, f.used + f.available)} />
          </div>
        ))}
      </Section>
      <Section title="Network" value={now && `↓ ${rate(sum(now.nets, (n) => n.rx))} · ↑ ${rate(sum(now.nets, (n) => n.tx))}`}>
        <Graph
          label="Network over the last three minutes"
          lines={[
            { values: history.map((h) => sum(h.nets, (n) => n.rx)), color: MAIN },
            { values: history.map((h) => sum(h.nets, (n) => n.tx)), color: SECOND },
          ]}
        />
        {nets.slice(0, 5).map((n) => (
          <div key={n.name} className="flex justify-between gap-2 text-fg-muted">
            <span className="truncate font-mono text-[11px]">{n.name}</span>
            <span className="shrink-0 font-mono text-[11px]">
              <span style={{ color: MAIN }}>↓</span> {rate(n.rx)} <span style={{ color: SECOND }}>↑</span> {rate(n.tx)}
            </span>
          </div>
        ))}
      </Section>
    </>
  );
}

function Filter({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <div className="relative mb-2">
      <Search size={12} className="absolute left-2 top-2 text-fg-subtle" />
      <Input className="h-7 pl-7 text-xs" value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} aria-label={placeholder} />
    </div>
  );
}

const ROWS = 100;

function Processes({ s, cpu }: { s: MonitorSample; cpu: Map<number, number> | null }) {
  const [q, setQ] = useState("");
  const [by, setBy] = useState<"cpu" | "memory">("cpu");
  const list = useMemo(() => {
    const ql = q.toLowerCase();
    const l = (s.processes ?? []).filter((p) => !ql || [p.name, p.command, p.user, String(p.pid)].some((x) => x.toLowerCase().includes(ql)));
    const c = (pid: number) => cpu?.get(pid) ?? 0;
    return l.sort((a, b) => (by === "cpu" ? c(b.pid) - c(a.pid) : 0) || b.memory - a.memory);
  }, [s, cpu, q, by]);
  if (!s.processes) return <div className="text-fg-subtle">Reading…</div>;
  const head = (k: typeof by, label: string) => (
    <Button size="sm" variant="ghost" className={clsx("h-6 px-1 text-[11px]", by === k && "text-fg")} aria-pressed={by === k} onClick={() => setBy(k)}>
      {label}
      {by === k && " ↓"}
    </Button>
  );
  return (
    <>
      <Filter value={q} onChange={setQ} placeholder="Filter by name, user or PID" />
      <div className="mb-1 flex items-center text-[11px] text-fg-subtle">
        <span className="flex-1">
          {list.length} process{list.length === 1 ? "" : "es"}
        </span>
        {head("cpu", "CPU")}
        {head("memory", "Memory")}
      </div>
      {list.slice(0, ROWS).map((p) => (
        <div key={p.pid} className="flex items-center gap-2 border-t border-border/60 py-1" title={`${p.command || p.name}\nPID ${p.pid}`}>
          <div className="min-w-0 flex-1">
            <div className="truncate">{p.name}</div>
            <div className="truncate text-[11px] text-fg-subtle">
              {p.pid} · {p.user || "?"}
              {p.state === "Z" && <span className="text-warn"> · zombie</span>}
              {p.state === "D" && <span className="text-warn"> · waiting for disk</span>}
            </div>
          </div>
          <span className="w-12 text-right font-mono text-[11px]">{cpu ? `${(cpu.get(p.pid) ?? 0).toFixed(1)}%` : "…"}</span>
          <span className="w-16 text-right font-mono text-[11px] text-fg-muted">{formatBytes(p.memory)}</span>
        </div>
      ))}
      {list.length > ROWS && <div className="pt-2 text-fg-subtle">Showing the first {ROWS}. Filter to see others.</div>}
    </>
  );
}

function Connections({ s }: { s: MonitorSample }) {
  const [q, setQ] = useState("");
  const all = s.connections;
  const list = useMemo(() => {
    const ql = q.toLowerCase();
    const l = (all ?? []).filter((c) => !ql || [c.local, c.peer, c.process ?? "", c.state, c.proto].some((x) => x.toLowerCase().includes(ql)));
    const port = (a: string) => Number(a.slice(a.lastIndexOf(":") + 1)) || 0;
    return {
      listening: l.filter((c) => c.state === "LISTEN").sort((a, b) => port(a.local) - port(b.local)),
      open: l.filter((c) => c.state !== "LISTEN").sort((a, b) => Number(b.state === "ESTABLISHED") - Number(a.state === "ESTABLISHED") || port(a.local) - port(b.local)),
    };
  }, [all, q]);
  if (!all) return <div className="text-fg-subtle">Reading…</div>;
  return (
    <>
      <Filter value={q} onChange={setQ} placeholder="Filter by address, port or program" />
      <Section title="Listening" value={list.listening.length}>
        {list.listening.slice(0, ROWS).map((c, i) => (
          <div key={i} className="flex justify-between gap-2 border-t border-border/60 py-1">
            <span className="truncate font-mono text-[11px]">{c.local}</span>
            <span className="shrink-0 text-fg-subtle">
              {c.process && <span className="text-fg-muted">{c.process} · </span>}
              {c.proto}
            </span>
          </div>
        ))}
      </Section>
      <Section title="Connections" value={list.open.length}>
        {list.open.slice(0, ROWS).map((c, i) => (
          <div key={i} className="border-t border-border/60 py-1">
            <div className="truncate font-mono text-[11px]" title={`${c.local} → ${c.peer}`}>
              {c.local} → {c.peer}
            </div>
            <div className="text-[11px] text-fg-subtle">
              {c.process && <span className="text-fg-muted">{c.process} · </span>}
              {c.proto} · {c.state.toLowerCase()}
            </div>
          </div>
        ))}
        {list.open.length > ROWS && <div className="pt-2 text-fg-subtle">Showing the first {ROWS}. Filter to see others.</div>}
      </Section>
      {!all.some((c) => c.process) && <div className="text-fg-subtle">Program names show only for your own processes, and need the ss tool on the server.</div>}
    </>
  );
}
