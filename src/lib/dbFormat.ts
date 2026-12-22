// Turning result rows into text: for the grid, the clipboard and files (M6.2).
import type { Cell, DbEngine, StatementResult } from "./types";

export function cellText(c: Cell): string {
  switch (c.t) {
    case "null":
      return "";
    case "bool":
      return c.v ? "true" : "false";
    default:
      return String(c.v);
  }
}

/** Type names whose text values are numbers (e.g. numeric, bigint unsigned). */
export const NUMERIC_TYPE = /^(numeric|decimal|money|(tiny|small|medium|big)?int(eger)?\d?( unsigned)?|float\d?|double|real|oid|year)\b/;

export type RowFormat = "tsv" | "csv" | "json" | "insert";
export const FORMATS: { id: RowFormat; label: string; ext: string }[] = [
  { id: "csv", label: "CSV", ext: "csv" },
  { id: "json", label: "JSON", ext: "json" },
  { id: "insert", label: "INSERT statements", ext: "sql" },
  { id: "tsv", label: "Tab-separated", ext: "tsv" },
];

export function quoteName(engine: DbEngine, name: string): string {
  const q = engine === "mysql" ? "`" : '"';
  return q + name.split(q).join(q + q) + q;
}

export function sqlLiteral(engine: DbEngine, c: Cell, typeName: string): string {
  switch (c.t) {
    case "null":
      return "NULL";
    case "bool":
      return c.v ? "true" : "false";
    case "int":
    case "float":
      return String(c.v);
    case "bytes":
      return engine === "postgres" ? `'${c.v}'` : `X'${c.v.replace(/^\\x/, "")}'`;
    default: {
      if (NUMERIC_TYPE.test(typeName) && /^-?\d+(\.\d+)?$/.test(c.v)) return c.v;
      const s = c.v.replace(/'/g, "''");
      if (engine === "sqlite" || !s.includes("\\")) return `'${s}'`;
      return `${engine === "postgres" ? "E" : ""}'${s.replace(/\\/g, "\\\\")}'`;
    }
  }
}

function csvField(c: Cell): string {
  const s = cellText(c);
  // An empty string is quoted, so it differs from NULL (left empty).
  return /[",\r\n]|^\s|\s$/.test(s) || (c.t !== "null" && s === "") ? `"${s.replace(/"/g, '""')}"` : s;
}

/** A value as JSON text. JSON columns go in as they are, so no digit of a big number is lost. */
function jsonValue(c: Cell): string {
  if (c.t === "null") return "null";
  if (c.t === "json") {
    try {
      JSON.parse(c.v);
      return c.v;
    } catch {
      /* not valid JSON: keep it as text */
    }
  }
  // Exact decimals and ids beyond 2^53 arrive as text and stay text.
  return JSON.stringify(c.v);
}

export function formatRows(format: RowFormat, engine: DbEngine, r: StatementResult, rows: Cell[][]): string {
  const names = r.columns.map((c) => c.name);
  switch (format) {
    case "tsv": {
      const flat = (c: Cell) => cellText(c).replace(/[\t\r\n]+/g, " ");
      return [names.join("\t"), ...rows.map((row) => row.map(flat).join("\t"))].join("\n");
    }
    case "csv":
      return [names.map((n) => csvField({ t: "text", v: n })).join(","), ...rows.map((row) => row.map(csvField).join(","))].join("\r\n") + "\r\n";
    case "json": {
      // Two columns can share a name; number the later ones.
      const seen = new Map<string, number>();
      const keys = names.map((n) => {
        const k = (seen.get(n) ?? 0) + 1;
        seen.set(n, k);
        return k === 1 ? n : `${n}_${k}`;
      });
      return `[\n${rows.map((row) => `  {${row.map((c, i) => `${JSON.stringify(keys[i])}: ${jsonValue(c)}`).join(", ")}}`).join(",\n")}\n]\n`;
    }
    case "insert": {
      const table = r.source ? `${quoteName(engine, r.source.schema)}.${quoteName(engine, r.source.table)}` : "table_name";
      const cols = names.map((n, i) => quoteName(engine, r.source?.columns[i] ?? n)).join(", ");
      return rows.map((row) => `INSERT INTO ${table} (${cols}) VALUES (${row.map((c, i) => sqlLiteral(engine, c, r.columns[i].typeName)).join(", ")});`).join("\n");
    }
  }
}
