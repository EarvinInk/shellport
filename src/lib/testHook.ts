/**
 * Test hook (PL.6), loaded only from the dev server: `import.meta.env.DEV` is
 * false in every build, so none of this reaches a packaged app. The Rust half
 * (`test_hook.rs`) runs scripts from a test in this window, where they can use
 * `hook` below; see `dev/app-driver.mjs`.
 */
import { emit } from "@tauri-apps/api/event";
import type { Terminal } from "@xterm/xterm";
import { useApp } from "../store";

declare global {
  interface Window {
    /** Open terminals by tab id, filled by TerminalView (dev server only). */
    __shellportTerminals?: Map<string, Terminal>;
    __shellportTest?: typeof hook;
  }
}

function terminal(tab?: string): Terminal {
  const all = window.__shellportTerminals;
  const id = tab ?? useApp.getState().activeTab ?? "";
  const t = all?.get(id);
  if (!t) throw new Error(`no terminal in tab ${id || "(none)"}; open: ${[...(all?.keys() ?? [])].join(", ") || "none"}`);
  return t;
}

const hook = {
  store: useApp,
  /** Really on screen: background tabs stay laid out but are `visibility: hidden`. */
  visible: (e: Element) => e.checkVisibility({ visibilityProperty: true }),
  terminals: () => [...(window.__shellportTerminals?.keys() ?? [])],
  /** The visible grid, one string per row, and the cursor (0-based). Default: the active tab. */
  screen(tab?: string) {
    const t = terminal(tab);
    const b = t.buffer.active;
    const rows: string[] = [];
    for (let y = 0; y < t.rows; y++) rows.push(b.getLine(b.viewportY + y)?.translateToString(true) ?? "");
    return { cols: t.cols, rows, cursor: { x: b.cursorX, y: b.cursorY }, alternate: b.type === "alternate" };
  },
  /** Send text as if typed ("\r" is Enter); takes the same path as the keyboard. */
  input(text: string, tab?: string) {
    terminal(tab).input(text, true);
  },
  /** Run a script and send what it returns (or the error) back to the test. */
  async run(id: string, fn: () => unknown) {
    let reply: { id: string; result?: unknown; error?: string };
    try {
      reply = { id, result: (await fn()) ?? null };
    } catch (e) {
      reply = { id, error: e instanceof Error ? e.message : String(e) };
    }
    await emit("test-hook-reply", reply);
  },
};

window.__shellportTest = hook;
