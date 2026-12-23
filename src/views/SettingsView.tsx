import clsx from "clsx";
import { Monitor, Moon, Sun } from "lucide-react";
import { useState, type ReactNode } from "react";
import { BackupSection } from "../components/BackupSection";
import { DiagnosticsDialog } from "../components/Privacy";
import { THEMES } from "../components/TerminalView";
import { Button, Checkbox, Field, Input, Select } from "../components/ui";
import type { Settings } from "../lib/types";
import { useApp } from "../store";

const THEME_NAMES: Record<string, string> = {
  "shellport-dark": "Shellport dark",
  "shellport-light": "Shellport light",
  "solarized-dark": "Solarized dark",
  dracula: "Dracula",
  light: "One light",
};
const SCALES = [80, 90, 100, 110, 125, 150, 175, 200];

function Section({ title, about, children }: { title: string; about?: string; children: ReactNode }) {
  return (
    <section className="space-y-4 border-t border-border pt-7 first:border-t-0 first:pt-0">
      <div>
        <h2 className="text-base font-semibold">{title}</h2>
        {about && <p className="mt-0.5 text-xs text-fg-subtle">{about}</p>}
      </div>
      {children}
    </section>
  );
}

/** A checkbox with an explanation under it. */
function Option({ label, hint, checked, onChange }: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex flex-col gap-1">
      <Checkbox label={label} checked={checked} onChange={onChange} />
      {hint && <span className="pl-6 text-xs text-fg-subtle">{hint}</span>}
    </div>
  );
}

export function SettingsView() {
  const { settings, saveSettings } = useApp();
  /** Changes not saved yet, on top of the saved settings. */
  const [draft, setDraft] = useState<Partial<Settings>>({});
  const [report, setReport] = useState(false);
  if (!settings) return null;
  const s = { ...settings, ...draft };
  const dirty = (Object.keys(draft) as (keyof Settings)[]).some((k) => draft[k] !== settings[k]);
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const save = async () => {
    await saveSettings(s);
    // Keep only what wasn't saved (an error, or a change made meanwhile).
    const now = useApp.getState().settings!;
    setDraft((d) => Object.fromEntries(Object.entries(d).filter(([k, v]) => now[k as keyof Settings] !== v)));
  };
  /** Theme and size show at once, so they are saved at once. */
  const setNow = <K extends keyof Settings>(k: K, v: Settings[K]) => saveSettings({ ...settings, [k]: v }, true);
  return (
    <div className="flex h-full flex-col">
      <div className="@container min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-2xl space-y-8 p-6">
          <Section title="Appearance">
            <div className="grid gap-4 @[480px]:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-fg-muted" id="theme-label">
                  Theme
                </span>
                <div role="radiogroup" aria-labelledby="theme-label" className="flex h-9 rounded-md border border-border bg-surface-1 p-0.5">
                  {(
                    [
                      ["system", "System", <Monitor size={14} key="i" />],
                      ["light", "Light", <Sun size={14} key="i" />],
                      ["dark", "Dark", <Moon size={14} key="i" />],
                    ] as const
                  ).map(([id, name, icon]) => (
                    <button
                      key={id}
                      type="button"
                      role="radio"
                      aria-checked={settings.appearance === id}
                      onClick={() => setNow("appearance", id)}
                      className={clsx("flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded text-sm", settings.appearance === id ? "bg-surface-4 text-fg" : "text-fg-muted hover:text-fg")}
                    >
                      {icon} {name}
                    </button>
                  ))}
                </div>
                <span className="text-xs text-fg-subtle">System follows your desktop.</span>
              </div>
              <Field label="Interface size" hint="Scales everything, terminals included.">
                <Select value={settings.interfaceScale} onChange={(e) => setNow("interfaceScale", Number(e.target.value))}>
                  {[...new Set([...SCALES, settings.interfaceScale])]
                    .sort((a, b) => a - b)
                    .map((n) => (
                      <option key={n} value={n}>
                        {n}%
                      </option>
                    ))}
                </Select>
              </Field>
            </div>
            <Option
              label="Streamer mode"
              hint="Covers addresses, host names and user names on screen, for screen sharing and recordings. Names you gave your hosts, system dialogs and pictures aren't covered."
              checked={s.streamerMode}
              onChange={(v) => set("streamerMode", v)}
            />
          </Section>

          <Section title="Terminal">
            <div className="grid gap-4 @[480px]:grid-cols-2">
              <Field label="Colors">
                <Select value={s.theme} onChange={(e) => set("theme", e.target.value)}>
                  <option value="auto">Match the app's theme</option>
                  {Object.keys(THEMES).map((t) => (
                    <option key={t} value={t}>
                      {THEME_NAMES[t] ?? t}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Font size">
                <Input type="number" min={8} max={32} value={s.fontSize} onChange={(e) => set("fontSize", Number(e.target.value) || 14)} />
              </Field>
              <Field label="Font family" className="@[480px]:col-span-2">
                <Input value={s.fontFamily} onChange={(e) => set("fontFamily", e.target.value)} />
              </Field>
              <Field label="Cursor">
                <Select value={s.cursorStyle} onChange={(e) => set("cursorStyle", e.target.value as Settings["cursorStyle"])}>
                  <option value="block">Block</option>
                  <option value="bar">Bar</option>
                  <option value="underline">Underline</option>
                </Select>
              </Field>
              <Field label="Scrollback lines">
                <Input type="number" min={0} value={s.scrollback} onChange={(e) => set("scrollback", Number(e.target.value) || 1000)} />
              </Field>
              <Field label="Shell for local terminals" className="@[480px]:col-span-2">
                <Input value={s.localShell} onChange={(e) => set("localShell", e.target.value)} />
              </Field>
              <Field label="Ask before pasting several lines" hint="Each line could run as a command." className="@[480px]:col-span-2">
                <Select value={s.pasteGuard} onChange={(e) => set("pasteGuard", e.target.value as Settings["pasteGuard"])}>
                  <option value="production">On production hosts, and shells without safe paste</option>
                  <option value="always">Always</option>
                  <option value="off">Never</option>
                </Select>
              </Field>
            </div>
            <Option label="Blinking cursor" checked={s.cursorBlink} onChange={(v) => set("cursorBlink", v)} />
            <Option label="Copy on select" checked={s.copyOnSelect} onChange={(v) => set("copyOnSelect", v)} />
            <Option
              label="Notices from background terminals"
              hint="A bell, or output that stops after a long run, in a tab you're not looking at."
              checked={s.backgroundNotices}
              onChange={(v) => set("backgroundNotices", v)}
            />
            <p className="text-xs text-fg-subtle">Shortcuts: Ctrl+Shift+C copy · Ctrl+Shift+V paste · Ctrl+Shift+F search · Ctrl+Shift+T new local tab · Ctrl+Shift+W close tab</p>
          </Section>

          <Section title="Hosts, files and containers">
            <Option label="Reopen tabs on startup" checked={s.restoreTabs} onChange={(v) => set("restoreTabs", v)} />
            <Option
              label="Show whether hosts are up"
              hint="Briefly connects to each host's SSH port every few minutes while Shellport is visible (no login). Some intrusion-prevention tools log these short connections; turn this off if yours does."
              checked={s.hostStatusChecks}
              onChange={(v) => set("hostStatusChecks", v)}
            />
            <Option label="Tray icon for tunnels" hint="Start and stop saved port forwards from the system tray. Appears once a host has one." checked={s.trayIcon ?? true} onChange={(v) => set("trayIcon", v)} />
            <Field label="Editor for “Open in my editor”" hint="A command such as code --wait or gedit; the file's path is added at the end. Leave empty to use your desktop's default app.">
              <Input value={s.externalEditor ?? ""} placeholder="Desktop default" onChange={(e) => set("externalEditor", e.target.value)} />
            </Field>
            <Field label="Container log lines to load">
              <Input type="number" min={1} value={s.dockerLogTail} onChange={(e) => set("dockerLogTail", Number(e.target.value) || 100)} />
            </Field>
          </Section>

          <Section title="Security">
            <Field label="Lock the vault after (minutes, 0 = never)">
              <Input type="number" min={0} value={s.autoLockMinutes} onChange={(e) => set("autoLockMinutes", Math.max(0, Number(e.target.value) || 0))} />
            </Field>
            <Option label="Also lock it when the screen locks or the computer sleeps" checked={s.lockWithScreen} onChange={(v) => set("lockWithScreen", v)} />
            <Field label="When a program in a terminal wants to set the clipboard" hint="tmux, Neovim and others can do this (OSC 52), and so can any server. Reading your clipboard is never possible.">
              <Select value={s.serverClipboard} onChange={(e) => set("serverClipboard", e.target.value as Settings["serverClipboard"])}>
                <option value="off">Ignore it</option>
                <option value="ask">Show the text and ask</option>
              </Select>
            </Field>
          </Section>

          <div className="border-t border-border pt-7">
            <BackupSection />
          </div>

          <Section title="Diagnostics" about="A report about your system and recent messages for a bug report, with addresses and names replaced.">
            <Button onClick={() => setReport(true)}>Create report…</Button>
            {report && <DiagnosticsDialog onClose={() => setReport(false)} />}
          </Section>
        </div>
      </div>
      {dirty && (
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border bg-surface-1 px-6 py-3" role="status">
          <span className="mr-auto text-sm text-fg-muted">You have unsaved changes.</span>
          <Button variant="ghost" onClick={() => setDraft({})}>
            Discard
          </Button>
          <Button variant="primary" onClick={save}>
            Save settings
          </Button>
        </div>
      )}
    </div>
  );
}
