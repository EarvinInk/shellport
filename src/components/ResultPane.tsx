// One query result: the grid, its status bar, copy and export (M6.2), and
// editing rows (M6.5).
import { ask } from "@tauri-apps/plugin-dialog";
import clsx from "clsx";
import { Copy, Loader2, Pencil, Plus, ShieldAlert } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { FORMATS, formatRows, type RowFormat } from "../lib/dbFormat";
import { api } from "../lib/ipc";
import type { Cell, DbConnected, DbKeyPart, DbNewValue, DbRowEdit, DbTableInfo, QueryOutput, StatementResult } from "../lib/types";
import { useApp } from "../store";
import { type CellRef, ResultGrid } from "./ResultGrid";
import { Button, Modal, ProdBadge } from "./ui";

/** Unsaved changes. New rows come after the loaded ones; a column they leave out gets its default. */
export interface RowChanges {
  edited: Map<number, Record<string, string | null>>;
  deleted: Set<number>;
  added: Record<string, string | null>[];
}
const none = (): RowChanges => ({ edited: new Map(), deleted: new Set(), added: [] });

export function plural(n: number, word: string) {
  return `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;
}

export function ResultPane({
  conn,
  dbName,
  out,
  result: r,
  running,
  onDirty,
  onSaved,
}: {
  conn: DbConnected | null;
  dbName: string;
  out: QueryOutput;
  result: StatementResult;
  running: boolean;
  /** Tells the tab whether there are unsaved changes. */
  onDirty: (n: number) => void;
  /** Changes were saved: load the rows again. */
  onSaved: () => void;
}) {
  const { toast, error } = useApp.getState();
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [info, setInfo] = useState<DbTableInfo | null>(null);
  const [editing, setEditing] = useState(false);
  const [changes, setChanges] = useState<RowChanges>(none);
  const [review, setReview] = useState<string[] | null>(null);
  const [saving, setSaving] = useState(false);
  const gridRef = useRef<HTMLDivElement>(null);
  const engine = conn?.engine ?? "postgres";
  const source = r.source;
  const count = changes.edited.size + changes.deleted.size + changes.added.length;

  useEffect(() => {
    onDirty(count);
    return () => onDirty(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [count]);

  /** The table column behind each result column (null: computed, or not editable). */
  const columns = useMemo(() => {
    if (!editing || !info || !source) return null;
    return source.columns.map((name) => info.columns.find((c) => c.name === name) ?? null);
  }, [editing, info, source]);

  const startEditing = async () => {
    if (!conn || !source) return;
    try {
      const t = await api.dbTableInfo(conn.sessionId, source.schema, source.table);
      if (t.locked) return toast(`These rows can't be edited: ${t.locked}.`, "error");
      const missing = t.columns.filter((c) => c.primaryKey && !source.columns.includes(c.name)).map((c) => c.name);
      if (missing.length) return toast(`Add the primary key (${missing.join(", ")}) to the query to edit these rows.`, "error");
      setInfo(t);
      setEditing(true);
    } catch (e) {
      error(e);
    }
  };

  const discard = async () => {
    if (count && !(await ask(`This drops ${plural(count, "unsaved row change")}.`, { title: "Discard changes?", kind: "warning", okLabel: "Discard" }))) return;
    setChanges(none());
    setEditing(false);
  };

  const canEdit = (col: number): string | null => {
    const c = columns?.[col];
    if (!c) return "This column is computed by the query";
    if (c.generated) return `${c.name} is computed by the server`;
    if (c.binary) return `${c.name} holds binary data, which can't be edited here`;
    return null;
  };

  const setValue = ({ row, col }: CellRef, value: string | null) => {
    const c = columns?.[col];
    if (!c) return;
    setChanges((old) => {
      if (row >= r.rows.length) {
        const added = old.added.map((a, i) => (i === row - r.rows.length ? { ...a, [c.name]: value } : a));
        return { ...old, added };
      }
      const edited = new Map(old.edited);
      const next = { ...edited.get(row), [c.name]: value };
      // Back to what was loaded: no change after all.
      const was = r.rows[row][col];
      if (value === null ? was.t === "null" : was.t !== "null" && String(was.v) === value) delete next[c.name];
      if (Object.keys(next).length) edited.set(row, next);
      else edited.delete(row);
      return { ...old, edited };
    });
  };

  const toggleDelete = (rows: number[]) =>
    setChanges((old) => {
      const deleted = new Set(old.deleted);
      const loaded = rows.filter((i) => i < r.rows.length);
      const undo = loaded.length > 0 && loaded.every((i) => deleted.has(i));
      loaded.forEach((i) => (undo ? deleted.delete(i) : deleted.add(i)));
      const gone = new Set(rows.map((i) => i - r.rows.length));
      return { ...old, deleted, added: old.added.filter((_, i) => !gone.has(i)) };
    });

  const toEdits = (): DbRowEdit[] => {
    const key = (row: number): DbKeyPart[] =>
      info!.columns.filter((c) => c.primaryKey).map((c) => ({ column: c.name, value: r.rows[row][source!.columns.indexOf(c.name)] }));
    const set = (v: Record<string, string | null>): DbNewValue[] => Object.entries(v).map(([column, value]) => ({ column, value }));
    return [
      ...[...changes.deleted].map((i): DbRowEdit => ({ kind: "delete", key: key(i) })),
      ...[...changes.edited].filter(([i]) => !changes.deleted.has(i)).map(([i, v]): DbRowEdit => ({ kind: "update", key: key(i), set: set(v) })),
      ...changes.added.map((v): DbRowEdit => ({ kind: "insert", set: set(v) })),
    ];
  };

  const save = async (confirmed: boolean) => {
    if (!conn || !source) return;
    setSaving(true);
    try {
      const sql = await api.dbEditRows(conn.sessionId, source.schema, source.table, toEdits(), confirmed);
      if (!confirmed) return setReview(sql);
      setReview(null);
      setChanges(none());
      onDirty(0);
      toast(out.tx === "idle" ? `Saved ${plural(sql.length, "change")}` : `Made ${plural(sql.length, "change")} in the open transaction; commit to keep`, "success");
      onSaved();
    } catch (e) {
      setReview(null);
      error(e);
    } finally {
      setSaving(false);
    }
  };

  const picked = useMemo(() => [...selected].filter((i) => i < r.rows.length).sort((a, b) => a - b), [selected, r]);
  const rowsFor = (rows?: number[]): Cell[][] => (rows?.length ? rows : picked.length ? picked : null)?.map((i) => r.rows[i]) ?? r.rows;
  const copy = (f: RowFormat, rows?: number[]) => {
    const list = rowsFor(rows);
    navigator.clipboard.writeText(formatRows(f, engine, r, list)).then(() => toast(`Copied ${plural(list.length, "row")}`), error);
  };
  const exportFile = async (f: RowFormat) => {
    const list = rowsFor();
    try {
      const base = source?.table ?? `${dbName} results`;
      const path = await api.dbExport(`${base}.${FORMATS.find((x) => x.id === f)!.ext}`, formatRows(f, engine, r, list));
      if (path) toast(`Exported ${plural(list.length, "row")} to ${path}`, "success");
    } catch (e) {
      error(e);
    }
  };

  const hasRows = r.columns.length > 0;
  return (
    <>
      {editing && (
        <div className="flex shrink-0 items-center gap-2 border-b border-border bg-surface-1 px-3 py-1.5 text-xs" role="status">
          <Pencil size={12} className="shrink-0 text-accent-fg" />
          <span className="min-w-0 flex-1 truncate">
            Editing <span className="font-medium">{source?.table}</span>
            <span className="text-fg-subtle">{count ? ` · ${plural(count, "unsaved change")}` : " · Enter or double-click a cell to change it, Delete sets NULL"}</span>
          </span>
          <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={() => setChanges((c) => ({ ...c, added: [...c.added, {}] }))}>
            <Plus size={12} /> Add row
          </Button>
          <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={discard}>
            {count ? "Discard" : "Done"}
          </Button>
          <Button size="sm" variant="primary" className="h-6 px-2 text-xs" disabled={!count || saving || running || !conn} onClick={() => save(false)}>
            Review and save
          </Button>
        </div>
      )}
      <div ref={gridRef} className="min-h-0 flex-1 overflow-auto">
        <ResultGrid
          r={r}
          scrollRef={gridRef}
          selected={selected}
          onSelect={setSelected}
          onCopyRows={copy}
          edit={columns ? { columns, changes, canEdit, setValue, toggleDelete } : null}
        />
      </div>
      <div className="flex h-7 shrink-0 items-center gap-3 border-t border-border bg-surface-1 px-3 text-xs text-fg-muted">
        {running && <Loader2 size={12} className="animate-spin" />}
        <span className="shrink-0">{hasRows ? plural(r.rows.length, "row") : `${plural(r.rowsAffected ?? 0, "row")} affected`}</span>
        {picked.length > 0 && <span className="shrink-0 text-accent-fg">{picked.length.toLocaleString()} selected</span>}
        {r.truncated && <span className="shrink-0 text-warn">Stopped at the row limit; more rows exist</span>}
        <span className="shrink-0">{out.elapsedMs} ms</span>
        {out.notices.length > 0 && (
          <span className="truncate text-accent-fg" title={out.notices.join("\n")}>
            {out.notices[out.notices.length - 1]}
            {out.notices.length > 1 ? ` (+${out.notices.length - 1})` : ""}
          </span>
        )}
        <div className="flex-1" />
        {hasRows && source && conn && conn.safety !== "read-only" && !editing && (
          <button className="flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 hover:bg-surface-3 hover:text-fg cursor-pointer" onClick={startEditing} title={`Change, add or delete rows of ${source.table}`}>
            <Pencil size={12} /> Edit rows
          </button>
        )}
        {hasRows && <CopyMenu label={picked.length ? plural(picked.length, "selected row") : plural(r.rows.length, "row")} onCopy={copy} onExport={exportFile} />}
      </div>
      {review && (
        <Modal
          title={`Save ${plural(review.length, "change")}?`}
          onClose={() => setReview(null)}
          width="max-w-2xl"
          footer={
            <>
              <span className="mr-auto text-xs text-fg-subtle">All of them are saved, or none if one fails.</span>
              <Button onClick={() => setReview(null)}>Cancel</Button>
              <Button variant={conn?.production || changes.deleted.size ? "danger" : "primary"} autoFocus={!conn?.production} disabled={saving} onClick={() => save(true)}>
                {saving ? "Saving…" : conn?.production ? "Save on production" : "Save"}
              </Button>
            </>
          }
        >
          <p className="mb-3 flex items-center gap-2 text-sm text-fg-muted">
            {conn?.production && <ShieldAlert size={15} className="text-danger" />}
            These statements run on <span className="font-medium text-fg">{dbName}</span>
            {conn?.production && <ProdBadge />}
          </p>
          <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md bg-surface-0 p-3 font-mono text-xs select-text">{review.map((s) => `${s};`).join("\n")}</pre>
        </Modal>
      )}
    </>
  );
}

/** Copy or export the selected rows, or all that are loaded. */
function CopyMenu({ label, onCopy, onExport }: { label: string; onCopy: (f: RowFormat) => void; onExport: (f: RowFormat) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    box.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    const close = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", esc);
    };
  }, [open]);
  const item = (text: string, action: () => void) => (
    <button
      key={text}
      role="menuitem"
      className="rounded-md px-2.5 py-1 text-left text-xs text-fg hover:bg-surface-4 focus:bg-surface-4 focus:outline-none cursor-pointer"
      onClick={() => {
        setOpen(false);
        action();
      }}
    >
      {text}
    </button>
  );
  return (
    <div ref={box} className="relative shrink-0">
      <button className={clsx("flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-surface-3 hover:text-fg cursor-pointer", open && "bg-surface-3 text-fg")} onClick={() => setOpen(!open)} aria-expanded={open} aria-haspopup="menu">
        <Copy size={12} /> Copy or export
      </button>
      {open && (
        <div role="menu" className="absolute bottom-full right-0 z-30 mb-1 w-80 rounded-lg border border-border bg-surface-2 p-2 shadow-2xl">
          <div className="grid grid-cols-2 gap-x-2">
            <div className="flex flex-col">
              <span className="px-2.5 pb-1 text-2xs text-fg-subtle">Copy {label}</span>
              {FORMATS.map((f) => item(f.label, () => onCopy(f.id)))}
            </div>
            <div className="flex flex-col">
              <span className="px-2.5 pb-1 text-2xs text-fg-subtle">Save to a file</span>
              {FORMATS.map((f) => item(`${f.label}…`, () => onExport(f.id)))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
