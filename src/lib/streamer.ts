// Streamer mode (PL.2): covers addresses, host names and user names on screen.
//
// Works on the finished page rather than in each component, so new screens are
// covered too: private text is replaced with dots right after each change,
// before the browser paints it. React and xterm.js only ever write to the page,
// so they don't notice. (The CSS Custom Highlight API would be the natural fit,
// but WebKitGTK 2.52 paints it over the wrong text.)
//
// The code editor reads its page text back, so it is never touched here; it
// covers matches itself with `privateSpans` (see EditorImpl).
import { finder, type Known, type PrivateSpan } from "./redact";

const DOT = "•";
/** Fired on `window` when streamer mode starts, stops or learns new names. */
export const STREAMER_EVENT = "shellport-streamer";
/** Text that reads as one piece although it is split over several elements. */
const LINE = ".xterm-rows > div, pre";
const FIELDS = "input:not([type=checkbox]):not([type=password]), textarea, select";

let current: ((text: string) => PrivateSpan[]) | null = null;
/** The parts to cover in a text; none while streamer mode is off. */
export const privateSpans = (text: string): PrivateSpan[] => current?.(text) ?? [];

/** Start covering; returns how to stop. Call again (after stopping) when the known names change. */
export function startStreamer(known: Known): () => void {
  const find = finder(known);
  current = find;
  const covered = new Map<Text, { was: string; now: string }>();

  const scan = (area: Element) => {
    const walk = document.createTreeWalker(area, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (n) => {
      if (n.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
      const e = n as Element;
      return /^(SCRIPT|STYLE|TEXTAREA|OPTION)$/.test(e.tagName) || e.classList.contains("cm-content") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
    });
    let group: Element | null = null;
    let nodes: { node: Text; at: number }[] = [];
    let text = "";
    const flush = () => {
      const spans = find(text);
      if (spans.length)
        for (const { node, at } of nodes) {
          const was = node.data;
          let now = was;
          for (const s of spans) {
            const a = Math.max(0, s.start - at);
            const b = Math.min(was.length, s.end - at);
            if (a < b) now = now.slice(0, a) + DOT.repeat(b - a) + now.slice(b);
          }
          if (now === was) continue;
          // Covered bit by bit (a name learned late): remember the true text, not our dots.
          const before = covered.get(node);
          covered.set(node, { was: before?.now === was ? before.was : was, now });
          node.data = now;
        }
      nodes = [];
      text = "";
    };
    for (let n = walk.nextNode() as Text | null; n; n = walk.nextNode() as Text | null) {
      const g = n.parentElement!.closest(LINE) ?? n.parentElement;
      if (g !== group) flush();
      group = g;
      nodes.push({ node: n, at: text.length });
      text += n.data;
    }
    flush();
  };

  const fields = () => {
    for (const f of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(FIELDS)) {
      if (f.closest(".xterm, .cm-content")) continue;
      const text = f instanceof HTMLSelectElement ? (f.selectedOptions[0]?.text ?? "") : f.value;
      const on = !!text && (f.closest("[data-private]") !== null || find(text).length > 0);
      if (f.hasAttribute("data-covered") !== on) f.toggleAttribute("data-covered", on);
    }
  };

  const watch = new MutationObserver((changes) => {
    // Terminals redraw often; look only at the lines that changed.
    const lines = new Set<Element>();
    let page = false;
    for (const c of changes) {
      const e = c.target instanceof Element ? c.target : c.target.parentElement;
      const line = e?.closest(".xterm-rows > div");
      if (line) lines.add(line);
      else page = true;
    }
    if (page) {
      for (const n of covered.keys()) if (!n.isConnected) covered.delete(n);
      scan(document.body);
      fields();
    } else {
      lines.forEach(scan);
      if (covered.size > 5000) for (const n of covered.keys()) if (!n.isConnected) covered.delete(n);
    }
    // Our own edits need no second look.
    watch.takeRecords();
  });

  // Tooltips: swap the text while the pointer is there.
  const swapped = new Map<Element, string>();
  const hide = (e: Event) => {
    for (let el = e.target instanceof Element ? e.target.closest("[title]") : null; el; el = el.parentElement?.closest("[title]") ?? null) {
      const t = el.getAttribute("title")!;
      const m = find(t);
      if (!m.length || swapped.has(el)) continue;
      swapped.set(el, t);
      el.setAttribute("title", m.reduceRight((s, x) => s.slice(0, x.start) + DOT.repeat(3) + s.slice(x.end), t));
    }
  };
  const restore = () => {
    for (const [el, t] of swapped) if (el.getAttribute("title")?.includes(DOT)) el.setAttribute("title", t);
    swapped.clear();
  };

  scan(document.body);
  fields();
  watch.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["value"] });
  document.addEventListener("input", fields, true);
  document.addEventListener("change", fields, true);
  document.addEventListener("mouseover", hide, true);
  document.addEventListener("mouseout", restore, true);
  window.dispatchEvent(new Event(STREAMER_EVENT));
  return () => {
    watch.disconnect();
    current = null;
    document.removeEventListener("input", fields, true);
    document.removeEventListener("change", fields, true);
    document.removeEventListener("mouseover", hide, true);
    document.removeEventListener("mouseout", restore, true);
    restore();
    for (const [n, t] of covered) if (n.data === t.now) n.data = t.was;
    document.querySelectorAll("[data-covered]").forEach((f) => f.removeAttribute("data-covered"));
    window.dispatchEvent(new Event(STREAMER_EVENT));
  };
}
