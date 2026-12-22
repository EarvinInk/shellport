import { ask } from "@tauri-apps/plugin-dialog";
import clsx from "clsx";
import { AlertTriangle, KeyRound } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../lib/ipc";
import type { AlgorithmCatalog, Algorithms, Host, KeyFileInfo } from "../lib/types";
import { useApp } from "../store";
import { Button, Checkbox, Field, Input, Select } from "./ui";

type Set = <K extends keyof Host>(k: K, v: Host[K]) => void;

const Note = ({ children }: { children: React.ReactNode }) => (
  <div className="flex items-start gap-2 rounded-lg border border-warn/30 bg-warn/10 px-3 py-2 text-xs text-warn">
    <AlertTriangle size={13} className="mt-0.5 shrink-0" />
    <span className="flex-1">{children}</span>
  </div>
);

/** Direct, jump host, SOCKS5 or ProxyCommand, and the pre-connect command. */
export function RouteFields({ h, setH, hosts }: { h: Host; setH: (f: (p: Host) => Host) => void; hosts: Host[] }) {
  const secrets = useApp((s) => s.secrets).filter((s) => s.kind === "password");
  const unlocked = useApp((s) => s.vault.unlocked);
  const [jump, setJump] = useState(false);
  const route = h.proxy?.type ?? (h.jumpHostId || jump ? "jump" : "direct");
  const choose = (r: string) => {
    setJump(r === "jump");
    setH((p) => ({
      ...p,
      jumpHostId: r === "jump" ? p.jumpHostId : null,
      proxy: r === "socks5" ? { type: "socks5", address: "127.0.0.1", port: 1080 } : r === "command" ? { type: "command", command: "" } : null,
    }));
  };
  const p = h.proxy;
  return (
    <div className="mt-4 space-y-4">
      <div className="grid grid-cols-2 gap-4">
        <Field label="Route">
          <Select value={route} onChange={(e) => choose(e.target.value)}>
            <option value="direct">Direct</option>
            <option value="jump">Through a jump host (ProxyJump)</option>
            <option value="socks5">Through a SOCKS5 proxy</option>
            <option value="command">Through a command (ProxyCommand)</option>
          </Select>
        </Field>
        {route === "jump" && (
          <Field label="Jump host">
            <Select value={h.jumpHostId ?? ""} onChange={(e) => setH((x) => ({ ...x, jumpHostId: e.target.value || null }))}>
              <option value="">— select host —</option>
              {hosts
                .filter((x) => x.id !== h.id)
                .map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                  </option>
                ))}
            </Select>
          </Field>
        )}
        {p?.type === "command" && (
          <Field label="ProxyCommand" hint="Run without a shell. %h host, %p port, %r user.">
            <Input className="font-mono" value={p.command} onChange={(e) => setH((x) => ({ ...x, proxy: { ...p, command: e.target.value } }))} placeholder="cloudflared access ssh --hostname %h" />
          </Field>
        )}
        {p?.type === "socks5" && (
          <div className="grid grid-cols-[1fr_6rem] gap-2">
            <Field label="Proxy address">
              <Input value={p.address} onChange={(e) => setH((x) => ({ ...x, proxy: { ...p, address: e.target.value } }))} />
            </Field>
            <Field label="Port">
              <Input type="number" value={p.port} onChange={(e) => setH((x) => ({ ...x, proxy: { ...p, port: Number(e.target.value) || 0 } }))} />
            </Field>
          </div>
        )}
      </div>
      {p?.type === "socks5" && (
        <div className="grid grid-cols-2 gap-4">
          <Field label="Proxy user name (optional)">
            <Input value={p.username ?? ""} onChange={(e) => setH((x) => ({ ...x, proxy: { ...p, username: e.target.value || null } }))} />
          </Field>
          <Field label="Proxy password (from vault)" hint={!unlocked ? "Unlock the vault to pick one" : undefined}>
            <Select disabled={!unlocked} value={p.passwordSecretId ?? ""} onChange={(e) => setH((x) => ({ ...x, proxy: { ...p, passwordSecretId: e.target.value || null } }))}>
              <option value="">— none —</option>
              {secrets.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </Select>
          </Field>
        </div>
      )}
      <Field
        label="Run before connecting (optional)"
        hint="A program on this computer, such as a VPN check. If it fails, Shellport doesn't connect and shows its output. It gets SHELLPORT_HOST, SHELLPORT_HOSTNAME, SHELLPORT_PORT and SHELLPORT_USER."
      >
        <Input className="font-mono" value={h.preConnect ?? ""} onChange={(e) => setH((x) => ({ ...x, preConnect: e.target.value || null }))} placeholder="~/bin/check-vpn" />
      </Field>
    </div>
  );
}

/** Notes about a key file: security keys, certificates, open permissions. */
export function KeyFileNotes({ path }: { path: string }) {
  const [info, setInfo] = useState<KeyFileInfo | null>(null);
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      api
        .keyFileInfo(path)
        .then((i) => live && setInfo(i))
        .catch(() => {});
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [path]);
  if (!info || !path.trim()) return null;
  return (
    <div className="space-y-2">
      {!info.exists && <Note>There is no file at this path.</Note>}
      {info.tooOpen && (
        <div className="flex items-center gap-3">
          <div className="flex-1">
            <Note>Other users on this computer can read this key; OpenSSH refuses such keys.</Note>
          </div>
          <Button size="sm" onClick={() => api.keyFileFix(path).then(setInfo).catch(useApp.getState().error)}>
            Make private
          </Button>
        </div>
      )}
      {info.hardware && (
        <p className="text-xs text-fg-subtle">
          This key is on a FIDO2 security key. Shellport uses it through ssh-agent: run <code className="rounded bg-surface-3 px-1">ssh-add {path}</code> first, and touch the key when it blinks.
        </p>
      )}
      {info.certificate && <p className="text-xs text-fg-subtle">Certificate found next to it: {info.certificate}</p>}
    </div>
  );
}

/** One-click key login, for hosts that don't use a vault key yet. */
export function KeySetup({ h, save, onDone }: { h: Host; save: () => Promise<Host | null>; onDone: (h: Host) => void }) {
  const { vault, setUnlockPrompt, toast, error, refreshHosts, refreshSecrets } = useApp();
  const [busy, setBusy] = useState(false);
  const run = async () => {
    if (!vault.unlocked) return setUnlockPrompt(true);
    const ok = await ask(
      `Shellport will save this host, make a new key in your vault, add it to ~/.ssh/authorized_keys for ${h.username || "the user"} on ${h.hostname}, check that it works, and then use it for this host.\n\nThe server's settings and your other keys stay as they are.`,
      { title: "Set up key login?", okLabel: "Set up", cancelLabel: "Cancel" },
    );
    if (!ok) return;
    setBusy(true);
    try {
      const saved = await save();
      if (!saved) return;
      const next = await api.keySetup(saved.id);
      await Promise.all([refreshHosts(), refreshSecrets()]);
      onDone(next);
      toast(`${next.name} now logs in with its own key`, "success");
    } catch (e) {
      error(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex items-center gap-3 rounded-lg border border-border bg-surface-1 px-3 py-2.5">
      <KeyRound size={15} className="shrink-0 text-accent" />
      <span className="flex-1 text-xs text-fg-muted">Switch to key login: makes a key in the vault and adds it to the server, using the login above once.</span>
      <Button size="sm" onClick={run} disabled={busy || !h.hostname}>
        {busy ? "Setting up…" : "Set up key login"}
      </Button>
    </div>
  );
}

export function SharingFields({ h, set }: { h: Host; set: Set }) {
  return (
    <div className="mt-4 space-y-3">
      <div className="space-y-1.5">
        <Checkbox label="Forward my ssh-agent" checked={!!h.agentForward} onChange={(v) => set("agentForward", v)} />
        {h.agentForward ? (
          <Note>While you are connected, anyone with root on this server can log in elsewhere with your agent's keys. Turn this on only for servers you fully trust; a jump host is safer for reaching other machines.</Note>
        ) : (
          <span className="block pl-6 text-xs text-fg-subtle">Lets ssh and git on the server use the keys on this computer.</span>
        )}
      </div>
      <div className="space-y-1.5">
        <Checkbox label="Forward X11" checked={!!h.x11Forward} onChange={(v) => set("x11Forward", v)} />
        {h.x11Forward ? (
          <Note>Graphical programs on this server get full access to your display: they can read what you type and see other windows. Only for servers you fully trust.</Note>
        ) : (
          <span className="block pl-6 text-xs text-fg-subtle">Shows the server's graphical programs on this computer.</span>
        )}
      </div>
    </div>
  );
}

const RISK = { strong: ["Strong", "text-ok"], ok: ["OK", "text-fg-muted"], weak: ["Outdated", "text-danger"] } as const;
const LISTS = [
  ["kex", "Key exchange"],
  ["hostKeys", "Server key"],
  ["ciphers", "Encryption"],
  ["macs", "Integrity"],
] as const;

export function AlgorithmFields({ value, onChange }: { value?: Algorithms; onChange: (a: Algorithms) => void }) {
  const [all, setAll] = useState<AlgorithmCatalog | null>(null);
  const a = value ?? { preset: "default" };
  useEffect(() => {
    api.algorithmCatalog().then(setAll).catch(() => {});
  }, []);
  const choose = (preset: Algorithms["preset"]) => {
    if (preset !== "custom" || !all) return onChange({ preset });
    // Start from everything that isn't outdated.
    const ok = (l: AlgorithmCatalog["kex"]) => l.filter((x) => x.risk !== "weak").map((x) => x.name);
    onChange({ preset, kex: ok(all.kex), hostKeys: ok(all.hostKeys), ciphers: ok(all.ciphers), macs: ok(all.macs) });
  };
  return (
    <div className="mt-4 space-y-3">
      <Field label="Algorithms">
        <Select value={a.preset} onChange={(e) => choose(e.target.value as Algorithms["preset"])}>
          <option value="default">Default: modern algorithms</option>
          <option value="secure">Secure: only the strongest</option>
          <option value="compatible">Compatible: also outdated ones, for old servers</option>
          <option value="custom">Custom</option>
        </Select>
      </Field>
      {a.preset === "compatible" && <Note>Allows SHA-1, CBC and 3DES when the server offers nothing better. They can be broken by a determined attacker; use this only for equipment that can't be updated.</Note>}
      {a.preset === "custom" && all && (
        <div className="grid grid-cols-2 gap-3">
          {LISTS.map(([key, label]) => (
            <fieldset key={key} className="rounded-lg border border-border px-3 py-2">
              <legend className="px-1 text-xs text-fg-subtle">{label}</legend>
              {all[key].map((x) => {
                const on = a[key]?.includes(x.name) ?? false;
                return (
                  <label key={x.name} className="flex cursor-pointer items-center gap-2 py-0.5 text-xs">
                    <input
                      type="checkbox"
                      className="accent-[var(--color-accent)]"
                      checked={on}
                      onChange={() => onChange({ ...a, [key]: on ? a[key]!.filter((n) => n !== x.name) : [...(a[key] ?? []), x.name] })}
                    />
                    <span className="min-w-0 flex-1 truncate font-mono" title={x.name}>
                      {x.name}
                    </span>
                    <span className={clsx("text-[10px]", RISK[x.risk][1])}>{RISK[x.risk][0]}</span>
                  </label>
                );
              })}
            </fieldset>
          ))}
        </div>
      )}
    </div>
  );
}
