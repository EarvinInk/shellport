// Terminal hardening (PL.5): what a server prints is untrusted input.

/** Longest OSC/DCS/APC string passed on (xterm.js itself buffers up to 10 MB each). */
export const MAX_STRING = 128 * 1024;
/** Digits kept per number in a CSI sequence. xterm.js loops up to 2^31 times on one ("scroll up 2147483647"), freezing the window. */
const MAX_DIGITS = 4;

const ESC = 0x1b;
const CAN = 0x18;
const SUB = 0x1a;
const BEL = 0x07;

// Where we are in the output. C2: after 0xC2, the first half of a C1 control in UTF-8.
const S = { Ground: 0, Esc: 1, C2: 2, Csi: 3, String: 4, StringC2: 5 } as const;

/**
 * Passes terminal output through, cutting off endless strings and capping
 * the numbers in control sequences. Keeps its place between chunks; use a new
 * one for each session.
 */
export class OutputGuard {
  private s: (typeof S)[keyof typeof S] = S.Ground;
  private osc = false;
  private len = 0;
  private digits = 0;

  push(data: Uint8Array): Uint8Array {
    // Plain text is most of it: nothing to track, nothing to copy.
    if (this.s === S.Ground && data.indexOf(ESC) < 0 && data.indexOf(0xc2) < 0) return data;
    // One more: a dropped 0xC2 can turn out to matter in the next chunk.
    const out = new Uint8Array(data.length + 1);
    let n = 0;
    for (let i = 0; i < data.length; i++) {
      const b = data[i];
      switch (this.s) {
        case S.Ground:
          if (b === ESC) this.s = S.Esc;
          else if (b === 0xc2) this.s = S.C2;
          break;
        case S.Esc:
          this.esc(b);
          break;
        case S.C2:
          this.s = S.Ground;
          if (b >= 0x80 && b <= 0x9f) this.esc(b - 0x40);
          break;
        case S.Csi:
          if (b === ESC) this.s = S.Esc;
          else if (b === CAN || b === SUB || (b >= 0x40 && b <= 0x7e)) this.s = S.Ground;
          else if (b === 0xc2) this.s = S.C2;
          else if (b >= 0x30 && b <= 0x39) {
            // Leading zeros don't count: "0000000005" is still 5.
            if (b !== 0x30 || this.digits) this.digits++;
            if (this.digits > MAX_DIGITS) continue;
          } else if (b >= 0x20) this.digits = 0;
          break;
        case S.String:
        case S.StringC2: {
          const second = this.s === S.StringC2;
          this.s = S.String;
          const over = this.len > MAX_STRING;
          if (b === ESC) this.s = S.Esc;
          else if (b === CAN || b === SUB || (b === BEL && this.osc)) {
            this.s = S.Ground;
            if (over) continue;
          } else if (second && b >= 0x80 && b <= 0x9f) {
            this.s = S.Ground;
            this.esc(b - 0x40);
            // The 0xC2 before it was dropped too.
            if (over) out[n++] = 0xc2;
          } else {
            if (b === 0xc2) this.s = S.StringC2;
            if (++this.len > MAX_STRING) {
              // Cancel the string once, then drop the rest of it.
              if (this.len === MAX_STRING + 1) out[n++] = CAN;
              continue;
            }
          }
          break;
        }
      }
      out[n++] = b;
    }
    return out.subarray(0, n);
  }

  /** The byte after ESC (C1 controls are the same letters, moved up by 0x40). */
  private esc(b: number) {
    this.len = 0;
    this.digits = 0;
    if (b === 0x5b) this.s = S.Csi;
    else if (b === 0x5d || b === 0x50 || b === 0x58 || b === 0x5e || b === 0x5f) {
      this.s = S.String;
      this.osc = b === 0x5d;
    } else if (b === ESC) this.s = S.Esc;
    else this.s = S.Ground;
  }
}

/** Undo what a program may have left switched on, so the next session starts clean. */
export const RESET_MODES =
  "\x18" + // end an unfinished sequence
  "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1004l\x1b[?1005l\x1b[?1006l\x1b[?1015l" + // mouse and focus reports
  "\x1b[?2004l\x1b[?1l\x1b>\x1b[?2026l" + // bracketed paste, cursor and keypad keys, held redraws
  "\x1b[!p\x1b[?25h\x1b[?7h" + // margins, colours, cursor, wrapping
  "\x1b]104\x07\x1b]110\x07\x1b]111\x07\x1b]112\x07"; // palette

// Marks that reorder or hide text: bidi controls, zero-width space, word joiner, BOM.
const HIDDEN = "\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff";
const hiddenRe = new RegExp(`[${HIDDEN}]`);
const titleRe = new RegExp(`[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029${HIDDEN}]+`, "g");

/** A title set by a program, fit for a tab. */
export function cleanTitle(s: string): string {
  const t = [...s.slice(0, 1000).replace(titleRe, " ").replace(/\s+/g, " ").trim()];
  return t.length > 80 ? t.slice(0, 79).join("") + "…" : t.join("");
}

/**
 * Text to paste, without control characters. An escape sequence in it could
 * end "bracketed paste" early, making the shell run what follows.
 */
export function cleanPaste(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "");
}

/** Does it contain characters you can't see that change how it reads? */
export const hasHiddenText = (s: string): boolean => hiddenRe.test(s);

/** The first lines of a text, with invisible characters shown as "�". */
export function preview(s: string, lines = 6, width = 100): string {
  const all = s.replace(new RegExp(`[${HIDDEN}]`, "g"), "�").replace(/\s+$/, "").split(/\r\n|\r|\n/);
  const cut = all.slice(0, lines).map((l) => (l.length > width ? l.slice(0, width - 1) + "…" : l));
  return cut.join("\n") + (all.length > lines ? `\n… ${all.length - lines} more` : "");
}

/** The text of a clipboard write (OSC 52, "c;<base64>"); null for reads and nonsense. */
export function clipboardWrite(data: string): string | null {
  const m = /^[a-z0-7]*;([A-Za-z0-9+/=\s]+)$/.exec(data);
  if (!m) return null;
  try {
    const bytes = Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0));
    return cleanPaste(new TextDecoder().decode(bytes)) || null;
  } catch {
    return null;
  }
}

/** What to ask before opening a link: where it really goes comes first. Null if it can't be opened. */
export function linkQuestion(uri: string): { url: string; text: string } | null {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const shown = u.href.length > 500 ? `${u.href.slice(0, 400)}…${u.href.slice(-60)}` : u.href;
  const notes = [`It goes to ${u.host}.`];
  // https://github.com@evil.example goes to evil.example.
  if (u.username || u.password) notes.push(`The part before the @ is a user name, not the site.`);
  if (/(^|\.)xn--/.test(u.hostname)) notes.push("The name has letters from other alphabets that can look like ordinary ones.");
  return { url: u.href, text: `Open this link in your browser?\n\n${shown}\n\n${notes.join("\n")}` };
}
