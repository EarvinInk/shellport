import { EyeOff } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { api, errMsg } from "../lib/ipc";
import { redactor, type Known } from "../lib/redact";
import { startStreamer } from "../lib/streamer";
import type { SystemInfo } from "../lib/types";
import { recentErrors, useApp } from "../store";
import { Button, Modal } from "./ui";

/** Every name Shellport knows that could identify you or a server. */
function useKnown(me: SystemInfo | null): Known {
  const hosts = useApp((s) => s.hosts);
  const dbs = useApp((s) => s.dbs);
  return useMemo(() => {
    const via = hosts.flatMap((h) => [...(h.forwards ?? []).map((f) => f.remoteHost), h.proxy?.type === "socks5" ? h.proxy.address : ""]);
    return {
      hosts: [...hosts.map((h) => h.hostname), ...dbs.filter((d) => d.engine !== "sqlite").map((d) => d.host), ...via, me?.hostname ?? ""].filter(Boolean),
      users: [...hosts.map((h) => h.username), ...dbs.map((d) => d.username), me?.user ?? ""].filter(Boolean),
    };
  }, [hosts, dbs, me]);
}

/** Runs streamer mode while it is on, with a button to turn it off. */
export function StreamerMode() {
  const on = useApp((s) => !!s.settings?.streamerMode);
  const [me, setMe] = useState<SystemInfo | null>(null);
  useEffect(() => {
    if (on) api.systemInfo().then(setMe, () => {});
  }, [on]);
  const known = useKnown(me);
  // Before the browser paints, so nothing shows for a moment.
  useLayoutEffect(() => (on ? startStreamer(known) : undefined), [on, known]);
  if (!on) return null;
  return (
    <button
      title="Streamer mode: addresses, host names and user names are covered. Click to turn it off."
      className="mb-1 mr-1 flex shrink-0 items-center gap-1.5 rounded px-2 py-1 text-xs hover:bg-surface-3 cursor-pointer text-accent-fg"
      onClick={() => toggleStreamer()}
    >
      <EyeOff size={13} /> Streaming
    </button>
  );
}

export async function toggleStreamer() {
  const { settings, saveSettings } = useApp.getState();
  if (settings) await saveSettings({ ...settings, streamerMode: !settings.streamerMode });
}

/** A report for bug reports, with private names replaced; shown before it goes anywhere. */
export function DiagnosticsDialog({ onClose }: { onClose: () => void }) {
  const { settings, hosts, dbs, vault, tabs, toast, error } = useApp();
  const [me, setMe] = useState<SystemInfo | null>(null);
  const [failed, setFailed] = useState("");
  useEffect(() => {
    api.systemInfo().then(setMe, (e) => setFailed(errMsg(e)));
  }, []);
  const known = useKnown(me);
  const report = useMemo(() => {
    if (!me) return failed;
    const count = (l: string[]) =>
      Object.entries(l.reduce<Record<string, number>>((n, x) => ({ ...n, [x]: (n[x] ?? 0) + 1 }), {}))
        .map(([k, n]) => `${n} ${k}`)
        .join(", ") || "none";
    // Names you gave to hosts and databases say as much as their addresses.
    const names = [...hosts, ...dbs].map((x) => x.name);
    const clean = redactor({ ...known, hosts: [...known.hosts, ...names] });
    const log = [...me.log, ...recentErrors()].sort();
    return clean(
      [
        `Shellport ${me.version} (${me.package})`,
        `System: ${me.os}, Linux ${me.kernel}, ${me.desktop || "unknown desktop"} on ${me.display || "unknown display"}, WebKitGTK ${me.webkit}`,
        `Hosts: ${count(hosts.map((h) => h.auth.type))}`,
        `Databases: ${count(dbs.map((d) => d.engine))}`,
        `Open tabs: ${count(tabs.map((t) => t.kind))}`,
        `Vault: ${vault.exists ? (vault.unlocked ? "unlocked" : "locked") : "none"}`,
        `Settings: ${JSON.stringify(settings)}`,
        "",
        `Messages (${log.length}):`,
        ...log,
      ].join("\n"),
    );
  }, [me, failed, known, settings, hosts, dbs, vault, tabs]);
  return (
    <Modal
      title="Diagnostic report"
      onClose={onClose}
      width="max-w-3xl"
      footer={
        <>
          <Button onClick={() => navigator.clipboard.writeText(report).then(() => toast("Report copied"), error)} disabled={!me}>
            Copy
          </Button>
          <Button variant="primary" disabled={!me} onClick={() => api.textSave("Save diagnostic report", "shellport-diagnostics.txt", report).then((p) => p && toast(`Saved ${p}`, "success"), error)}>
            Save to a file…
          </Button>
        </>
      }
    >
      <p className="mb-3 text-sm text-fg-muted">
        Addresses, host names and user names are replaced with stand-ins such as &lt;host-1&gt;. Nothing is sent anywhere. Read it before you share it: file names or error texts from a server can still say more than you want.
      </p>
      <textarea readOnly value={report} aria-label="Report" className="h-96 w-full rounded-md border border-border bg-surface-0 p-3 font-mono text-xs text-fg-muted outline-none" />
    </Modal>
  );
}
