import { useEffect, useState } from "react";
import { BackupSection } from "../components/BackupSection";
import { DiagnosticsDialog } from "../components/Privacy";
import { THEMES } from "../components/TerminalView";
import { Button, Checkbox, Field, Input, Select } from "../components/ui";
import type { Settings } from "../lib/types";
import { useApp } from "../store";

export function SettingsView() {
  const { settings, saveSettings } = useApp();
  const [s, setS] = useState<Settings | null>(settings);
  const [report, setReport] = useState(false);
  useEffect(() => setS(settings), [settings]);
  if (!s) return null;
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => setS({ ...s, [k]: v });
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-2xl space-y-8 p-6">
        <section className="space-y-3">
          <h2 className="text-sm font-semibold">Terminal</h2>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Theme">
              <Select value={s.theme} onChange={(e) => set("theme", e.target.value)}>
                {Object.keys(THEMES).map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Font size">
              <Input type="number" min={8} max={32} value={s.fontSize} onChange={(e) => set("fontSize", Number(e.target.value) || 14)} />
            </Field>
            <Field label="Font family" className="col-span-2">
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
              <Input type="number" value={s.scrollback} onChange={(e) => set("scrollback", Number(e.target.value) || 1000)} />
            </Field>
            <Field label="Local shell" className="col-span-2">
              <Input value={s.localShell} onChange={(e) => set("localShell", e.target.value)} />
            </Field>
          </div>
          <div className="flex gap-6">
            <Checkbox label="Blinking cursor" checked={s.cursorBlink} onChange={(v) => set("cursorBlink", v)} />
            <Checkbox label="Copy on select" checked={s.copyOnSelect} onChange={(v) => set("copyOnSelect", v)} />
            <Checkbox label="Restore tabs on startup" checked={s.restoreTabs} onChange={(v) => set("restoreTabs", v)} />
          </div>
          <div className="flex flex-col gap-1">
            <Checkbox label="Show whether hosts are up" checked={s.hostStatusChecks} onChange={(v) => set("hostStatusChecks", v)} />
            <span className="pl-6 text-xs text-fg-subtle">
              Briefly connects to each host's SSH port every few minutes while Shellport is visible (no login). Some intrusion-prevention tools log these short connections; turn this off if yours does.
            </span>
          </div>
          <div className="flex flex-col gap-1">
            <Checkbox label="Tray icon for tunnels" checked={s.trayIcon ?? true} onChange={(v) => set("trayIcon", v)} />
            <span className="pl-6 text-xs text-fg-subtle">Start and stop saved port forwards from the system tray. Appears once a host has one.</span>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <Field label="Ask before pasting several lines" hint="Each line could run as a command.">
              <Select value={s.pasteGuard} onChange={(e) => set("pasteGuard", e.target.value as typeof s.pasteGuard)}>
                <option value="production">On production hosts, and shells without safe paste</option>
                <option value="always">Always</option>
                <option value="off">Never</option>
              </Select>
            </Field>
            <div className="flex flex-col justify-center gap-1 pt-5">
              <Checkbox label="Notices from background terminals" checked={s.backgroundNotices} onChange={(v) => set("backgroundNotices", v)} />
              <span className="pl-6 text-xs text-fg-subtle">A bell, or output that stops after a long run, in a tab you're not looking at.</span>
            </div>
          </div>
          <Field label="Editor for “Open in my editor”" hint="A command such as code --wait or gedit; the file's path is added at the end. Leave empty to use your desktop's default app.">
            <Input value={s.externalEditor ?? ""} placeholder="Desktop default" onChange={(e) => set("externalEditor", e.target.value)} />
          </Field>
          <p className="text-xs text-fg-subtle">Shortcuts: Ctrl+Shift+C copy · Ctrl+Shift+V paste · Ctrl+Shift+F search · Ctrl+Shift+T new local tab · Ctrl+Shift+W close tab</p>
        </section>
        <section className="space-y-3">
          <h2 className="text-sm font-semibold">Security</h2>
          <Field label="Auto-lock vault after (minutes, 0 = never)">
            <Input type="number" min={0} value={s.autoLockMinutes} onChange={(e) => set("autoLockMinutes", Math.max(0, Number(e.target.value) || 0))} />
          </Field>
          <Checkbox label="Also lock it when the screen locks or the computer sleeps" checked={s.lockWithScreen} onChange={(v) => set("lockWithScreen", v)} />
          <Field label="When a program in a terminal wants to set the clipboard" hint="tmux, Neovim and others can do this (OSC 52), and so can any server. Reading your clipboard is never possible.">
            <Select value={s.serverClipboard} onChange={(e) => set("serverClipboard", e.target.value as Settings["serverClipboard"])}>
              <option value="off">Ignore it</option>
              <option value="ask">Show the text and ask</option>
            </Select>
          </Field>
          <div className="flex flex-col gap-1">
            <Checkbox label="Streamer mode" checked={s.streamerMode} onChange={(v) => set("streamerMode", v)} />
            <span className="pl-6 text-xs text-fg-subtle">Covers addresses, host names and user names on screen, for screen sharing and recordings. Names you gave your hosts, system dialogs and pictures aren't covered.</span>
          </div>
        </section>
        <section className="space-y-3">
          <h2 className="text-sm font-semibold">Docker</h2>
          <Field label="Default log tail (lines)">
            <Input type="number" value={s.dockerLogTail} onChange={(e) => set("dockerLogTail", Number(e.target.value) || 100)} />
          </Field>
        </section>
        <Button variant="primary" onClick={() => saveSettings(s)}>
          Save settings
        </Button>
        <div className="border-t border-border pt-8">
          <BackupSection />
        </div>
        <section className="space-y-3 border-t border-border pt-8">
          <h2 className="text-sm font-semibold">Diagnostics</h2>
          <p className="text-xs text-fg-subtle">A report about your system and recent messages for a bug report, with addresses and names replaced.</p>
          <Button onClick={() => setReport(true)}>Create report…</Button>
          {report && <DiagnosticsDialog onClose={() => setReport(false)} />}
        </section>
      </div>
    </div>
  );
}
