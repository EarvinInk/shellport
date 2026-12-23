import { ask } from "@tauri-apps/plugin-dialog";
import { Channel } from "@tauri-apps/api/core";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal, type ITheme } from "@xterm/xterm";
import clsx from "clsx";
import { ArrowLeftRight, Copy, ExternalLink, PackageOpen, RotateCcw, Search, WifiOff, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, b64ToBytes, binaryStringToB64, errMsg, type Opener } from "../lib/ipc";
import type { TermTransfers } from "../lib/termTransfers";
import type { Host, TermEvent } from "../lib/types";
import { createSuggester, suggestionsFor, type Suggester, type Suggestion, type SuggestState } from "../lib/suggest";
import { cleanPaste, cleanTitle, clipboardWrite, hasHiddenText, linkQuestion, OutputGuard, preview, RESET_MODES } from "../lib/termGuard";
import { extractCommand, isLoopback, registerOutputLinks, type OutputLink } from "../lib/termLinks";
import { useTheme, type Theme } from "../lib/theme";
import { setTerminalPaster, setTerminalReader, setTerminalWriter, terminalWriter, useApp } from "../store";
import { Button, IconButton } from "./ui";

function bytesToB64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Scrollback and screen as plain text (wrapped rows joined, trailing blank rows dropped). */
function bufferText(t: Terminal): string {
  const b = t.buffer.active;
  const lines: string[] = [];
  for (let i = 0; i < b.length; i++) {
    const row = b.getLine(i);
    if (!row) continue;
    const text = row.translateToString(true);
    if (row.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.join("\n") + "\n";
}

/** Does the cursor sit right after something that looks like a shell prompt (`$`, `#`, `%`, `>`, `❯`)? */
export function atPrompt(t: Terminal): boolean {
  const b = t.buffer.active;
  const row = b.getLine(b.baseY + b.cursorY);
  return !!row && isPromptText(row.translateToString(true, 0, b.cursorX));
}
export function isPromptText(beforeCursor: string): boolean {
  // `%` only after a non-digit, so "45%" from a stalled download doesn't count.
  return /\S.*(?:[$#>❯]|[^\d\s]%)\s?$/.test(beforeCursor) || /^[$#%>❯]\s?$/.test(beforeCursor);
}

/** "45s", "3m 05s", "1h 02m". */
export function formatSpan(ms: number): string {
  const s = Math.round(ms / 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${p(s % 60)}s`;
  return `${Math.floor(s / 3600)}h ${p(Math.floor(s / 60) % 60)}m`;
}

export const THEMES: Record<string, ITheme> = {
  "shellport-dark": {
    background: "#0b0e13",
    foreground: "#dfe4ec",
    cursor: "#a78bfa",
    cursorAccent: "#0b0e13",
    selectionBackground: "#8b5cf655",
    black: "#1b2029",
    red: "#f7768e",
    green: "#9ece6a",
    yellow: "#e0af68",
    blue: "#7aa2f7",
    magenta: "#bb9af7",
    cyan: "#2ac3de",
    white: "#c0caf5",
    brightBlack: "#414868",
    brightRed: "#ff8fa3",
    brightGreen: "#b9f27c",
    brightYellow: "#ffc777",
    brightBlue: "#8db0ff",
    brightMagenta: "#c7a9ff",
    brightCyan: "#5fd7ef",
    brightWhite: "#ffffff",
  },
  "solarized-dark": {
    background: "#002b36",
    foreground: "#93a1a1",
    cursor: "#93a1a1",
    selectionBackground: "#073642",
    black: "#073642",
    red: "#dc322f",
    green: "#859900",
    yellow: "#b58900",
    blue: "#268bd2",
    magenta: "#d33682",
    cyan: "#2aa198",
    white: "#eee8d5",
    brightBlack: "#586e75",
    brightRed: "#cb4b16",
    brightGreen: "#586e75",
    brightYellow: "#657b83",
    brightBlue: "#839496",
    brightMagenta: "#6c71c4",
    brightCyan: "#93a1a1",
    brightWhite: "#fdf6e3",
  },
  dracula: {
    background: "#1e1f29",
    foreground: "#f8f8f2",
    cursor: "#f8f8f2",
    selectionBackground: "#44475a",
    black: "#21222c",
    red: "#ff5555",
    green: "#50fa7b",
    yellow: "#f1fa8c",
    blue: "#bd93f9",
    magenta: "#ff79c6",
    cyan: "#8be9fd",
    white: "#f8f8f2",
    brightBlack: "#6272a4",
    brightRed: "#ff6e6e",
    brightGreen: "#69ff94",
    brightYellow: "#ffffa5",
    brightBlue: "#d6acff",
    brightMagenta: "#ff92df",
    brightCyan: "#a4ffff",
    brightWhite: "#ffffff",
  },
  "shellport-light": {
    background: "#ffffff",
    foreground: "#1a212e",
    cursor: "#6d28d9",
    cursorAccent: "#ffffff",
    selectionBackground: "#7c3aed38",
    black: "#1a212e",
    red: "#c0153f",
    green: "#1a7a3c",
    yellow: "#8f5a00",
    blue: "#1f5fd0",
    magenta: "#8a33bf",
    cyan: "#0b7285",
    white: "#6b7689",
    brightBlack: "#5a6577",
    brightRed: "#d61f4c",
    brightGreen: "#1f8a45",
    brightYellow: "#a36800",
    brightBlue: "#2f6fe4",
    brightMagenta: "#9b45d1",
    brightCyan: "#0f8299",
    brightWhite: "#465063",
  },
  "light": {
    background: "#fafafa",
    foreground: "#383a42",
    cursor: "#7c3aed",
    selectionBackground: "#7c3aed33",
    black: "#383a42",
    red: "#e45649",
    green: "#50a14f",
    yellow: "#c18401",
    blue: "#4078f2",
    magenta: "#a626a4",
    cyan: "#0184bc",
    white: "#a0a1a7",
    brightBlack: "#4f525e",
    brightRed: "#e06c75",
    brightGreen: "#98c379",
    brightYellow: "#e5c07b",
    brightBlue: "#61afef",
    brightMagenta: "#c678dd",
    brightCyan: "#56b6c2",
    brightWhite: "#ffffff",
  },
};

/** The terminal colours to use: a named set, or the one that goes with the app's theme. */
const termColors = (name: string | undefined, app: Theme): ITheme => THEMES[name ?? "auto"] ?? THEMES[app === "light" ? "shellport-light" : "shellport-dark"];
/** On a light background programs often print colours too pale to read; xterm darkens those. */
const minContrast = (t: ITheme) => (parseInt(t.background!.slice(1, 3), 16) > 128 ? 4.5 : 1);

interface Props {
  /** Opens the backend session; receives initial size and the output channel. */
  open: Opener;
  active: boolean;
  /** Read-only output (log viewer): keyboard input is not forwarded. */
  readOnly?: boolean;
  onTitle?: (t: string) => void;
  /** Called with the backend id once opened (e.g. to cancel log tasks). */
  onOpened?: (id: string) => void;
  onClosed?: (id: string | null) => void;
  /** Bump to tear down and re-open the session. */
  generation?: number;
  toolbar?: React.ReactNode;
  /** What to do when the connection drops (SSH): reconnect with backoff, ask, or close the tab. */
  onLost?: "reconnect" | "ask" | "close";
  /** SSH host to ping after sleep or a network change, so a dead link is noticed quickly. */
  probeHostId?: string;
  /** Close the tab (used by the "close" disconnect policy). */
  onCloseTab?: () => void;
  /** Pane (or tab) id: registers a paster and a writer so notes, the palette and broadcast can reach this terminal. */
  tabId?: string;
  /** The tab holding this pane; its broadcast group decides where typing goes. */
  groupTabId?: string;
  /** On a production host: multi-line pastes always ask first (app rule 2). */
  production?: boolean;
  /** Name used in background notices ("Output stopped in …"). */
  label?: string;
  /** Called when output arrives while this terminal isn't visible. */
  onActivity?: () => void;
  /** In-terminal file transfers (M3.1): trzsz always, ZModem when the host allows it. */
  transfers?: { zmodem: boolean };
  /** Suggest command names for this host while typing (M5.3). */
  suggestFor?: Host;
}

type Status = "connecting" | "open" | "closed" | "error" | "lost";

/** Seconds to wait before each automatic reconnect attempt. */
const BACKOFF = [1, 2, 5, 10, 30];
/** Errors that retrying won't fix: stop and show them. */
const FATAL = /unlock the vault|authentication|permission denied|host key|no .* secret selected|cancelled/i;
/** Output flow control: pause the backend above HIGH bytes waiting to be drawn, resume below LOW. */
const FLOW_HIGH = 2 * 1024 * 1024;
const FLOW_LOW = 512 * 1024;

export function TerminalView({ open, active, readOnly, onTitle, onOpened, onClosed, generation = 0, toolbar, onLost, probeHostId, onCloseTab, tabId, groupTabId, production, label, onActivity, transfers, suggestFor }: Props) {
  const settings = useApp((s) => s.settings);
  const appTheme = useTheme();
  const colors = termColors(settings?.theme, appTheme);
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const search = useRef<SearchAddon | null>(null);
  const sessionId = useRef<string | null>(null);
  const [status, setStatus] = useState<Status>("connecting");
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  // Automatic reconnect: attempt number, seconds left, waiting for the network.
  const attempt = useRef(0);
  const auto = useRef(false);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [offline, setOffline] = useState(false);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  // Bytes handed to xterm but not drawn yet (flow control).
  const pending = useRef(0);
  const flowPaused = useRef(false);

  const openRef = useRef(open);
  openRef.current = open;
  const cbRef = useRef({ onTitle, onOpened, onClosed, onLost, onCloseTab, onActivity, transfers });
  cbRef.current = { onTitle, onOpened, onClosed, onLost, onCloseTab, onActivity, transfers };
  /** trzsz / ZModem layer for the current session, once loaded. */
  const xfer = useRef<TermTransfers | null>(null);
  const ctx = useRef({ production, label, active, tabId, groupTabId });
  ctx.current = { production, label, active, tabId, groupTabId };
  // Command suggestions (M5.3), only where the host has them turned on.
  const suggester = useRef<Suggester | null>(null);
  const [hints, setHints] = useState<SuggestState | null>(null);
  const suggestHost = useRef(suggestFor);
  suggestHost.current = suggestFor;
  /** Text a program asked to put on the clipboard, waiting for your answer. */
  const [clip, setClip] = useState<string | null>(null);
  /** When Enter was last pressed at the shell (0: no command running that we know of). */
  const cmdStart = useRef(0);
  const markCommand = useCallback((d: string) => {
    const t = term.current;
    if (d.includes("\r") && t && t.buffer.active.type === "normal") cmdStart.current = Date.now();
  }, []);

  /**
   * Paste with the guard (M2.4): multi-line text asks first on production
   * hosts, when the shell would run each line at once, or always if the
   * user chose so. Never presses Enter for single lines.
   */
  const guardedPaste = useCallback(async (text: string) => {
    const t = term.current;
    if (!t || !sessionId.current) return;
    text = cleanPaste(text);
    const multi = /\r|\n/.test(text.replace(/\s+$/, ""));
    const hidden = hasHiddenText(text);
    const mode = useApp.getState().settings?.pasteGuard ?? "production";
    const unsafeShell = !t.modes.bracketedPasteMode;
    if (mode !== "off" && (hidden || (multi && (mode === "always" || ctx.current.production || unsafeShell)))) {
      const lines = text.replace(/\s+$/, "").split(/\r\n|\r|\n/).length;
      const why = ctx.current.production ? `${ctx.current.label ?? "This host"} is a production server.` : unsafeShell ? "This shell runs each pasted line immediately." : "";
      const odd = hidden ? "It contains invisible characters (shown as �) that can hide what it really says." : "";
      const what = lines === 1 ? "Paste this?" : `Paste ${lines} lines?`;
      const ok = await ask(`${[why, odd, what].filter(Boolean).join(" ")}\n\n${preview(text)}`, { title: multi ? "Paste several lines?" : "Paste hidden characters?", kind: "warning", okLabel: "Paste" });
      if (!ok) return;
    }
    t.paste(multi ? text : text.replace(/[\r\n]+$/, ""));
    t.focus();
  }, []);

  const stopTimer = () => {
    if (timer.current) clearInterval(timer.current);
    timer.current = null;
  };

  /** Wait (backoff), then reopen; if offline, wait for the network first. */
  const scheduleReconnect = useCallback(() => {
    stopTimer();
    auto.current = true;
    if (!navigator.onLine) {
      setOffline(true);
      setCountdown(null);
      return;
    }
    setOffline(false);
    let left = BACKOFF[Math.min(attempt.current, BACKOFF.length - 1)];
    attempt.current += 1;
    setCountdown(left);
    timer.current = setInterval(() => {
      left -= 1;
      if (left <= 0) {
        stopTimer();
        setCountdown(null);
        setRetry((r) => r + 1);
      } else setCountdown(left);
    }, 1000);
  }, []);

  const stopReconnect = useCallback(() => {
    stopTimer();
    auto.current = false;
    attempt.current = 0;
    setCountdown(null);
    setOffline(false);
    setStatus("closed");
    setError("Reconnect stopped");
  }, []);

  useEffect(() => stopTimer, []);

  // Back online: reconnect now instead of waiting.
  useEffect(() => {
    if (!offline) return;
    const h = () => {
      setOffline(false);
      setRetry((r) => r + 1);
    };
    window.addEventListener("online", h);
    return () => window.removeEventListener("online", h);
  }, [offline]);

  // After sleep or a network change, ping the server so a dead connection is
  // noticed in seconds instead of after the keepalive timeout.
  useEffect(() => {
    if (!probeHostId || status !== "open") return;
    let last = Date.now();
    const probe = () => api.sshProbe(probeHostId).catch(() => {});
    const iv = setInterval(() => {
      const now = Date.now();
      if (now - last > 20_000) probe();
      last = now;
    }, 5000);
    window.addEventListener("online", probe);
    return () => {
      clearInterval(iv);
      window.removeEventListener("online", probe);
    };
  }, [probeHostId, status]);

  // Create xterm once.
  useEffect(() => {
    const t = new Terminal({
      allowProposedApi: true,
      fontFamily: settings?.fontFamily,
      fontSize: settings?.fontSize ?? 14,
      // A little extra height keeps underscores from being clipped (DejaVu Sans Mono).
      lineHeight: 1.15,
      scrollback: settings?.scrollback ?? 10000,
      cursorStyle: settings?.cursorStyle ?? "block",
      cursorBlink: settings?.cursorBlink ?? true,
      theme: colors,
      minimumContrastRatio: minContrast(colors),
      disableStdin: readOnly,
      convertEol: readOnly,
      // OSC 8 hyperlinks printed by remote programs.
      linkHandler: { activate: (_e, uri) => openExternal(uri), allowNonHttpProtocols: false },
    });
    const f = new FitAddon();
    const s = new SearchAddon();
    t.loadAddon(f);
    t.loadAddon(s);
    t.loadAddon(new WebLinksAddon((_e, uri) => openExternal(uri)));
    const u = new Unicode11Addon();
    t.loadAddon(u);
    t.unicode.activeVersion = "11";
    t.open(host.current!);
    term.current = t;
    fit.current = f;
    search.current = s;

    t.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      if (suggester.current?.key(e)) {
        e.preventDefault();
        return false;
      }
      // Ctrl+Shift+C / V copy & paste, Ctrl+Shift+F search.
      if (e.ctrlKey && e.shiftKey && e.code === "KeyC") {
        const sel = t.getSelection();
        if (sel) navigator.clipboard.writeText(sel);
        return false;
      }
      if (e.ctrlKey && e.shiftKey && e.code === "KeyV") {
        navigator.clipboard.readText().then((txt) => {
          if (sessionId.current && !readOnly) guardedPaste(txt);
        });
        return false;
      }
      if (e.ctrlKey && e.shiftKey && e.code === "KeyF") {
        setSearchOpen(true);
        return false;
      }
      return true;
    });
    t.onTitleChange((title) => cleanTitle(title) && cbRef.current.onTitle?.(cleanTitle(title)));
    // Clipboard writes from programs (OSC 52): ignored, or asked about if you
    // chose so in Settings. Reading the clipboard is never possible.
    t.parser.registerOscHandler(52, (data) => {
      const text = clipboardWrite(data);
      if (text && useApp.getState().settings?.serverClipboard === "ask") setClip(text);
      return true;
    });
    t.onSelectionChange(() => {
      if (useApp.getState().settings?.copyOnSelect) {
        const sel = t.getSelection();
        if (sel) navigator.clipboard.writeText(sel);
      }
    });
    if (!readOnly) {
      t.onData((d) => {
        markCommand(d);
        suggester.current?.typed(d);
        // Broadcast (M2.3): typing in a pane of the group goes to every pane in it.
        const { tabId: me, groupTabId: g } = ctx.current;
        const group = g && me ? useApp.getState().broadcast[g] : undefined;
        if (group?.includes(me!)) {
          for (const id of group) terminalWriter(id)?.(d);
          return;
        }
        if (xfer.current) xfer.current.input(d);
        else if (sessionId.current) api.termWrite(sessionId.current, d).catch(() => {});
      });
      t.onBinary((d) => sessionId.current && api.termWriteB64(sessionId.current, binaryStringToB64(d)).catch(() => {}));
    }
    t.onResize(({ cols, rows }) => {
      xfer.current?.resize(cols);
      if (sessionId.current && !readOnly) api.termResize(sessionId.current, cols, rows).catch(() => {});
    });

    // The browser's own paste (middle click, Shift+Insert) goes through the same guard.
    const el = host.current!;
    const onPaste = (e: ClipboardEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      const text = e.clipboardData?.getData("text/plain");
      if (text && !readOnly) void guardedPaste(text);
    };
    el.addEventListener("paste", onPaste, true);

    const ro = new ResizeObserver(() => {
      if (host.current && host.current.offsetParent !== null) {
        try {
          f.fit();
        } catch {
          /* not visible */
        }
      }
    });
    ro.observe(host.current!);
    // For the test hook (PL.6); dropped from every build.
    if (import.meta.env.DEV && tabId) (window.__shellportTerminals ??= new Map()).set(tabId, t);
    return () => {
      el.removeEventListener("paste", onPaste, true);
      ro.disconnect();
      if (import.meta.env.DEV && tabId && window.__shellportTerminals?.get(tabId) === t) window.__shellportTerminals.delete(tabId);
      t.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Let other features paste into this terminal (only while it is connected).
  useEffect(() => {
    if (!tabId) return;
    setTerminalReader(tabId, () => (term.current ? bufferText(term.current) : ""));
    return () => setTerminalReader(tabId, null);
  }, [tabId]);

  useEffect(() => {
    if (!tabId || readOnly) return;
    setTerminalPaster(tabId, guardedPaste);
    setTerminalWriter(tabId, (d) => {
      markCommand(d);
      if (sessionId.current) api.termWrite(sessionId.current, d).catch(() => {});
    });
    return () => {
      setTerminalPaster(tabId, null);
      setTerminalWriter(tabId, null);
    };
  }, [tabId, readOnly, guardedPaste, markCommand]);

  // Background notices (M2.4): mark activity, and say when a command that ran
  // 10 s or more finishes (the prompt is back), when a long burst of output
  // goes quiet, or when the program rings the bell.
  const burst = useRef<{ start: number; last: number; timer: ReturnType<typeof setTimeout> | null }>({ start: 0, last: 0, timer: null });
  const promptBack = useCallback(() => {
    const t = term.current;
    return !!t && t.buffer.active.type === "normal" && atPrompt(t);
  }, []);
  const noteBackground = useCallback(() => {
    const b = burst.current;
    if (b.timer) clearTimeout(b.timer);
    if (ctx.current.active) {
      b.start = 0;
      // Finished while you were watching: nothing to announce later.
      b.timer = cmdStart.current ? setTimeout(() => promptBack() && (cmdStart.current = 0), 500) : null;
      return;
    }
    cbRef.current.onActivity?.();
    const now = Date.now();
    if (!b.start || now - b.last > 3000) b.start = now;
    b.last = now;
    b.timer = setTimeout(() => {
      const notices = !ctx.current.active && useApp.getState().settings?.backgroundNotices !== false;
      const where = ctx.current.label ?? "a background terminal";
      const ran = cmdStart.current ? Date.now() - cmdStart.current : 0;
      if (ran && promptBack()) {
        cmdStart.current = 0;
        if (notices && ran >= 10_000) useApp.getState().toast(`Command finished in ${where} after ${formatSpan(ran)}`);
      } else if (notices && b.last - b.start >= 10_000) {
        useApp.getState().toast(`Output stopped in ${where}`);
      }
      b.start = 0;
    }, 3000);
  }, [promptBack]);
  useEffect(() => () => void (burst.current.timer && clearTimeout(burst.current.timer)), []);
  // Clickable addresses and archive names in the output (M2.6).
  const [linkMenu, setLinkMenu] = useState<(OutputLink & { x: number; y: number }) | null>(null);
  useEffect(() => {
    const t = term.current;
    if (!t) return;
    const d = registerOutputLinks(t, (l, e) => setLinkMenu({ ...l, x: e.clientX, y: e.clientY }));
    return () => d.dispose();
  }, []);
  useEffect(() => {
    if (!linkMenu) return;
    const close = () => setLinkMenu(null);
    // Captured, so Escape closes the menu without also reaching the shell.
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    const t = setTimeout(() => window.addEventListener("mousedown", close), 0);
    window.addEventListener("keydown", esc, true);
    return () => {
      clearTimeout(t);
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", esc, true);
    };
  }, [linkMenu]);
  useEffect(() => {
    const t = term.current;
    if (!t) return;
    const d = t.onBell(() => {
      if (!ctx.current.active && useApp.getState().settings?.backgroundNotices !== false) useApp.getState().toast(`🔔 ${ctx.current.label ?? "A background terminal"} rang the bell`);
    });
    return () => d.dispose();
  }, []);

  const suggestId = status === "open" ? suggestFor?.id : undefined;
  useEffect(() => {
    const t = term.current;
    if (!t || !suggestId || readOnly) return;
    let gone = false;
    let names: string[] = [];
    let about: Record<string, string> = {};
    api.hostCommands(suggestId).then((n) => !gone && (names = n)).catch(() => {});
    import("../lib/commandDescriptions.json").then((m) => !gone && (about = m.default as Record<string, string>)).catch(() => {});
    suggester.current = createSuggester(t, {
      tmux: () => !!suggestHost.current?.tmuxSession,
      suggest: (typed) => suggestionsFor(typed, names, about, useApp.getState().library.commands, suggestHost.current),
      onChange: setHints,
    });
    return () => {
      gone = true;
      suggester.current?.dispose();
      suggester.current = null;
    };
  }, [suggestId, readOnly]);

  // Apply settings changes live.
  useEffect(() => {
    const t = term.current;
    if (!t || !settings) return;
    t.options.fontFamily = settings.fontFamily;
    t.options.fontSize = settings.fontSize;
    t.options.cursorStyle = settings.cursorStyle;
    t.options.cursorBlink = settings.cursorBlink;
    t.options.theme = colors;
    t.options.minimumContrastRatio = minContrast(colors);
    try {
      fit.current?.fit();
    } catch {
      /* ignore */
    }
  }, [settings, colors]);

  // (Re)open the backend session.
  useEffect(() => {
    const t = term.current!;
    let cancelled = false;
    let myId: string | null = null;
    setStatus("connecting");
    setError(null);
    try {
      fit.current?.fit();
    } catch {
      /* ignore */
    }
    pending.current = 0;
    flowPaused.current = false;
    // Output on its way to the screen counts for flow control; bytes taken
    // by an in-terminal transfer never reach it, so they don't.
    const guard = new OutputGuard();
    const screen = (raw: string | Uint8Array) => {
      const data = guard.push(typeof raw === "string" ? new TextEncoder().encode(raw) : raw);
      const n = data.length;
      pending.current += n;
      t.write(data, () => {
        pending.current -= n;
        const id = sessionId.current ?? myId;
        if (flowPaused.current && pending.current < FLOW_LOW && id) {
          flowPaused.current = false;
          api.termFlow(id, false).catch(() => {});
        }
      });
      const id = sessionId.current ?? myId;
      if (!flowPaused.current && pending.current > FLOW_HIGH && id) {
        flowPaused.current = true;
        api.termFlow(id, true).catch(() => {});
      }
    };
    xfer.current = null;
    const tx = cbRef.current.transfers;
    if (tx && !readOnly) {
      import("../lib/termTransfers").then(({ createTermTransfers }) => {
        if (cancelled) return;
        xfer.current = createTermTransfers({
          write: screen,
          send: async (d) => {
            const id = sessionId.current ?? myId;
            if (!id) return;
            await (typeof d === "string" ? api.termWrite(id, d) : api.termWriteB64(id, bytesToB64(d)));
          },
          cols: t.cols,
          zmodem: tx.zmodem,
          notify: (text, kind) => useApp.getState().toast(text, kind),
        });
      });
    }
    // The session is over: undo the modes it left on (a stale "bracketed paste"
    // would make the next shell look safe to paste into), then say why.
    const end = (note: string) =>
      t.write("\x18", () => t.write((t.buffer.active.type === "alternate" ? "\x1b[?1049l" : "") + RESET_MODES + note));
    const ch = new Channel<TermEvent>();
    ch.onmessage = (ev) => {
      if (cancelled) return;
      if (ev.type === "data") {
        noteBackground();
        const bytes = b64ToBytes(ev.data);
        if (xfer.current) {
          xfer.current.output(bytes);
          return;
        }
        screen(bytes);
      } else if (ev.type === "lost") {
        sessionId.current = null;
        cbRef.current.onClosed?.(myId);
        end(`\r\n\x1b[33m[connection lost: ${cleanTitle(ev.reason)}]\x1b[0m\r\n`);
        setStatus("lost");
        const policy = cbRef.current.onLost ?? "ask";
        setError(policy === "ask" ? `Connection lost: ${ev.reason}` : null);
        if (policy === "reconnect") scheduleReconnect();
        else if (policy === "close") cbRef.current.onCloseTab?.();
      } else if (ev.type === "error") {
        t.write(`\r\n\x1b[31m${cleanPaste(ev.message)}\x1b[0m\r\n`);
      } else if (ev.type === "exit") {
        setStatus("closed");
        end(`\r\n\x1b[90m[session ended${ev.code != null ? ` with code ${ev.code}` : ""}]\x1b[0m\r\n`);
        cbRef.current.onClosed?.(myId);
        sessionId.current = null;
      }
    };
    openRef
      .current(t.cols || 80, t.rows || 24, ch)
      .then((id) => {
        if (cancelled) {
          api.termClose(id).catch(() => {});
          api.taskCancel(id).catch(() => {});
          return;
        }
        myId = id;
        sessionId.current = id;
        if (auto.current) t.write("\x1b[32m[reconnected]\x1b[0m\r\n");
        auto.current = false;
        attempt.current = 0;
        setStatus((s) => (s === "connecting" ? "open" : s));
        cbRef.current.onOpened?.(id);
        if (!readOnly) api.termResize(id, t.cols, t.rows).catch(() => {});
        if (active && !readOnly) t.focus();
      })
      .catch((e) => {
        if (cancelled) return;
        const msg = errMsg(e);
        // While reconnecting on our own, keep trying unless retrying can't help.
        if (auto.current && !FATAL.test(msg)) {
          t.write(`\x1b[90m[reconnect failed: ${cleanPaste(msg)}]\x1b[0m\r\n`);
          setStatus("lost");
          scheduleReconnect();
          return;
        }
        auto.current = false;
        setStatus("error");
        setError(msg);
        useApp.getState().error(e);
      });
    return () => {
      cancelled = true;
      if (myId) {
        api.termClose(myId).catch(() => {});
        api.taskCancel(myId).catch(() => {});
      }
      sessionId.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [retry, generation]);

  useEffect(() => {
    if (active) {
      requestAnimationFrame(() => {
        try {
          fit.current?.fit();
        } catch {
          /* ignore */
        }
        if (!readOnly) term.current?.focus();
      });
    }
  }, [active, readOnly]);

  const reconnect = useCallback(() => {
    stopTimer();
    setCountdown(null);
    setOffline(false);
    term.current?.write("\r\n\x1b[90m[reconnecting…]\x1b[0m\r\n");
    setRetry((r) => r + 1);
  }, []);

  const doSearch = (next: boolean) => {
    if (!query) return;
    const opts = { decorations: { matchOverviewRuler: "#8b5cf6", activeMatchColorOverviewRuler: "#f59e0b", matchBackground: "#8b5cf655", activeMatchBackground: "#f59e0b88" } };
    if (next) search.current?.findNext(query, opts);
    else search.current?.findPrevious(query, opts);
  };

  return (
    <div className="relative flex h-full flex-col">
      {toolbar}
      <div className="relative min-h-0 flex-1 bg-[var(--term-bg)]" style={{ ["--term-bg" as string]: colors.background }}>
        <div ref={host} className="absolute inset-0" />
        {linkMenu && <LinkMenu link={linkMenu} hostId={probeHostId} onDone={() => setLinkMenu(null)} paste={(x) => void guardedPaste(x).then(() => term.current?.focus())} />}
        {clip && (
          <div className="absolute left-3 top-2 z-20 max-w-lg rounded-lg border border-warn/40 bg-surface-2/95 px-3 py-2 shadow-lg" role="alert">
            <div className="text-xs text-fg">
              A program in {label ?? "this terminal"} wants to put {clip.length.toLocaleString()} {clip.length === 1 ? "character" : "characters"} on your clipboard:
            </div>
            <pre className="my-1.5 max-h-28 overflow-auto whitespace-pre-wrap break-all rounded bg-surface-0 px-2 py-1 font-mono text-2xs text-fg-muted">{preview(clip)}</pre>
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => (setClip(null), term.current?.focus())}>
                Ignore
              </Button>
              <Button size="sm" variant="primary" onClick={() => navigator.clipboard.writeText(clip).then(() => (setClip(null), term.current?.focus()), (e) => useApp.getState().error(e))}>
                Copy
              </Button>
            </div>
          </div>
        )}
        {hints && active && term.current && <SuggestMenu s={hints} term={term.current} pick={(x) => (suggester.current?.pick(x), term.current?.focus())} />}
        {status === "connecting" && (
          <div className="pointer-events-none absolute right-3 top-2 rounded bg-surface-3/90 px-2 py-1 text-xs text-fg-muted">Connecting…</div>
        )}
        {status === "lost" && !readOnly && (countdown !== null || offline) && (
          <div className="absolute bottom-4 right-4 flex items-center gap-2 rounded-lg border border-warn/40 bg-surface-2/95 px-3 py-2 shadow-lg" role="status">
            {offline ? <WifiOff size={14} className="text-warn" /> : <RotateCcw size={14} className="animate-spin text-warn [animation-direction:reverse]" />}
            <span className="text-xs text-fg-muted">
              {offline
                ? "Connection lost. Waiting for the network…"
                : `Connection lost. Reconnecting in ${countdown}s${attempt.current > 1 ? ` (attempt ${attempt.current})` : ""}`}
            </span>
            <Button size="sm" variant="primary" onClick={reconnect}>
              Reconnect now
            </Button>
            <Button size="sm" variant="ghost" onClick={stopReconnect}>
              Stop
            </Button>
          </div>
        )}
        {(status === "closed" || status === "error" || (status === "lost" && countdown === null && !offline && !auto.current)) && !readOnly && (
          <div className="absolute bottom-4 right-4 flex items-center gap-2 rounded-lg border border-border bg-surface-2/95 px-3 py-2 shadow-lg">
            <span className="max-w-md truncate text-xs text-fg-muted">{error ?? "Session closed"}</span>
            <Button size="sm" variant="primary" onClick={reconnect}>
              <RotateCcw size={13} /> Reconnect
            </Button>
          </div>
        )}
        {searchOpen && (
          <div className="absolute right-4 top-11 z-10 flex max-w-[calc(100%-2rem)] items-center gap-1 rounded-lg border border-border bg-surface-2 p-1 shadow-lg">
            <Search size={14} className="ml-1 text-fg-subtle" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") doSearch(!e.shiftKey);
                if (e.key === "Escape") {
                  setSearchOpen(false);
                  search.current?.clearDecorations();
                  term.current?.focus();
                }
              }}
              placeholder="Find (Enter / Shift+Enter)"
              className="h-7 w-56 min-w-0 bg-transparent px-1 text-sm outline-none"
            />
            <IconButton
              title="Close search"
              onClick={() => {
                setSearchOpen(false);
                search.current?.clearDecorations();
              }}
            >
              <X size={14} />
            </IconButton>
          </div>
        )}
      </div>
    </div>
  );
}

/** Command names under (or above) the cursor. */
function SuggestMenu({ s, term, pick }: { s: SuggestState; term: Terminal; pick: (x: Suggestion) => void }) {
  const screen = term.element?.querySelector(".xterm-screen")?.getBoundingClientRect();
  const box = term.element?.parentElement?.getBoundingClientRect();
  if (!screen || !box) return null;
  const [w, h] = [screen.width / term.cols, screen.height / term.rows];
  const left = screen.left - box.left + (s.col - s.word.length) * w;
  const top = screen.top - box.top + s.row * h;
  const height = s.items.length * 24 + 32;
  const above = top + h + height > box.height && top > height;
  const width = Math.min(460, box.width - 8);
  return (
    <div
      className="absolute z-20 overflow-hidden rounded-lg border border-border bg-surface-2 py-1 text-xs shadow-2xl"
      style={{ left: Math.max(4, Math.min(left, box.width - width - 4)), width, ...(above ? { bottom: box.height - top + 2 } : { top: top + h + 2 }) }}
      role="listbox"
      aria-label="Command suggestions"
    >
      {s.items.map((x, i) => (
        <div
          key={`${x.saved ? "s" : "c"}:${x.text}`}
          role="option"
          aria-selected={i === s.index}
          className={clsx("flex h-6 cursor-pointer items-center gap-3 px-2.5", i === s.index ? "bg-accent/25" : "hover:bg-surface-3")}
          // Keep the terminal focused.
          onMouseDown={(e) => {
            e.preventDefault();
            pick(x);
          }}
        >
          <span className="max-w-[60%] shrink-0 truncate font-mono">
            <span className="text-accent-fg">{s.word}</span>
            {x.text.slice(s.word.length)}
          </span>
          <span className="truncate text-2xs text-fg-subtle">{x.about}</span>
          {x.saved && <span className="ml-auto shrink-0 rounded bg-surface-4 px-1 text-2xs text-fg-muted">saved</span>}
        </div>
      ))}
      <div className="mt-1 border-t border-border px-2.5 pt-1 text-2xs text-fg-subtle">Tab fills in the {s.index < 0 ? "first" : "selected"} · ↓ choose · Esc hide</div>
    </div>
  );
}

function LinkMenu({ link, hostId, onDone, paste }: { link: OutputLink & { x: number; y: number }; hostId?: string; onDone: () => void; paste: (text: string) => void }) {
  const toast = useApp((s) => s.toast);
  const serverLocal = link.kind === "address" && !!hostId && isLoopback(link.text);
  const hasPort = /:\d+$/.test(link.text);
  const item = "flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs hover:bg-surface-3";
  const act = (f: () => void) => (e: React.MouseEvent) => {
    e.stopPropagation();
    f();
    onDone();
  };
  return (
    <div
      className="fixed z-50 min-w-52 rounded-lg border border-border bg-surface-2 py-1 shadow-2xl"
      style={{ left: Math.min(link.x, window.innerWidth - 260), top: Math.min(link.y + 6, window.innerHeight - 140) }}
      onMouseDown={(e) => e.stopPropagation()}
      role="menu"
    >
      <div className="truncate px-3 pb-1 pt-0.5 font-mono text-2xs text-fg-subtle">{link.text}</div>
      <button className={item} role="menuitem" onClick={act(() => navigator.clipboard.writeText(link.text).then(() => toast("Copied")))}>
        <Copy size={13} /> Copy
      </button>
      {link.kind === "address" && hasPort && !serverLocal && (
        <button className={item} role="menuitem" onClick={act(() => openExternal(`http://${link.text}`))}>
          <ExternalLink size={13} /> Open http://{link.text}
        </button>
      )}
      {link.kind === "address" && hasPort && hostId && (
        <button className={item} role="menuitem" onClick={act(() => void openTunnel(hostId, link.text))}>
          <ArrowLeftRight size={13} /> Open a tunnel to this port
        </button>
      )}
      {link.kind === "archive" && (
        <button className={item} role="menuitem" onClick={act(() => paste(extractCommand(link.text)))}>
          <PackageOpen size={13} /> Paste “{extractCommand(link.text)}”
        </button>
      )}
    </div>
  );
}

/** Reach an address the server printed, from here (M4.1). */
async function openTunnel(hostId: string, address: string) {
  const at = address.lastIndexOf(":");
  const host = address.slice(0, at).replace(/^\[|\]$/g, "");
  const st = useApp.getState();
  try {
    // 0.0.0.0 and :: mean "every address"; connect to the loopback one.
    const port = await api.tunnelOpen(hostId, host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host, Number(address.slice(at + 1)));
    await navigator.clipboard.writeText(`127.0.0.1:${port}`).catch(() => {});
    st.toast(`Open here as 127.0.0.1:${port} (copied). Stop it in Tunnels.`, "success");
    await st.refreshForwards();
    openExternal(`http://127.0.0.1:${port}`);
  } catch (e) {
    st.error(e);
  }
}

/** Open a link from terminal output in the system browser, after showing the full URL. */
async function openExternal(uri: string) {
  const q = linkQuestion(uri);
  if (q && (await ask(q.text, { title: "Open link", kind: "info", okLabel: "Open", cancelLabel: "Cancel" }))) api.openUrl(q.url).catch(() => {});
}
