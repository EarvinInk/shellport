// Starts the development app with a throwaway profile and drives it through
// the test hook (src-tauri/src/test_hook.rs, src/lib/testHook.ts).
//
//   const app = await launch({ files: { "hosts.json": {...} } });
//   await app.js("return hook.terminals()");
//   await app.stop();
//
// HOME and the config folder are temporary, and there is no session bus, so your
// hosts, vault and system keyring are out of reach. Needs `pnpm install` and the
// free port 1420. The app window does open on your screen.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const portOpen = (port, host) =>
  new Promise((done) => {
    const s = net.connect({ port, host }, () => (s.destroy(), done(true)));
    s.on("error", () => done(false));
  });

/** Wait until `fn` returns something truthy; errors count as "not yet". */
export async function until(what, fn, ms = 15000) {
  const end = Date.now() + ms;
  for (let last = ""; ; await sleep(100)) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = `: ${e.message}`;
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}${last}`);
  }
}

export const build = () =>
  new Promise((ok, no) =>
    spawn("cargo", ["build", "--locked", "--quiet"], { cwd: path.join(root, "src-tauri"), stdio: "inherit" })
      .once("error", no)
      .once("exit", (code) => (code === 0 ? ok() : no(new Error("cargo build failed")))),
  );

export async function launch({ files = {}, env = {}, built = false } = {}) {
  if ((await portOpen(1420, "127.0.0.1")) || (await portOpen(1420, "::1"))) throw new Error("port 1420 is in use; stop your `pnpm dev` or `pnpm tauri dev` first");
  if (!built) await build();

  const dir = mkdtempSync(path.join(tmpdir(), "spt."));
  const home = path.join(dir, "home");
  const cfg = path.join(dir, "cfg"); // never <home>/.config/shellport: that is the real keyring entry
  const sock = path.join(dir, "hook");
  mkdirSync(home);
  mkdirSync(cfg, { mode: 0o700 });
  for (const [name, data] of Object.entries(files)) writeFileSync(path.join(cfg, name), JSON.stringify(data));

  let log = "";
  const start = (cmd, args, opts) => {
    const p = spawn(cmd, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"], ...opts });
    for (const s of [p.stdout, p.stderr]) s.on("data", (d) => (log += d));
    return p;
  };
  const vite = start(process.execPath, [path.join(root, "node_modules/vite/bin/vite.js")]);
  let app, conn;
  const end = (p) => (!p || p.exitCode !== null || p.signalCode ? null : new Promise((r) => (p.once("exit", r), p.kill(), setTimeout(() => p.kill("SIGKILL"), 4000).unref())));
  const stop = async () => {
    conn?.destroy();
    await Promise.all([end(app), end(vite)]);
    rmSync(dir, { recursive: true, force: true });
  };

  try {
    await until("the dev server", () => portOpen(1420, "127.0.0.1").then((v) => v || portOpen(1420, "::1")));
    const clean = { ...process.env };
    for (const k of Object.keys(clean)) if (/^(XDG_(CONFIG|DATA|CACHE|STATE)_HOME|SSH_AUTH_SOCK|DOCKER_.*|PG.*)$/.test(k)) delete clean[k];
    app = start(path.join(root, "src-tauri/target/debug/shellport"), [], {
      cwd: home,
      env: {
        ...clean,
        HOME: home,
        XAUTHORITY: process.env.XAUTHORITY ?? path.join(homedir(), ".Xauthority"),
        DBUS_SESSION_BUS_ADDRESS: `unix:path=${dir}/no-bus`,
        SHELLPORT_CONFIG_DIR: cfg,
        SHELLPORT_TEST_SOCKET: sock,
        ...env,
      },
    });
    await until("the test hook", () => {
      if (app.exitCode !== null) throw new Error(`the app exited:\n${log}`);
      return existsSync(sock);
    });
    conn = net.connect(sock);
    await new Promise((ok, no) => conn.once("connect", ok).once("error", no));
  } catch (e) {
    await stop();
    throw e;
  }

  let buf = "";
  const waiting = [];
  conn.setEncoding("utf8");
  conn.on("data", (d) => {
    buf += d;
    for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) waiting.shift()?.(JSON.parse(buf.slice(0, i)));
  });
  conn.on("close", () => waiting.splice(0).forEach((f) => f({ error: "the app closed the connection" })));

  /** Run a script in the app's window. `args` are available as `args`. */
  const js = async (code, args = {}, timeoutMs = 10000) => {
    const r = await new Promise((done) => {
      waiting.push(done);
      conn.write(JSON.stringify({ js: `const args = ${JSON.stringify(args)};\n${code}`, timeoutMs }) + "\n");
    });
    if (r.error !== undefined) throw new Error(r.error);
    return r.result;
  };
  const h = {
    dir, home, cfg, js, stop, pid: app.pid,
    log: () => log,
    screen: (tab) => js("return hook.screen(args.tab)", { tab }),
    input: (text, tab) => js("hook.input(args.text, args.tab)", { text, tab }),
    /** Wait for text (or a RegExp) in a terminal's visible grid. */
    waitScreen: (want, tab, ms) =>
      until(`${want} on the terminal`, async () => {
        const text = (await h.screen(tab)).rows.join("\n");
        return (want instanceof RegExp ? want.test(text) : text.includes(want)) && text;
      }, ms),
    /** Visible text of the whole window. */
    text: () => js("return document.body.innerText"),
    waitText: (want, ms) => until(`"${want}" in the window`, async () => (want instanceof RegExp ? want.test(await h.text()) : (await h.text()).includes(want)), ms),
    /** Click the visible element with this exact text, title or aria-label (or a RegExp for them). */
    click: (name, { within = "body", type = "click", nth = 0, ms } = {}) =>
      until(`"${name}" to click`, () =>
        js(`const hits = [...document.querySelectorAll(args.within)].flatMap((r) => [...r.querySelectorAll("*")]).filter((e) =>
              hook.visible(e) && [e.title, e.getAttribute("aria-label") ?? "", e.textContent.trim()].some((s) => (args.re ? new RegExp(args.re).test(s) : s === args.name)));
            // The innermost match: skip elements that contain another match.
            const el = hits.filter((e) => !hits.some((o) => o !== e && e.contains(o)))[args.nth];
            if (!el || el.closest(":disabled")) return false;
            for (const t of args.type === "contextmenu" ? ["mousedown", "contextmenu"] : ["pointerdown", "mousedown", "pointerup", "mouseup", args.type]) {
              const r = el.getBoundingClientRect();
              el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window, button: args.type === "contextmenu" ? 2 : 0, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 }));
            }
            return true`, { name: String(name), re: name instanceof RegExp ? name.source : null, within, type, nth }), ms),
    /** Press a key on the focused element, e.g. "Ctrl+K". */
    key: (combo) =>
      js(`const p = args.combo.split("+"), key = p.pop();
          (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key, code: key.length === 1 ? "Key" + key.toUpperCase() : key, ctrlKey: p.includes("Ctrl"), shiftKey: p.includes("Shift"), altKey: p.includes("Alt"), bubbles: true, cancelable: true }))`, { combo }),
    /** Type into an <input> or <textarea> found by selector. */
    fill: (selector, value) =>
      until(`${selector} to fill`, () => js(`const el = [...document.querySelectorAll(args.selector)].find((e) => hook.visible(e));
          if (!el) return false;
          el.focus();
          Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set.call(el, args.value);
          el.dispatchEvent(new Event("input", { bubbles: true }));
          return true`, { selector, value })),
  };
  /** Answer question dialogs with this from now on, instead of showing them; `asked()` lists what they said. */
  h.answer = (button) =>
    js(`window.__asked ??= [];
        window.__fetch ??= window.fetch;
        window.fetch = (url, init) => {
          if (!String(url).includes("plugin%3Adialog%7Cmessage")) return window.__fetch(url, init);
          window.__asked.push(JSON.parse(typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body)));
          return Promise.resolve(new Response(JSON.stringify(args.button), { headers: { "Tauri-Response": "ok", "Content-Type": "application/json" } }));
        }`, { button });
  h.asked = () => js("return (window.__asked ?? []).splice(0)");
  await until("the window to load", () => js("return hook.store.getState().settings !== null", {}, 1000), 40000).catch(async (e) => {
    await stop();
    throw new Error(`${e.message}\n${log}`);
  });
  return h;
}

/** Run named checks one after another; returns how many failed. */
export async function runChecks(checks) {
  let failed = 0;
  for (const [name, fn] of checks) {
    const t = Date.now();
    try {
      await fn();
      console.log(`ok    ${name} (${((Date.now() - t) / 1000).toFixed(1)}s)`);
    } catch (e) {
      failed++;
      console.log(`FAIL  ${name}: ${e.message}`);
    }
  }
  return failed;
}
