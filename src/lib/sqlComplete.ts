// SQL highlighting and autocomplete (M6.1). CodeMirror's SQL package offers
// keywords, tables, and columns after "alias."; the source below adds the
// columns of the tables a statement already uses, without a prefix.
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { MariaSQL, MySQL, PostgreSQL, sql, SQLite, StandardSQL, type SQLDialect, type SQLNamespace } from "@codemirror/lang-sql";
import { LanguageSupport, syntaxTree } from "@codemirror/language";
import type { DbCompletions } from "./types";

const DIALECTS = { postgres: PostgreSQL, mysql: MySQL, mariadb: MariaSQL, sqlite: SQLite, standard: StandardSQL };

const NAME = "(?:\"[^\"]+\"|`[^`]+`|\\[[^\\]]+\\]|[\\w$]+)";
const TABLE = new RegExp(`^\\s*(?:only\\s+)?(${NAME})(?:\\s*\\.\\s*(${NAME}))?`, "i");
/** Where a list of tables ends. */
const NEXT_CLAUSE = /\b(?:where|on|using|set|values|select|group|order|having|limit|offset|union|intersect|except|returning|join|left|right|inner|full|cross|natural|from|into|update)\b|[();]/i;

const unquote = (s: string) => (/^["`[]/.test(s) ? s.slice(1, -1) : s);

/** The tables named after FROM, JOIN, UPDATE and INTO in one statement. */
export function tablesIn(statement: string): { schema?: string; name: string }[] {
  const out: { schema?: string; name: string }[] = [];
  for (const m of statement.matchAll(/\b(?:from|join|update|into)\b/gi)) {
    const rest = statement.slice(m.index + m[0].length);
    const list = rest.slice(0, rest.search(NEXT_CLAUSE) >= 0 ? rest.search(NEXT_CLAUSE) : undefined);
    for (const part of list.split(",")) {
      const t = TABLE.exec(part);
      if (t) out.push(t[2] ? { schema: unquote(t[1]), name: unquote(t[2]) } : { name: unquote(t[1]) });
    }
  }
  return out;
}

/** The statement around `pos`. A `;` inside a string cuts it short, which only costs suggestions. */
function statementAt(doc: string, pos: number): string {
  const end = doc.indexOf(";", pos);
  return doc.slice(pos ? doc.lastIndexOf(";", pos - 1) + 1 : 0, end < 0 ? undefined : end);
}

function columnSource(names: DbCompletions, dialect: SQLDialect, plain: RegExp) {
  const quote = dialect === MySQL || dialect === MariaSQL ? "`" : '"';
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  return (cx: CompletionContext): CompletionResult | null => {
    const word = cx.matchBefore(/[\w$]+$/);
    if (!word && !cx.explicit) return null;
    const from = word?.from ?? cx.pos;
    // After a dot CodeMirror's own source knows better.
    if (from > 0 && cx.state.sliceDoc(from - 1, from) === ".") return null;
    if (/String|Comment/.test(syntaxTree(cx.state).resolveInner(cx.pos, -1).name)) return null;
    const used = tablesIn(statementAt(cx.state.doc.toString(), cx.pos));
    const seen = new Set<string>();
    const options = used.flatMap((u) => {
      const t = names.tables.find((t) => same(t.name, u.name) && same(t.schema, u.schema ?? names.defaultSchema));
      return (t?.columns ?? [])
        .filter((c) => !seen.has(c) && seen.add(c))
        .map((c) => ({ label: c, detail: t!.name, type: "property", boost: 10, apply: plain.test(c) ? c : `${quote}${c.split(quote).join(quote + quote)}${quote}` }));
    });
    return options.length ? { from, options, validFor: /^[\w$]*$/ } : null;
  };
}

export function sqlLanguage(name: keyof typeof DIALECTS, names: DbCompletions | null): LanguageSupport {
  const dialect = DIALECTS[name];
  if (!names) return sql({ dialect, upperCaseKeywords: true });
  const schema: Record<string, Record<string, string[]>> = {};
  for (const t of names.tables) (schema[t.schema] ??= {})[t.name] = t.columns;
  const base = sql({ dialect, upperCaseKeywords: true, schema: schema as SQLNamespace, defaultSchema: names.defaultSchema || undefined });
  // PostgreSQL folds unquoted names to lower case, so others need quotes.
  const plain = name === "postgres" ? /^[a-z_][a-z0-9_$]*$/ : /^[A-Za-z_][\w$]*$/;
  return new LanguageSupport(base.language, [base.support, base.language.data.of({ autocomplete: columnSource(names, dialect, plain) })]);
}
