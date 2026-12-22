// Command suggestions (M5.3): while a command name is being typed at a shell
// prompt, offer names from the server's PATH and the commands library.
// Works from what is on screen, so nothing hidden (passwords) is ever used,
// and never presses Enter.
import type { IMarker, Terminal } from "@xterm/xterm";
import type { Host, SavedCommand } from "./types";
import { commandAppliesTo, fillCommand } from "./panes";

export interface Suggestion {
  /** What the line becomes. */
  text: string;
  about?: string;
  saved?: boolean;
}

export interface SuggestState {
  word: string;
  items: Suggestion[];
  /** Highlighted with the arrow keys; -1 until then. */
  index: number;
  /** Cursor cell on screen. */
  col: number;
  row: number;
}

const MAX = 8;
const WORD = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

/** The prompt of a shell, not of a program such as python (`>>>`), mysql (`mysql>`) or psql (`db=#`). */
export function isShellPrompt(before: string): boolean {
  if (/(?:>>>|\.\.\.|[=\-(*!'"^][#>])\s?$/.test(before)) return false;
  if (/(?:[$#❯➜]|[^\d\s]%)\s?$/.test(before)) return true;
  // ">" only when the prompt also shows a user or a folder, or is all there is (fish).
  return /^\s*>\s?$/.test(before) || (/>\s?$/.test(before) && /[@~/\\]/.test(before));
}

/** Suggestions for what has been typed after the prompt; empty when it isn't a command name. */
export function suggestionsFor(typed: string, commands: string[], about: Record<string, string>, saved: SavedCommand[], host?: Host | null): { word: string; items: Suggestion[]; exact: boolean } {
  const word = typed.replace(/^\s*(?:(?:sudo|doas)\s+)?/, "");
  const none = { word, items: [], exact: false };
  if (word.length < 2 || !WORD.test(word)) return none;
  const items: Suggestion[] = [];
  for (const c of saved) {
    if (!commandAppliesTo(c, host) || /[\r\n]/.test(c.command.trim())) continue;
    // Stop at the first blank to fill in; the rest is yours to type.
    const known = c.command.trim().replace(/\{\{\s*(?:host|user|name)\s*\}\}/g, (v) => fillCommand(v, {}, host));
    const text = known.split("{{")[0];
    if (text.length > word.length && text.startsWith(word)) items.push({ text, about: c.name, saved: true });
    if (items.length === 3) break;
  }
  const names = commands.filter((n) => n.length > word.length && n.startsWith(word));
  names.sort((a, b) => Number(b in about) - Number(a in about) || a.length - b.length || a.localeCompare(b));
  for (const n of names) {
    if (items.length >= MAX) break;
    items.push({ text: n, about: Object.hasOwn(about, n) ? about[n] : undefined });
  }
  return { word, items, exact: commands.includes(word) };
}

interface Options {
  /** tmux draws on the alternate screen, where suggestions are otherwise off. */
  tmux: () => boolean;
  suggest: (typed: string) => { word: string; items: Suggestion[]; exact: boolean };
  onChange: (s: SuggestState | null) => void;
}

export function createSuggester(t: Terminal, o: Options) {
  let start: { marker: IMarker; col: number } | null = null;
  let state: SuggestState | null = null;
  let exact = false;
  let dismissed = false;

  const show = (s: SuggestState | null) => {
    if (!s && !state) return;
    state = s;
    o.onChange(s);
  };
  const reset = () => {
    start?.marker.dispose();
    start = null;
    dismissed = false;
    show(null);
  };
  const line = () => {
    const b = t.buffer.active;
    return { y: b.baseY + b.cursorY, x: b.cursorX, row: b.getLine(b.baseY + b.cursorY) };
  };

  const update = () => {
    if (!start || dismissed) return;
    const { y, x, row } = line();
    if (start.marker.isDisposed || start.marker.line !== y || !row || x < start.col) return show(null);
    // Text after the cursor: editing in the middle, or the shell's own hints.
    if (row.translateToString(true, x).trim()) return show(null);
    const r = o.suggest(row.translateToString(false, start.col, x));
    exact = r.exact;
    if (!r.items.length) return show(null);
    const same = state?.word === r.word;
    show({ word: r.word, items: r.items, index: same ? Math.min(state!.index, r.items.length - 1) : -1, col: x, row: t.buffer.active.cursorY });
  };

  const accept = (s: Suggestion) => {
    const rest = s.text.slice(state!.word.length);
    dismissed = true;
    show(null);
    t.input(rest);
  };

  const subs = [t.onWriteParsed(update), t.onResize(reset), t.buffer.onBufferChange(reset)];

  return {
    /** Keyboard input on its way to the shell. */
    typed(d: string) {
      // Enter, Ctrl+C, Ctrl+R, arrows…: no longer simply typing a command name.
      // Backspace, Ctrl+U, Ctrl+W and Tab keep it going.
      if (/[\x00-\x08\x0a-\x14\x16\x18-\x1f]/.test(d)) return reset();
      if (start || !/^[^\x00-\x1f\x7f]+$/.test(d)) return;
      if (t.buffer.active.type !== "normal" && !o.tmux()) return;
      const { x, row } = line();
      if (!row || !isShellPrompt(row.translateToString(false, 0, x)) || row.translateToString(true, x).trim()) return;
      const marker = t.registerMarker(0);
      if (marker) start = { marker, col: x };
    },
    /** True when the key was used here and must not reach the shell. */
    key(e: KeyboardEvent): boolean {
      if (!state || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return false;
      const { items, index } = state;
      switch (e.key) {
        case "Tab":
          // A complete name: leave Tab to the shell's own completion.
          if (index < 0 && exact) {
            show(null);
            return false;
          }
          accept(items[Math.max(index, 0)]);
          return true;
        case "Enter":
          if (index < 0) return false;
          accept(items[index]);
          return true;
        case "ArrowDown":
          show({ ...state, index: Math.min(index + 1, items.length - 1) });
          return true;
        case "ArrowUp":
          // Until something is highlighted, Up is still the shell's history.
          if (index < 0) return false;
          show({ ...state, index: index - 1 });
          return true;
        case "Escape":
          dismissed = true;
          show(null);
          return true;
      }
      return false;
    },
    pick: (s: Suggestion) => state && accept(s),
    reset,
    dispose() {
      reset();
      subs.forEach((s) => s.dispose());
    },
  };
}

export type Suggester = ReturnType<typeof createSuggester>;
