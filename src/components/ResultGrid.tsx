// The result grid: only visible rows are drawn. Sorting, resizing, selecting
// rows, and (with `edit`) changing values in place.
import clsx from "clsx";
import { ArrowDown, ArrowUp, Copy } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { cellText, NUMERIC_TYPE, type RowFormat } from "../lib/dbFormat";
import { clamp, startDrag } from "../lib/drag";
import type { Cell, DbTableColumn, StatementResult } from "../lib/types";
import { useApp } from "../store";
import { ContextMenu } from "./ContextMenu";
import type { RowChanges } from "./ResultPane";
import { Button, Empty, Modal, TextArea } from "./ui";

/** A cell by row index in the result (new rows follow the loaded ones). */
export interface CellRef {
  row: number;
  col: number;
}

export interface GridEdit {
  columns: (DbTableColumn | null)[];
  changes: RowChanges;
  /** Why a column can't be edited, or null. */
  canEdit: (col: number) => string | null;
  setValue: (cell: CellRef, value: string | null) => void;
  toggleDelete: (rows: number[]) => void;
}

function CellView({ c }: { c: Cell }) {
  switch (c.t) {
    case "null":
      return <span className="italic text-fg-subtle">NULL</span>;
    case "bool":
      return <span className={c.v ? "text-ok" : "text-fg-muted"}>{c.v ? "true" : "false"}</span>;
    case "json":
      return <span className="text-accent-fg">{c.v}</span>;
    default:
      return <>{String(c.v)}</>;
  }
}

function compareCells(a: Cell, b: Cell, numeric: boolean): number {
  if (a.t === "null" || b.t === "null") return a.t === b.t ? 0 : a.t === "null" ? 1 : -1;
  if (numeric || (typeof a.v === "number" && typeof b.v === "number")) {
    const x = Number(a.v);
    const y = Number(b.v);
    if (!Number.isNaN(x) && !Number.isNaN(y)) return x - y;
  }
  return cellText(a).localeCompare(cellText(b), undefined, { numeric: true });
}

/** Text that reads as a number (for results that arrive untyped, e.g. behind a pooler). */
const NUMBER_TEXT = /^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;
/** Rows drawn beyond the visible area on each side. */
const OVERSCAN = 30;

export function ResultGrid({
  r,
  scrollRef,
  selected,
  onSelect,
  onCopyRows,
  edit,
}: {
  r: StatementResult;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  selected: Set<number>;
  onSelect: (rows: Set<number>) => void;
  onCopyRows: (f: RowFormat, rows?: number[]) => void;
  edit: GridEdit | null;
}) {
  const { toast } = useApp.getState();
  /** Selected cell: display row and column. */
  const [sel, setSel] = useState<[number, number] | null>(null);
  const [sort, setSort] = useState<{ col: number; dir: 1 | -1 } | null>(null);
  const [widths, setWidths] = useState<Record<number, number>>({});
  const [viewing, setViewing] = useState<CellRef | null>(null);
  /** The cell being typed in, by display row. */
  const [typing, setTyping] = useState<[number, number] | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; cell: CellRef } | null>(null);
  const anchor = useRef<number | null>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const theadRef = useRef<HTMLTableSectionElement>(null);
  // Only the rows in view are drawn; spacers stand in for the rest.
  const [view, setView] = useState({ top: 0, height: 800 });
  const [rowH, setRowH] = useState(22);

  const numeric = useMemo(
    () =>
      r.columns.map((c, i) => {
        if (NUMERIC_TYPE.test(c.typeName) || r.rows.some((row) => row[i]?.t === "int" || row[i]?.t === "float")) return true;
        if (c.typeName) return false;
        const sample = r.rows.slice(0, 200).map((row) => row[i]).filter((x) => x && x.t !== "null");
        return sample.length > 0 && sample.every((x) => x.t === "text" && NUMBER_TEXT.test(x.v));
      }),
    [r],
  );
  /** Starting column widths from the header and a sample of rows, so columns don't jump while scrolling. */
  const autoCh = useMemo(
    () =>
      r.columns.map((c, i) => {
        let w = c.name.length + (c.typeName ? c.typeName.length + 2 : 0) + 3;
        for (const row of r.rows.slice(0, 300)) w = Math.max(w, cellText(row[i]).length + 2);
        return clamp(w, 5, 50);
      }),
    [r],
  );

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const update = () => setView({ top: el.scrollTop, height: el.clientHeight });
    update();
    el.addEventListener("scroll", update, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => {
      el.removeEventListener("scroll", update);
      ro.disconnect();
    };
  }, [scrollRef]);

  // Measure the real row height once rows are on screen.
  useLayoutEffect(() => {
    const tr = tableRef.current?.querySelector<HTMLElement>("tr[data-row]");
    if (tr && tr.offsetHeight && tr.offsetHeight !== rowH && !typing) setRowH(tr.offsetHeight);
  });

  const added = edit?.changes.added.length ?? 0;
  /** Display order → row index; new rows stay at the end. */
  const order = useMemo(() => {
    const idx = r.rows.map((_, i) => i);
    if (sort) idx.sort((a, b) => sort.dir * compareCells(r.rows[a][sort.col], r.rows[b][sort.col], numeric[sort.col]));
    for (let i = 0; i < added; i++) idx.push(r.rows.length + i);
    return idx;
  }, [r, sort, numeric, added]);

  // A new row was added: go to its first editable cell.
  const lastAdded = useRef(added);
  useEffect(() => {
    if (added > lastAdded.current && edit) {
      const col = r.columns.findIndex((_, i) => !edit.canEdit(i) && !edit.columns[i]?.default);
      setSel([order.length - 1, Math.max(0, col)]);
      tableRef.current?.focus();
    }
    lastAdded.current = added;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [added]);

  // Keep the selected cell in view: rows by scroll position (they may not be
  // drawn yet), columns by the browser once the row is drawn.
  useEffect(() => {
    const el = scrollRef.current;
    if (!sel || !el) return;
    const headH = theadRef.current?.offsetHeight ?? 26;
    const top = sel[0] * rowH;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + rowH + headH > el.scrollTop + el.clientHeight) el.scrollTop = top + rowH + headH - el.clientHeight;
    requestAnimationFrame(() => tableRef.current?.querySelector(`[data-cell="${sel[0]}:${sel[1]}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" }));
  }, [sel, rowH, scrollRef]);

  if (!r.columns.length)
    return (
      <Empty title="Statement done">
        {(r.rowsAffected ?? 0).toLocaleString()} row{r.rowsAffected === 1 ? "" : "s"} affected
      </Empty>
    );

  /** What a cell shows now, with unsaved changes. `undefined`: a new row's default. */
  const valueAt = ({ row, col }: CellRef): Cell | undefined => {
    const name = edit?.columns[col]?.name;
    const isNew = row >= r.rows.length;
    const changed = isNew ? edit?.changes.added[row - r.rows.length] : edit?.changes.edited.get(row);
    const v = name !== undefined ? changed?.[name] : undefined;
    if (v !== undefined) return v === null ? { t: "null" } : { t: "text", v };
    return isNew ? undefined : r.rows[row][col];
  };
  const isChanged = ({ row, col }: CellRef) => {
    const name = edit?.columns[col]?.name;
    return name !== undefined && row < r.rows.length && edit?.changes.edited.get(row)?.[name] !== undefined;
  };

  const widthStyle = (i: number) => (widths[i] ? { width: widths[i], minWidth: widths[i], maxWidth: widths[i] } : { minWidth: `${autoCh[i]}ch` });
  const headH = theadRef.current?.offsetHeight ?? 26;
  const first = Math.max(0, Math.floor((view.top - headH) / rowH) - OVERSCAN);
  const last = Math.min(order.length, Math.ceil((view.top + view.height) / rowH) + OVERSCAN);

  /** Start changing a cell: in place, or in the larger editor for long and multi-line values. */
  const open = (dr: number, col: number) => {
    const cell = { row: order[dr], col };
    if (!edit) return cell.row < r.rows.length && setViewing(cell);
    if (edit.changes.deleted.has(cell.row)) return toast("This row will be deleted; undo that first");
    const why = edit.canEdit(col);
    if (why) return toast(why);
    const v = valueAt(cell);
    if (v?.t === "json" || (v && (cellText(v).length > 120 || cellText(v).includes("\n")))) setViewing(cell);
    else setTyping([dr, col]);
  };
  const commit = (dr: number, col: number, text: string) => {
    const cell = { row: order[dr], col };
    const was = valueAt(cell);
    // Opened and left alone: NULL and defaults stay what they are.
    if (text === (was ? cellText(was) : "")) return;
    // Only text can be empty; an emptied number or date means NULL.
    const c = edit!.columns[col]!;
    const isText = !c.numeric && /char|text|clob|json|enum|string|^$/i.test(c.typeName);
    edit!.setValue(cell, text === "" && !isText ? null : text);
  };
  const setNull = (cell: CellRef) => {
    const why = edit!.canEdit(cell.col);
    if (why) return toast(why);
    if (!edit!.columns[cell.col]!.nullable) return toast(`${edit!.columns[cell.col]!.name} can't be NULL`);
    edit!.setValue(cell, null);
  };
  /** Click a row number: select it; Ctrl adds or removes, Shift extends. */
  const pickRow = (e: React.MouseEvent, dr: number) => {
    const next = new Set(e.ctrlKey || e.metaKey ? selected : []);
    if (e.shiftKey && anchor.current !== null) {
      const [a, b] = [Math.min(anchor.current, dr), Math.max(anchor.current, dr)];
      for (let i = a; i <= b; i++) next.add(order[i]);
    } else {
      if (selected.has(order[dr]) && (next.size > 0 || selected.size === 1)) next.delete(order[dr]);
      else next.add(order[dr]);
      anchor.current = dr;
    }
    onSelect(next);
    tableRef.current?.focus();
  };
  const copyCell = (cell: CellRef) => {
    const v = valueAt(cell);
    navigator.clipboard.writeText(v ? cellText(v) : "").then(() => toast("Cell copied"));
  };

  const menuItems = ({ row, col }: CellRef) => {
    const many = selected.has(row) && selected.size > 1 ? [...selected] : null;
    const rows = (many ?? [row]).filter((i) => i < r.rows.length).sort((a, b) => a - b);
    const what = rows.length > 1 ? `${rows.length} rows` : "row";
    const gone = edit?.changes.deleted.has(row);
    return [
      { label: "View value", action: () => row < r.rows.length && setViewing({ row, col }) },
      { label: "Copy cell", action: () => copyCell({ row, col }) },
      ...(rows.length
        ? [
            { label: `Copy ${what} as CSV`, action: () => onCopyRows("csv", rows) },
            { label: `Copy ${what} as JSON`, action: () => onCopyRows("json", rows) },
            { label: `Copy ${what} as INSERT`, action: () => onCopyRows("insert", rows) },
          ]
        : []),
      ...(edit
        ? [
            { label: "Set to NULL", action: () => setNull({ row, col }) },
            { label: gone ? `Keep ${what}` : row >= r.rows.length ? "Remove new row" : `Delete ${what}`, danger: !gone, action: () => edit.toggleDelete(many ?? [row]) },
          ]
        : []),
    ];
  };

  return (
    <>
      <table
        ref={tableRef}
        className="select-none border-separate border-spacing-0 font-mono text-xs outline-none"
        tabIndex={0}
        aria-label="Query results"
        onKeyDown={(e) => {
          if (!order.length || typing) return;
          const [row, col] = sel ?? [0, 0];
          const mod = e.ctrlKey || e.metaKey;
          const move = (dr: number, dc: number) => {
            e.preventDefault();
            setSel([clamp(row + dr, 0, order.length - 1), clamp(col + dc, 0, r.columns.length - 1)]);
          };
          if (!sel && e.key.startsWith("Arrow")) return move(0, 0);
          if (e.key === "ArrowDown") move(1, 0);
          else if (e.key === "ArrowUp") move(-1, 0);
          else if (e.key === "ArrowRight") move(0, 1);
          else if (e.key === "ArrowLeft") move(0, -1);
          else if (e.key === "PageDown") move(20, 0);
          else if (e.key === "PageUp") move(-20, 0);
          else if (e.key === "Home") move(mod ? -row : 0, -col);
          else if (e.key === "End") move(mod ? order.length : 0, r.columns.length);
          else if ((e.key === "Enter" || (e.key === "F2" && edit)) && sel) {
            e.preventDefault();
            open(sel[0], sel[1]);
          } else if (e.key === "Delete" && edit && sel) {
            e.preventDefault();
            setNull({ row: order[sel[0]], col: sel[1] });
          } else if (mod && e.key === "a") {
            e.preventDefault();
            onSelect(new Set(r.rows.keys()));
          } else if (e.key === "Escape" && selected.size) {
            onSelect(new Set());
          } else if (mod && e.key === "c" && (selected.size || sel)) {
            e.preventDefault();
            if (selected.size) onCopyRows("tsv");
            else if (sel) copyCell({ row: order[sel[0]], col: sel[1] });
          }
        }}
      >
        <thead ref={theadRef} className="sticky top-0 z-10">
          <tr>
            <th className="border-b border-r border-border bg-surface-2 px-2 py-1 text-right font-normal text-fg-subtle">#</th>
            {r.columns.map((c, i) => (
              <th
                key={i}
                style={widthStyle(i)}
                className="group/th relative cursor-pointer select-none border-b border-r border-border bg-surface-2 px-2 py-1 text-left font-semibold whitespace-nowrap hover:bg-surface-3"
                title={`${c.name}${c.typeName ? ` (${c.typeName})` : ""}. Click to sort`}
                onClick={() => setSort((s) => (s?.col !== i ? { col: i, dir: 1 } : s.dir === 1 ? { col: i, dir: -1 } : null))}
                aria-sort={sort?.col === i ? (sort.dir === 1 ? "ascending" : "descending") : undefined}
              >
                <span className="flex items-center gap-1 overflow-hidden">
                  <span className="truncate">{c.name}</span>
                  {c.typeName && <span className="truncate font-normal text-fg-subtle">{c.typeName}</span>}
                  {sort?.col === i && (sort.dir === 1 ? <ArrowUp size={11} className="shrink-0 text-accent-fg" /> : <ArrowDown size={11} className="shrink-0 text-accent-fg" />)}
                </span>
                <span
                  className="absolute -right-1 top-0 z-10 h-full w-2 cursor-col-resize hover:bg-accent/40"
                  title="Drag to resize; double-click to reset"
                  onClick={(e) => e.stopPropagation()}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    setWidths(({ [i]: _, ...rest }) => rest);
                  }}
                  onMouseDown={(e) => {
                    e.stopPropagation();
                    const w0 = (e.currentTarget.parentElement as HTMLElement).getBoundingClientRect().width;
                    startDrag(e, "col-resize", (dx) => setWidths((w) => ({ ...w, [i]: clamp(w0 + dx, 48, 1200) })));
                  }}
                />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {first > 0 && <tr aria-hidden style={{ height: first * rowH }} />}
          {order.slice(first, last).map((ri, k) => {
            const dr = first + k;
            const isNew = ri >= r.rows.length;
            const gone = edit?.changes.deleted.has(ri);
            return (
              <tr
                key={ri}
                data-row
                aria-selected={selected.has(ri)}
                className={clsx(selected.has(ri) ? "bg-accent/10" : gone ? "bg-danger/10" : isNew ? "bg-ok/10" : "hover:bg-surface-2", gone && "text-fg-subtle line-through")}
              >
                <td
                  className={clsx("cursor-pointer border-b border-r border-border px-2 py-0.5 text-right hover:text-fg", selected.has(ri) ? "text-accent-fg" : "text-fg-subtle")}
                  title="Click to select the row; Ctrl or Shift for more"
                  onClick={(e) => pickRow(e, dr)}
                >
                  {isNew ? "new" : dr + 1}
                </td>
                {r.columns.map((_, ci) => {
                  const cell = { row: ri, col: ci };
                  const v = valueAt(cell);
                  const here = typing?.[0] === dr && typing[1] === ci;
                  return (
                    <td
                      key={ci}
                      data-cell={`${dr}:${ci}`}
                      style={widthStyle(ci)}
                      onClick={() => !here && setSel([dr, ci])}
                      onDoubleClick={() => !here && open(dr, ci)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setSel([dr, ci]);
                        setMenu({ x: e.clientX, y: e.clientY, cell });
                      }}
                      title={here || (v?.t === "null" && !edit) ? undefined : edit ? "Double-click or Enter to change" : "Double-click or Enter to view the full value"}
                      className={clsx(
                        "truncate border-b border-r border-border whitespace-nowrap",
                        here ? "p-0" : "px-2 py-0.5",
                        !widths[ci] && "max-w-96",
                        numeric[ci] && "text-right",
                        isChanged(cell) && "bg-warn/15",
                        sel?.[0] === dr && sel?.[1] === ci && "bg-accent/20 outline outline-1 -outline-offset-1 outline-accent",
                      )}
                    >
                      {here ? (
                        <CellInput
                          initial={v ? cellText(v) : ""}
                          placeholder={v ? (v.t === "null" ? "NULL" : "") : "default"}
                          onDone={(text, next) => {
                            setTyping(null);
                            if (text !== null) commit(dr, ci, text);
                            if (next) setSel([dr, clamp(ci + next, 0, r.columns.length - 1)]);
                            if (next !== null) tableRef.current?.focus();
                          }}
                        />
                      ) : v ? (
                        <CellView c={v} />
                      ) : (
                        <span className="italic text-fg-subtle">{edit?.columns[ci]?.generated ? "computed" : (edit?.columns[ci]?.default ?? "NULL")}</span>
                      )}
                    </td>
                  );
                })}
              </tr>
            );
          })}
          {last < order.length && <tr aria-hidden style={{ height: (order.length - last) * rowH }} />}
        </tbody>
      </table>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems(menu.cell)} onClose={() => setMenu(null)} />}
      {viewing && (
        <ValueViewer
          column={r.columns[viewing.col]}
          cell={valueAt(viewing) ?? { t: "null" }}
          onSave={edit && !edit.canEdit(viewing.col) && !edit.changes.deleted.has(viewing.row) ? (text) => edit.setValue(viewing, text) : undefined}
          onClose={() => {
            setViewing(null);
            tableRef.current?.focus();
          }}
        />
      )}
    </>
  );
}

/** `onDone(text, move)`: text null = cancelled; move = columns to go, null = focus went elsewhere. */
function CellInput({ initial, placeholder, onDone }: { initial: string; placeholder: string; onDone: (text: string | null, move: number | null) => void }) {
  const [text, setText] = useState(initial);
  // Closing the input also blurs it; only the first ending counts.
  const done = useRef(false);
  const end = (t: string | null, move: number | null) => {
    if (done.current) return;
    done.current = true;
    onDone(t, move);
  };
  return (
    <input
      autoFocus
      value={text}
      placeholder={placeholder}
      spellCheck={false}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => end(text, null)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") end(text, 0);
        else if (e.key === "Escape") end(null, 0);
        else if (e.key === "Tab") {
          e.preventDefault();
          end(text, e.shiftKey ? -1 : 1);
        }
      }}
      className="block w-full select-text bg-surface-0 px-2 py-0.5 font-mono text-xs text-fg outline-none placeholder:italic placeholder:text-fg-subtle"
    />
  );
}

/** The full value; with `onSave` it can be changed. */
function ValueViewer({ column, cell, onSave, onClose }: { column: { name: string; typeName: string }; cell: Cell; onSave?: (text: string) => void; onClose: () => void }) {
  const toast = useApp((s) => s.toast);
  const [text, setText] = useState(() => {
    // Indent JSON, unless parsing it could round a long number.
    if (cell.t !== "json" || /\d{16}/.test(cell.v)) return cellText(cell);
    try {
      return JSON.stringify(JSON.parse(cell.v), null, 2);
    } catch {
      return cell.v;
    }
  });
  const [initial] = useState(text);
  return (
    <Modal
      title={`${column.name}${column.typeName ? ` · ${column.typeName}` : ""}`}
      onClose={onClose}
      width="max-w-2xl"
      footer={
        <>
          <span className="mr-auto text-xs text-fg-subtle">{cell.t === "null" && text === initial ? "NULL" : `${text.length.toLocaleString()} characters`}</span>
          <Button onClick={() => navigator.clipboard.writeText(text).then(() => toast("Value copied"))} disabled={cell.t === "null" && !text}>
            <Copy size={14} /> Copy
          </Button>
          {onSave ? (
            <Button
              variant="primary"
              disabled={text === initial}
              onClick={() => {
                onSave(text);
                onClose();
              }}
            >
              Apply
            </Button>
          ) : (
            <Button variant="primary" onClick={onClose}>
              Close
            </Button>
          )}
        </>
      }
    >
      {cell.t === "null" && !onSave ? (
        <div className="text-sm italic text-fg-subtle">NULL</div>
      ) : (
        <TextArea readOnly={!onSave} autoFocus={!!onSave} value={text} onChange={(e) => setText(e.target.value)} rows={Math.min(20, Math.max(4, text.split("\n").length))} className="text-xs" />
      )}
    </Modal>
  );
}
