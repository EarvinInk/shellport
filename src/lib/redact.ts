// Finding what identifies you or your servers in text (PL.2). Streamer mode
// covers it on screen and diagnostic reports replace it: one set of rules.

export interface Known {
  /** Host names and addresses you saved. */
  hosts: string[];
  users: string[];
}
export type PrivateKind = "address" | "host" | "user";
export interface PrivateSpan {
  start: number;
  end: number;
  kind: PrivateKind;
}

/** Names that say nothing about you, and would cover half the screen. */
const COMMON = /^(root|admin|administrator|user|users|guest|git|www-data|nobody|daemon|localhost|localhost\.localdomain|local|default|postgres|mysql|sqlite|docker|podman|ubuntu|debian|home|null|true|false)$/i;

const OCTET = String.raw`(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)`;
const IPV4 = String.raw`(?<![\w.])(?:${OCTET}\.){3}${OCTET}(?![\w]|\.\d)`;
const IPV6 = String.raw`(?<![\w:.])(?:(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|(?=[0-9a-fA-F:]*::)(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}(?:(?<=:)(?:${OCTET}\.){3}${OCTET})?)(?![\w:])`;
const MAC = String.raw`(?<![\w:])(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}(?![\w:])`;
const LOGIN = String.raw`(?<![\w.@/+-])([A-Za-z_][\w.+-]{0,63})@(\[[0-9a-fA-F:.]+\]|(?:${OCTET}\.){3}${OCTET}|[A-Za-z][\w-]*(?:\.[\w-]+)*)`;

/** This computer or "any address": nothing to hide. */
const HARMLESS = /^(127\.|0\.0\.0\.0$|255\.255\.255\.|::1?$)/;

const quote = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function words(list: string[], min: number): string | null {
  const l = [...new Set(list.map((x) => x.trim()))].filter((x) => x.length >= min && !COMMON.test(x) && !HARMLESS.test(x)).sort((a, b) => b.length - a.length);
  return l.length ? `(?<![\\w-])(?:${l.map(quote).join("|")})(?![\\w-])` : null;
}

/** A finder for these known names; build it once and reuse it. */
export function finder(known: Known): (text: string) => PrivateSpan[] {
  const rules: { re: RegExp; kind: PrivateKind }[] = [
    { re: new RegExp(`${MAC}|${IPV4}|${IPV6}`, "g"), kind: "address" },
  ];
  // The short name matters too: a prompt shows "web1" for web1.example.com.
  const short = known.hosts.filter((h) => /[a-z]/i.test(h) && !h.includes(":")).map((h) => h.split(".")[0]);
  const hosts = words([...known.hosts, ...short], 3);
  if (hosts) rules.push({ re: new RegExp(hosts, "gi"), kind: "host" });
  const users = words(known.users, 3);
  if (users) rules.push({ re: new RegExp(users, "g"), kind: "user" });
  const login = new RegExp(LOGIN, "g");

  return (text) => {
    const found: PrivateSpan[] = [];
    if (text.length < 3) return found;
    const add = (start: number, end: number, kind: PrivateKind) => {
      if (!found.some((f) => start < f.end && end > f.start)) found.push({ start, end, kind });
    };
    if (text.includes("@"))
      for (const m of text.matchAll(login)) {
        const at = m.index + m[1].length;
        if (!COMMON.test(m[1])) add(m.index, at, "user");
        if (!COMMON.test(m[2]) && !HARMLESS.test(m[2])) add(at + 1, at + 1 + m[2].length, /^[\d[]/.test(m[2]) ? "address" : "host");
      }
    for (const { re, kind } of rules) for (const m of text.matchAll(re)) if (!HARMLESS.test(m[0])) add(m.index, m.index + m[0].length, kind);
    return found.sort((a, b) => a.start - b.start);
  };
}

/** Replaces private parts with "<host-1>", the same one each time, so a report still makes sense. */
export function redactor(known: Known): (text: string) => string {
  const find = finder(known);
  const names = new Map<string, string>();
  const count = { address: 0, host: 0, user: 0 };
  return (text) => {
    let out = "";
    let at = 0;
    for (const { start, end, kind } of find(text)) {
      const what = text.slice(start, end).toLowerCase();
      let name = names.get(what);
      if (!name) names.set(what, (name = `<${kind}-${++count[kind]}>`));
      out += text.slice(at, start) + name;
      at = end;
    }
    return out + text.slice(at);
  };
}
