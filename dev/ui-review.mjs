// Opens every screen, dialog and menu of the real app, takes a picture of each
// and measures it: text cut off, things outside the window, controls covered by
// others, low contrast, tiny text and buttons without a name.
//   node dev/ui-review.mjs OUT [--sizes 1280x800,800x500] [--themes dark,light] [--scale 100] [--only text] [--no-shots]
// Needs docker, python3, wmctrl and ImageMagick, and an X11 session. The
// Containers screens show this computer's own Docker, so look before sharing pictures.
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { build, launch, sleep, until } from "./app-driver.mjs";
import { fixtures, removeFixtures } from "./app-fixtures.mjs";

const out = process.argv[2];
if (!out || out.startsWith("-")) throw new Error("usage: node dev/ui-review.mjs OUT [options]");
const opt = (name, def) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : def);
const sizes = opt("--sizes", "1280x800,800x500").split(",").map((s) => s.split("x").map(Number));
const themes = opt("--themes", "dark").split(",");
const scale = Number(opt("--scale", "100"));
const only = opt("--only", "");
const shots = !process.argv.includes("--no-shots");
mkdirSync(out, { recursive: true });

/** Runs in the page: everything wrong with what is on screen now. */
const AUDIT = String.raw`
const found = [];
const W = innerWidth, H = innerHeight;
const cv = document.createElement("canvas"); cv.width = cv.height = 1;
const cx = cv.getContext("2d", { willReadFrequently: true });
const cache = new Map();
const rgba = (c) => { if (cache.has(c)) return cache.get(c); cx.clearRect(0, 0, 1, 1); cx.fillStyle = "#000"; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1); const d = cx.getImageData(0, 0, 1, 1).data; const v = [d[0], d[1], d[2], d[3] / 255]; cache.set(c, v); return v; };
const over = (a, b) => { const t = a[3] + b[3] * (1 - a[3]); return t ? [0, 1, 2].map((i) => (a[i] * a[3] + b[i] * b[3] * (1 - a[3])) / t).concat(t) : [0, 0, 0, 0]; };
const lum = (c) => { const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const name = (e) => { const t = (e.innerText || e.value || e.placeholder || e.title || e.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ").slice(0, 46); return e.tagName.toLowerCase() + " “" + t + "”"; };
const own = (e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.data.trim());
const add = (kind, e, extra = "") => found.push(kind + ": " + name(e) + (extra ? " " + extra : ""));
const modal = [...document.querySelectorAll(".fixed.inset-0")].filter(hook.visible).pop();
const root = modal ?? document.body;
for (const e of root.querySelectorAll("*")) {
  if (!hook.visible(e) || e.closest(".xterm, svg, option")) continue;
  const r = e.getBoundingClientRect();
  if (!r.width || !r.height) continue;
  const s = getComputedStyle(e);
  const control = e.matches("button, input, select, textarea, a[href], [role=menuitem], [role=tab]");
  const text = own(e) || (e.matches("input:not([type=checkbox]), textarea, select") && (e.value || e.placeholder));
  if (!text && !control) continue;
  // Clipped by scrolling is fine; anything else outside the window or its box is lost.
  let scroll = false, cut = null;
  for (let p = e.parentElement; p; p = p.parentElement) {
    const ps = getComputedStyle(p), pr = p.getBoundingClientRect();
    if (/auto|scroll/.test(ps.overflowX + ps.overflowY)) { scroll = true; break; }
    if (/hidden|clip/.test(ps.overflowX) && p !== document.body && (r.right > pr.right + 1.5 || r.left < pr.left - 1.5) && ps.textOverflow !== "ellipsis") { cut = p; break; }
  }
  if (!scroll && (r.right > W + 1 || r.left < -1 || r.bottom > H + 1 || r.top < -1)) add("outside the window", e, Math.round(r.left) + "," + Math.round(r.top) + "–" + Math.round(r.right) + "," + Math.round(r.bottom));
  else if (cut && !scroll) add("cut off", e);
  if (own(e) && !e.closest(".cm-editor")) {
    const range = document.createRange(); range.selectNodeContents(e); const tr = range.getBoundingClientRect();
    if (/hidden|clip/.test(s.overflowX) && e.scrollWidth > e.clientWidth + 1) {
      if (s.textOverflow !== "ellipsis") add("text cut off", e);
      else { let t = false; for (let p = e, i = 0; p && i < 4; p = p.parentElement, i++) if (p.title) t = true; if (!t) add("shortened, no tooltip", e); }
    } else if (control && tr.width > r.width + 1) add("text wider than its control", e);
    if (e.tagName === "BUTTON" && tr.height > parseFloat(s.lineHeight) * 1.6 && r.height < 44) add("button text wraps", e);
    if (s.whiteSpace !== "nowrap" && r.width < 60 && r.height > 50 && e.innerText.trim().length > 6) add("squeezed text", e, Math.round(r.width) + "px wide");
  }
  if (e.matches("select") && e.selectedOptions[0]) { cx.font = s.font; const w = cx.measureText(e.selectedOptions[0].text).width; if (w > e.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight) + 1) add("choice cut off", e, "(" + e.selectedOptions[0].text + ")"); }
  if (e.matches("input:not([type=checkbox])") && !e.value && e.placeholder) { cx.font = s.font; if (cx.measureText(e.placeholder).width > e.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight) + 1) add("placeholder cut off", e); }
  if (text && parseFloat(s.fontSize) < 11) add("tiny text", e, parseFloat(s.fontSize).toFixed(1) + "px");
  if (control && !e.closest(":disabled") && r.left >= 0 && r.top >= 0 && r.right <= W && r.bottom <= H) {
    if (e.tagName === "BUTTON" && !e.innerText.trim() && !e.title && !e.getAttribute("aria-label")) add("button without a name", e, e.className.slice(0, 60));
    if (e.matches("button") && (r.width < 18 || r.height < 18)) add("small target", e, Math.round(r.width) + "×" + Math.round(r.height));
    const at = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    const inView = (() => { for (let p = e.parentElement; p; p = p.parentElement) { if (/auto|scroll|hidden/.test(getComputedStyle(p).overflowY)) { const pr = p.getBoundingClientRect(); if (r.top + r.height / 2 < pr.top || r.bottom - r.height / 2 > pr.bottom || r.left + r.width / 2 < pr.left || r.right - r.width / 2 > pr.right) return false; } } return true; })();
    if (inView && at && at !== e && !e.contains(at) && !at.contains(e) && !at.closest("[role=menu], .pointer-events-none") && !(e.labels && [...e.labels].some((l) => l.contains(at)))) add("covered", e, "by " + name(at));
  }
  if (text && !e.closest(":disabled") && !(e.matches("label") && e.querySelector(":disabled"))) {
    let bg = [0, 0, 0, 0], fade = 1;
    for (let p = e; p; p = p.parentElement) { const ps = getComputedStyle(p); fade *= parseFloat(ps.opacity); if (bg[3] < 0.999) bg = over(bg, rgba(ps.backgroundColor)); }
    const empty = e.matches("input, textarea") && !e.value;
    let fg = rgba(empty ? getComputedStyle(e, "::placeholder").color : s.color);
    fg = over([fg[0], fg[1], fg[2], fg[3] * fade], bg);
    const c = ratio(fg, bg), big = parseFloat(s.fontSize) >= 18.6;
    if (fade > 0 && c < (big ? 3 : 4.5)) add("low contrast", e, c.toFixed(1) + " (" + fg.slice(0, 3).map(Math.round) + " on " + bg.slice(0, 3).map(Math.round) + ")");
  }
}
if (Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) > W + 1) found.push("the page scrolls sideways");
return [...new Set(found)];`;

let app;
const st = (code, args) => app.js(`const s = hook.store.getState(); ${code}`, args);
const invoke = (cmd, args = {}) => app.js("return window.__TAURI_INTERNALS__.invoke(args.cmd, args.args)", { cmd, args });
const tab = (t) => st("s.openTab(args.t, { unique: true })", { t });
const esc = () => app.js(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
const sql = (text) =>
  until("the SQL editor", () =>
    app.js(`const el = [...document.querySelectorAll(".cm-content")].find((e) => hook.visible(e));
      if (!el) return false;
      el.focus(); document.execCommand("selectAll"); document.execCommand("insertText", false, args.text); return true`, { text }));
const scrollModal = (to) => app.js(`const b = [...document.querySelectorAll(".fixed.inset-0 .overflow-y-auto")].pop(); if (b) b.scrollTop = b.scrollHeight * args.to`, { to });
const scrollPage = (to) => app.js(`for (const e of document.querySelectorAll("main .overflow-y-auto")) if (hook.visible(e)) e.scrollTop = e.scrollHeight * args.to`, { to });
const hover = (text) => app.js(`for (const e of document.querySelectorAll("aside .group")) { const on = e.innerText.includes(args.text); for (const o of e.querySelectorAll(".hidden")) o.style.display = on ? "flex" : ""; }`, { text });
const unhover = () => app.js(`for (const o of document.querySelectorAll("aside .group .hidden")) o.style.display = ""`);

/** [name, open, close]. `open` runs once per size and theme. */
const scenes = [
  ["welcome", async () => st("for (const t of [...s.tabs]) s.closeTab(t.id); s.setSidebar('hosts')")],
  ["hosts-row-actions", () => hover("dev-box"), unhover],
  ["sidebar-databases", async () => (await st("s.setSidebar('databases')"), hover("Cities")), unhover],
  ["sidebar-containers", () => st("s.setSidebar('docker')"), () => st("s.setSidebar('hosts')")],
  ["host-editor-top", () => st("s.setHostEditor(s.hosts[0])")],
  ["host-editor-middle", () => scrollModal(0.35)],
  ["host-editor-end", () => scrollModal(1), () => st("s.setHostEditor(null)")],
  ["database-editor-top", () => st("s.setDbEditor(s.dbs[0])")],
  ["database-editor-end", () => scrollModal(1), () => st("s.setDbEditor(null)")],
  ["import", () => st("s.setImportOpen(true)"), () => st("s.setImportOpen(false)")],
  ["forwards", () => st("s.setForwardsHost('h1')"), () => st("s.setForwardsHost(null)")],
  ["notes", () => st("s.setNotesHost('h1')"), () => st("s.setNotesHost(null)")],
  ["run-on-hosts", () => st("s.setRunDialog({ hostIds: ['h1'], command: 'uptime' })")],
  ["run-on-hosts-result", async () => (await app.click(/^I understand/, { within: "[role=dialog]" }), await app.click(/^Run on 1 host$/, { within: "[role=dialog]" }), sleep(1500)), () => st("s.setRunDialog(null)")],
  ["palette", () => st("s.setPaletteOpen(true)")],
  ["palette-search", () => app.fill('input[placeholder^="Search hosts, databases"]', "te"), () => st("s.setPaletteOpen(false)")],
  ["tunnels", () => st("s.setTunnelsOpen(true)"), () => st("s.setTunnelsOpen(false)")],
  ["transfers", () => st(`s.setTransfers([
      { id: "a", name: "release-2026-12-build-artifacts.tar.gz", source: { kind: "host", hostId: "h1", path: "/srv/releases/2026-12/" }, destDir: { kind: "local", path: "/home/demo/Downloads" }, state: "running", bytes: 4e8, total: 1.2e9, filesDone: 0, filesTotal: 1, current: "release.tar.gz", speed: 2.4e7, etaSecs: 33 },
      { id: "b", name: "photos", source: { kind: "local", path: "/home/demo/photos" }, destDir: { kind: "host", hostId: "h1", path: "/srv/backup" }, state: "failed", bytes: 1e6, total: 9e6, filesDone: 3, filesTotal: 40, speed: 0, error: "permission denied: /srv/backup/photos/2024/summer/IMG_0001.jpg" },
      { id: "c", name: "notes.txt", source: { kind: "local", path: "/home/demo/notes.txt" }, destDir: { kind: "host", hostId: "h1", path: "/srv" }, state: "done", bytes: 1e4, total: 1e4, filesDone: 1, filesTotal: 1, speed: 0 }]); s.setTransfersOpen(true)`), () => st("s.setTransfersOpen(false); s.setTransfers([])")],
  ["unlock-dialog", () => st("s.setUnlockPrompt(true)"), () => st("s.setUnlockPrompt(false)")],
  ["toasts", () => st("s.toast('Settings saved', 'success'); s.toast('Copied to the clipboard'); s.error('Could not connect to dev-box: connection refused by 203.0.113.20 port 22 after 3 attempts')"), () => st("for (const t of [...s.toasts]) s.dismissToast(t.id)")],
  ["terminal-local", async () => { await tab({ kind: "local", title: "Local" }); await app.waitScreen(/[$#] *$/m); await app.input("clear; for i in 0 1 2 3 4 5 6 7; do printf \"\\033[3${i}m colour$i \\033[9${i}m bright$i \\033[0m\\n\"; done; printf '\\033[1mbold\\033[0m \\033[2mdim\\033[0m \\033[7minverse\\033[0m\\n'\r"); await sleep(400); }],
  ["terminal-search", () => app.key("Ctrl+Shift+F"), () => app.click("Close search")],
  ["terminal-ssh", async () => { await tab({ kind: "ssh", title: "dev-box", hostId: "h1" }); await sleep(900); await app.click("Trust & connect", { ms: 700 }).catch(() => {}); await app.waitScreen(/[$#] *$/m); }],
  ["terminal-suggestions", async () => (await app.input("\x15ls"), sleep(700)), async () => (await app.input("\x15"), sleep(100))],
  ["terminal-monitor", async () => { await st("const t = s.activeTab; hook.store.setState({ monitor: { [t]: true } })"); await sleep(3500); }],
  ["terminal-monitor-processes", async () => (await app.click("processes", { within: "aside[aria-label='System monitor']" }), sleep(700))],
  ["terminal-monitor-connections", async () => (await app.click("connections", { within: "aside[aria-label='System monitor']" }), sleep(700)), () => st("hook.store.setState({ monitor: {} })")],
  ["terminal-split", async () => { await app.key("Ctrl+Shift+P"); await app.fill('input[placeholder^="Search hosts, databases"]', "split"); await app.click(/^Split.*right/i, { within: '[aria-label="Command palette"]' }); await sleep(1800); }],
  ["files", async () => { await tab({ kind: "sftp", title: "dev-box · files", hostId: "h1" }); await sleep(2500); }],
  ["files-row", () => app.js(`const r = [...document.querySelectorAll("main .group")].filter((e) => hook.visible(e)); for (const x of r.slice(-1)) for (const o of x.querySelectorAll(".hidden, .opacity-0, .invisible")) { o.style.display = "flex"; o.style.opacity = 1; o.style.visibility = "visible"; }`)],
  ["file-editor", async () => { await tab({ kind: "edit", title: "sshd_config", hostId: "h1", path: "/config/sshd/sshd_config" }); await sleep(1800); }],
  ["database", async () => { await tab({ kind: "db", title: "Cities", dbId: "d1" }); await until("the connection", () => app.js("return [...document.querySelectorAll('button')].some((b) => hook.visible(b) && b.innerText.trim() === 'Run' && !b.disabled)")); await sql("-- Largest cities first\nSELECT id, name, people, now() AS checked, 'some longer text value' AS note\nFROM city WHERE people > 1000 ORDER BY people DESC"); await app.click("Run"); await app.waitText("Oslo"); await sleep(300); }],
  ["database-cell-menu", () => app.click("Oslo", { type: "contextmenu" }), esc],
  ["database-value", () => app.click("some longer text value", { type: "dblclick" }), esc],
  ["database-schema-menu", async () => { await app.click(/^public$/, { ms: 1500 }).catch(() => {}); await sleep(500); await app.click(/^Tables/, { ms: 1500 }).catch(() => {}); await sleep(700); await app.click(/^city$/, { type: "contextmenu", ms: 2500 }); }, esc],
  ["database-explain", async () => (await app.click("Explain"), sleep(900)), () => app.click("Close the plan", { ms: 1500 }).catch(() => {})],
  ["database-history", async () => (await app.click(/^History$/), sleep(400)), async () => (await app.click(/^History$/))],
  ["database-error", async () => (await sql("SELECT nothing FROM nowhere"), await app.click("Run"), sleep(700))],
  ["containers", async () => { await tab({ kind: "docker", title: "Local · docker", endpoint: "local" }); await sleep(2500); }],
  ["containers-images", async () => (await app.click("images"), sleep(1200))],
  ["containers-volumes", async () => (await app.click("volumes"), sleep(1200))],
  ["containers-networks", async () => (await app.click("networks"), sleep(1000))],
  ["containers-system", async () => (await app.click("system"), sleep(2000))],
  ["commands", async () => { await tab({ kind: "commands", title: "Commands" }); await sleep(400); }],
  ["commands-new", () => app.click(/^(New command|New|Add)/, { within: "main", ms: 1500 }), esc],
  ["activity", async () => { await tab({ kind: "activity", title: "Activity" }); await sleep(700); }],
  ["vault-locked", async () => { await invoke("vault_lock"); await st("await s.refreshVault()"); await tab({ kind: "vault", title: "Vault" }); await sleep(300); }],
  ["vault", async () => { await invoke("vault_unlock", { password: "a demo password", remember: false }); await st("await s.refreshVault(); await s.refreshSecrets()"); await sleep(500); }],
  ["vault-new-secret", () => app.click(/^(New secret|Add secret|New|Add)$/, { within: "main", ms: 1500 }), esc],
  ["vault-change-password", () => app.click(/Change (master )?password/, { within: "main", ms: 1500 }), esc],
  ["settings-top", async () => { await tab({ kind: "settings", title: "Settings" }); await sleep(300); await scrollPage(0); }],
  ["settings-middle", () => scrollPage(0.35)],
  ["settings-end", () => scrollPage(1)],
  ["diagnostics", async () => (await app.click("Create report…"), sleep(500)), () => app.click("Close", { within: ".fixed.inset-0" })],
  ["many-tabs", async () => { for (let i = 1; i < 9; i++) await st("s.openTab({ kind: 'activity', title: args.t, hostId: 'x' + args.i })", { t: `A fairly long tab title ${i}`, i }); await sleep(300); }],
];

const winId = () => execFileSync("wmctrl", ["-lp"], { encoding: "utf8" }).split("\n").map((l) => l.split(/\s+/)).find((l) => l[2] === String(app.pid))?.[0];
const report = {};
let failed = 0;
async function cleanup() {
  await app?.stop();
  removeFixtures();
}
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => cleanup().finally(() => process.exit(130)));
try {
  const [files] = await Promise.all([fixtures(), build()]);
  const h1 = files["hosts.json"].hosts[0];
  Object.assign(h1, { group: "Staging", color: "#3b82f6", production: true, notes: "# dev-box\n\nRestart with:\n\n```sh\nsudo systemctl restart web\n```\n\n- [Runbook](https://example.com)\n- `inline code`" });
  files["hosts.json"].hosts.push(
    { id: "h3", name: "a-very-long-host-name-in-frankfurt-01", group: "Staging", hostname: "ec2-203-0-113-20.eu-central-1.compute.example.com", port: 2222, username: "deployment-user", auth: { type: "agent" }, production: true, notes: "x", color: "#f59e0b" },
    ...["db-1", "db-2", "cache", "mail", "proxy"].map((name, i) => ({ id: "x" + i, name, group: "Production", hostname: `198.51.100.${i + 10}`, port: 22, username: "root", auth: { type: "agent" } })),
  );
  files["databases.json"].databases[0].color = "#14b8a6";
  files["settings.json"] = { localShell: "/bin/sh", hostStatusChecks: false };
  files["library.json"] = { commands: [
    { id: "c1", name: "Restart a service", command: "sudo systemctl restart {{service:nginx}}", description: "Asks for the service name", scope: { hosts: [], groups: [] }, runOnConnect: false },
    { id: "c2", name: "Follow the system log", command: "journalctl -f -n 200 --output=short-iso --no-hostname | grep -v healthcheck", description: "", scope: { hosts: ["h1"], groups: [] }, runOnConnect: false }], workspaces: [] };
  app = await launch({ files, built: true, env: { PS1: "$ " } });
  await app.answer("No");
  // A missing button should fail soon, not after the driver's usual wait.
  const { click } = app;
  app.click = (name, o = {}) => click(name, { ms: 2500, ...o });
  await st("hook.store.setState({ hostStatus: { h1: true, h3: false } })");
  await invoke("vault_create", { password: "a demo password", remember: false });
  for (const [name, kind] of [["Staging deploy password", "password"], ["Registry token", "token"]]) await invoke("secret_save", { input: { name, kind, username: "deploy", value: "demo", notes: "" } }).catch((e) => console.log(`(secret not saved: ${e.message})`));
  await st("await s.refreshVault(); await s.refreshSecrets()");
  const id = await until("the window", winId);
  for (const theme of themes)
    for (const [w, h] of sizes) {
      await st("await s.saveSettings({ ...s.settings, appearance: args.theme, interfaceScale: args.scale }, true)", { theme, scale });
      execFileSync("wmctrl", ["-ir", id, "-e", `0,-1,-1,${w},${h}`]);
      await until(`a ${w}x${h} window`, () => app.js("return Math.abs(innerWidth - args.w) < 3 && Math.abs(innerHeight - args.h) < 60", { w: (w * 100) / scale, h: (h * 100) / scale }), 4000).catch((e) => console.log(e.message));
      for (const [name, open, close] of scenes) {
        const key = `${name} ${w}x${h} ${theme}`;
        try {
          await open();
          await sleep(120);
          if (!only || name.includes(only)) {
            const r = await app.js(AUDIT);
            if (r.length) report[key] = r;
            if (shots) await new Promise((r) => execFile("import", ["-window", id, "-depth", "8", path.join(out, `${theme}-${w}x${h}-${name}.png`)], r));
          }
        } catch (e) {
          failed++;
          report[key] = [`COULD NOT OPEN: ${e.message.slice(0, 200)}`];
        }
        writeFileSync(path.join(out, "report.json"), JSON.stringify(report, null, 1));
        await close?.()?.catch?.((e) => (report[key] ??= []).push(`could not close: ${e.message}`));
      }
    }
  writeFileSync(path.join(out, "report.json"), JSON.stringify(report, null, 1));
  const totals = {};
  for (const l of Object.values(report)) for (const x of l) totals[x.split(":")[0]] = (totals[x.split(":")[0]] ?? 0) + 1;
  console.log(`${scenes.length} screens × ${sizes.length} sizes × ${themes.length} themes; ${failed} could not be opened`, totals);
} finally {
  await cleanup();
}
process.exit(failed ? 1 : 0);
