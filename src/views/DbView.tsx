import clsx from "clsx";
import {
  ChevronDown,
  ChevronRight,
  Columns3,
  Copy,
  Gauge,
  Database,
  Eye,
  Folder,
  FunctionSquare,
  History,
  Layers,
  Loader2,
  Lock,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Play,
  RefreshCw,
  Search,
  ShieldAlert,
  Square,
  Table2,
  Unplug,
  WrapText,
  X,
} from "lucide-react";
import { ask } from "@tauri-apps/plugin-dialog";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Button, Empty, IconButton, Modal, ProdBadge, Select } from "../components/ui";
import { Editor, type EditorHandle } from "../components/Editor";
import { ContextMenu } from "../components/ContextMenu";
import { PlanView } from "../components/PlanView";
import { plural, ResultPane } from "../components/ResultPane";
import { DB_ENGINES } from "../lib/dbEngines";
import { clamp, startDrag } from "../lib/drag";
import { api, errMsg } from "../lib/ipc";
import type { ActivityEntry, DbCompletions, DbConnected, QueryOutput, QueryPlan, QueryRisk, SchemaNode, TxState } from "../lib/types";
import { setCloseGuard, useApp } from "../store";
import { when } from "./ActivityView";

const ROW_LIMITS = [100, 1000, 5000, 20000];

// ---------- small persistence helpers (per-viewer conveniences only) ----------

function readStr(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeStr(key: string, v: string) {
  try {
    localStorage.setItem(key, v);
  } catch {
    /* storage unavailable: keep in memory only */
  }
}
function readNum(key: string, fallback: number): number {
  const n = Number(readStr(key));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// ---------- the view ----------

interface MenuState {
  x: number;
  y: number;
  node: SchemaNode;
}

export function DbView({ tabId, dbId, active }: { tabId: string; dbId: string; active: boolean }) {
  const profile = useApp((s) => s.dbs.find((d) => d.id === dbId));
  const { error, toast, setDbEditor, setUnlockPrompt, dbLiveAdd, dbTxAdd } = useApp.getState();
  const vaultUnlocked = useApp((s) => s.vault.unlocked);
  const [conn, setConn] = useState<DbConnected | null>(null);
  const [connErr, setConnErr] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const sessionRef = useRef<string | null>(null);
  /** Bumped on every (re)connect and on unmount, so a late reply is dropped. */
  const genRef = useRef(0);
  const engine = profile ? DB_ENGINES[profile.engine] : undefined;

  // Each tab keeps its own draft; older versions kept one per database.
  const draftKey = `shellport.dbsql.tab.${tabId}`;
  const [sql, setSql] = useState(() => readStr(draftKey) ?? readStr(`shellport.dbsql.${dbId}`) ?? engine?.sampleQuery ?? "");
  const [tx, setTx] = useState<TxState>("idle");
  const [confirm, setConfirm] = useState<{ sql: string; risks: QueryRisk[] } | null>(null);
  /** Shown after an automatic reconnect: the last query did not run again. */
  const [lostNotice, setLostNotice] = useState<string | null>(null);
  const autoReconnectedRef = useRef(false);
  const [running, setRunning] = useState(false);
  const [output, setOutput] = useState<QueryOutput | null>(null);
  const [queryErr, setQueryErr] = useState<string | null>(null);
  const [resultIdx, setResultIdx] = useState(0);
  const [rowLimit, setRowLimit] = useState(1000);
  const [treeKey, setTreeKey] = useState(0);
  const [filter, setFilter] = useState("");
  const [menu, setMenu] = useState<MenuState | null>(null);
  const editorRef = useRef<EditorHandle>(null);
  const [plan, setPlan] = useState<QueryPlan | null>(null);
  const [names, setNames] = useState<DbCompletions | null>(null);
  const [wrap, setWrap] = useState(() => readStr("shellport.db.wrap") === "1");
  const [definition, setDefinition] = useState<{ name: string; sql: string } | null>(null);
  /** Unsaved row edits in the results. */
  const [dirty, setDirty] = useState(0);
  const dirtyRef = useRef(0);
  dirtyRef.current = dirty;
  /** The query behind the results, to load them again after saving edits. */
  const lastRun = useRef<{ sql: string; n: number }>({ sql: "", n: 0 });

  // Layout: tree width/visibility and editor height, remembered for all DB tabs.
  const [treeOpen, setTreeOpen] = useState(() => readStr("shellport.db.treeOpen") !== "0");
  const [treeW, setTreeW] = useState(() => clamp(readNum("shellport.db.treeWidth", 256), 180, 520));
  const [editorH, setEditorH] = useState(() => readNum("shellport.db.editorHeight", 200));
  const mainRef = useRef<HTMLDivElement>(null);
  useEffect(() => writeStr("shellport.db.wrap", wrap ? "1" : "0"), [wrap]);
  useEffect(() => writeStr("shellport.db.treeOpen", treeOpen ? "1" : "0"), [treeOpen]);

  /** Track this tab in the sidebar's "connected" indicator. */
  const liveRef = useRef(false);
  const setLive = useCallback(
    (on: boolean) => {
      if (on !== liveRef.current) {
        liveRef.current = on;
        dbLiveAdd(dbId, on ? 1 : -1);
      }
    },
    [dbId, dbLiveAdd],
  );

  const connect = useCallback(async () => {
    if (sessionRef.current) {
      api.dbDisconnect(sessionRef.current).catch(() => {});
      sessionRef.current = null;
    }
    setLive(false);
    const gen = ++genRef.current;
    setConn(null);
    setConnErr(null);
    setConnecting(true);
    try {
      const c = await api.dbConnect(dbId);
      if (gen !== genRef.current) {
        api.dbDisconnect(c.sessionId).catch(() => {});
        return;
      }
      sessionRef.current = c.sessionId;
      setConn(c);
      setLive(true);
      setTreeKey((k) => k + 1);
    } catch (e) {
      if (gen !== genRef.current) return;
      const msg = errMsg(e);
      setConnErr(msg);
      // Shown in the tab itself; only the vault case needs the global prompt.
      if (/unlock the vault/i.test(msg)) setUnlockPrompt(true);
    } finally {
      if (gen === genRef.current) setConnecting(false);
    }
  }, [dbId, setLive, setUnlockPrompt]);

  useEffect(() => {
    connect();
    return () => {
      genRef.current++;
      if (sessionRef.current) api.dbDisconnect(sessionRef.current).catch(() => {});
      sessionRef.current = null;
      setLive(false);
    };
  }, [connect, setLive]);

  // Names for autocomplete; without them the editor still offers keywords.
  const sessionId = conn?.sessionId;
  const loadNames = useCallback(() => {
    if (sessionId) api.dbCompletions(sessionId).then((n) => sessionRef.current === sessionId && setNames(n)).catch(() => {});
  }, [sessionId]);
  useEffect(loadNames, [loadNames]);
  const editorSql = useMemo(
    () => ({ dialect: conn?.engine === "mysql" && /mariadb/i.test(conn.serverVersion) ? ("mariadb" as const) : (profile?.engine ?? "postgres"), names }),
    [conn, profile?.engine, names],
  );

  // Waiting on the vault: reconnect as soon as it is unlocked.
  useEffect(() => {
    if (vaultUnlocked && connErr && /unlock the vault/i.test(connErr)) connect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vaultUnlocked]);

  useEffect(() => {
    const t = setTimeout(() => writeStr(draftKey, sql), 500);
    return () => clearTimeout(t);
  }, [draftKey, sql]);

  useEffect(() => {
    if (active && conn) editorRef.current?.focus();
  }, [active, conn]);

  // Open transactions show in the sidebar.
  useEffect(() => {
    if (tx === "idle") return;
    dbTxAdd(dbId, 1);
    return () => dbTxAdd(dbId, -1);
  }, [tx, dbId, dbTxAdd]);

  // Ask before closing the tab loses anything.
  const unsaved = dirty > 0;
  useEffect(() => {
    if (tx === "idle" && !unsaved) return;
    const what = [tx !== "idle" && "rolls back its open transaction", unsaved && "drops the row changes you haven't saved"].filter(Boolean).join(" and ");
    setCloseGuard(tabId, () =>
      ask(`Closing this tab ${what}.`, {
        title: tx === "idle" ? "Close without saving?" : "Close and roll back?",
        kind: "warning",
        okLabel: tx === "idle" ? "Close without saving" : "Close and roll back",
        cancelLabel: "Keep tab open",
      }),
    );
    return () => setCloseGuard(tabId, null);
  }, [tx, unsaved, tabId]);

  /** True when there is nothing unsaved in the results, or the user lets it go. */
  const mayReplaceResults = async (doing = "Running another query") =>
    dirtyRef.current === 0 ||
    (await ask(`The results have ${plural(dirtyRef.current, "unsaved row change")}. ${doing} drops them.`, {
      title: "Discard changes?",
      kind: "warning",
      okLabel: "Discard",
    }));

  /** Reconnect, asking first when that would roll back an open transaction. */
  const reconnect = async () => {
    if (tx !== "idle" && !(await ask("Reconnecting rolls back the open transaction.", { title: "Reconnect?", kind: "warning", okLabel: "Reconnect" }))) return;
    setTx("idle");
    setLostNotice(null);
    connect();
  };

  /** Finish the open transaction without touching the results on screen. */
  const endTx = async (verb: "COMMIT" | "ROLLBACK") => {
    if (!conn) return;
    try {
      const out = await api.dbQuery(conn.sessionId, verb, 1, true);
      if (out.kind === "done") setTx(out.output.tx);
      toast(verb === "COMMIT" ? "Transaction committed" : "Transaction rolled back", verb === "COMMIT" ? "success" : "info");
    } catch (e) {
      error(e);
      api.dbTxState(conn.sessionId).then(setTx).catch(() => {});
    }
  };

  /** The selected SQL, or all of it, from the editor itself: `sql` can lag behind by a render. */
  const currentSql = () => editorRef.current?.selection() || (editorRef.current?.text() ?? sql);
  const run = async (text?: string, confirmed = false) => {
    if (!conn || running) return;
    const toRun = (text ?? currentSql()).trim();
    if (!toRun || !(await mayReplaceResults())) return;
    setRunning(true);
    setQueryErr(null);
    setPlan(null);
    setLostNotice(null);
    try {
      const res = await api.dbQuery(conn.sessionId, toRun, rowLimit, confirmed);
      if (res.kind === "needsConfirmation") {
        setConfirm({ sql: toRun, risks: res.risks });
        return;
      }
      const out = res.output;
      autoReconnectedRef.current = false;
      lastRun.current = { sql: toRun, n: lastRun.current.n + 1 };
      setOutput(out);
      setTx(out.tx);
      if (/\b(create|alter|drop|rename)\b/i.test(toRun)) loadNames();
      // Show the last statement that returned rows, else the last one.
      const withRows = out.results.map((r, i) => (r.columns.length ? i : -1)).filter((i) => i >= 0);
      setResultIdx(withRows.length ? withRows[withRows.length - 1] : Math.max(0, out.results.length - 1));
    } catch (e) {
      const msg = errMsg(e);
      setOutput(null);
      if (/^connection lost/i.test(msg)) {
        // The server or network went away. Reconnect once on our own, but
        // never re-run the query: it may have been a write.
        setTx("idle");
        if (!autoReconnectedRef.current) {
          autoReconnectedRef.current = true;
          setLostNotice(toRun);
          connect();
        } else {
          setConn(null);
          setLive(false);
          setConnErr(msg);
        }
      } else {
        setQueryErr(msg);
        api.dbTxState(conn.sessionId).then(setTx).catch(() => {});
      }
    } finally {
      setRunning(false);
    }
  };

  /** Show how the server would run the query; `analyze` runs it to measure. */
  const explain = async (analyze: boolean) => {
    if (!conn || running) return;
    const text = currentSql().trim();
    if (!text) return;
    setRunning(true);
    setQueryErr(null);
    try {
      setPlan(await api.dbExplain(conn.sessionId, text, analyze));
    } catch (e) {
      setPlan(null);
      setQueryErr(errMsg(e));
      api.dbTxState(conn.sessionId).then(setTx).catch(() => {});
    } finally {
      setRunning(false);
    }
  };

  const showDefinition = (n: SchemaNode) => {
    if (conn) api.dbDefinition(conn.sessionId, n.path).then((text) => setDefinition({ name: n.name, sql: text }), error);
  };

  const cancel = () => {
    if (conn) api.dbCancel(conn.sessionId).catch(error);
  };

  const preview = async (n: SchemaNode) => {
    if (!n.previewSql || !(await mayReplaceResults())) return;
    dirtyRef.current = 0;
    setSql(n.previewSql);
    run(n.previewSql);
  };

  /** Insert text at the editor's cursor (replacing any selection). */
  const insert = (text: string) => {
    editorRef.current?.insert(text);
  };

  const treeCtx = useMemo(
    () => ({
      sessionId: conn?.sessionId ?? "",
      filter: filter.trim().toLowerCase(),
      onPreview: preview,
      onMenu: (e: React.MouseEvent, node: SchemaNode) => {
        e.preventDefault();
        setMenu({ x: e.clientX, y: e.clientY, node });
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [conn?.sessionId, filter, rowLimit, running],
  );

  if (!profile) return <Empty title="Database connection not found">It may have been deleted.</Empty>;

  const current = output?.results[resultIdx];

  return (
    <div className="flex h-full min-h-0">
      {/* Schema tree */}
      {treeOpen && (
        <>
          <aside className="flex max-w-[40%] shrink-0 flex-col bg-surface-1" style={{ width: treeW }}>
            <div className="flex h-10 items-center gap-1 border-b border-border px-2">
              <Database size={14} className="ml-1 shrink-0 text-fg-muted" />
              <div className="min-w-0 flex-1 truncate text-xs font-medium" title={conn?.serverVersion}>
                {profile.database || profile.username || profile.name}
              </div>
              <IconButton title="Reconnect" onClick={reconnect} disabled={connecting}>
                <RefreshCw size={13} className={clsx(connecting && "animate-spin")} />
              </IconButton>
              <IconButton title="Hide schema" onClick={() => setTreeOpen(false)}>
                <PanelLeftClose size={14} />
              </IconButton>
            </div>
            {conn && (
              <div className="relative border-b border-border px-2 py-1.5">
                <Search size={12} className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-fg-subtle" />
                <input
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  onKeyDown={(e) => e.key === "Escape" && setFilter("")}
                  placeholder="Filter" aria-label="Filter tables, views and functions" title="Filter tables, views and functions"
                  className="h-7 w-full rounded-md border border-border bg-surface-0 pl-7 pr-6 text-xs text-fg outline-none placeholder:text-fg-subtle focus:border-accent"
                />
                {filter && (
                  <button className="absolute right-3.5 top-1/2 -translate-y-1/2 text-fg-subtle hover:text-fg cursor-pointer" onClick={() => setFilter("")} aria-label="Clear filter">
                    <X size={12} />
                  </button>
                )}
              </div>
            )}
            <div className="min-h-0 flex-1 overflow-auto py-1 text-xs" data-tree role="tree">
              {connecting && (
                <div className="flex items-center gap-2 px-3 py-2 text-fg-subtle">
                  <Loader2 size={13} className="animate-spin" /> Connecting…
                </div>
              )}
              {!connecting && !conn && <div className="px-3 py-2 text-fg-subtle">Not connected</div>}
              {conn && (
                <TreeCtx.Provider value={treeCtx}>
                  <TreeLevel key={treeKey} path={[]} depth={0} />
                </TreeCtx.Provider>
              )}
            </div>
          </aside>
          <div
            role="separator"
            aria-orientation="vertical"
            title="Drag to resize"
            className="w-1 shrink-0 cursor-col-resize border-r border-border bg-surface-1 hover:bg-accent/40"
            onMouseDown={(e) => {
              const w0 = treeW;
              startDrag(
                e,
                "col-resize",
                (dx) => setTreeW(clamp(w0 + dx, 180, 520)),
                () => setTreeW((w) => (writeStr("shellport.db.treeWidth", String(w)), w)),
              );
            }}
            onDoubleClick={() => setTreeW(256)}
          />
        </>
      )}

      {/* Editor + results */}
      <div ref={mainRef} className="flex min-w-0 flex-1 flex-col">
        <div
          className="relative flex min-h-10 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-2 py-1"
          style={profile.color ? { boxShadow: `inset 0 2px 0 ${profile.color}` } : undefined}
        >
          {!treeOpen && (
            <IconButton title="Show schema" onClick={() => setTreeOpen(true)}>
              <PanelLeftOpen size={14} />
            </IconButton>
          )}
          <Button size="sm" variant="primary" onClick={() => run()} disabled={!conn || running} title="Run (Ctrl+Enter). Runs the selection if there is one.">
            <Play size={13} /> Run
          </Button>
          <Button size="sm" onClick={cancel} disabled={!running || !conn} title="Cancel the running query">
            <Square size={12} /> Cancel
          </Button>
          <ExplainButton disabled={!conn || running} canMeasure={profile.engine !== "sqlite"} onExplain={explain} />
          <QueryHistory dbId={dbId} onPick={(q) => (setSql(q), editorRef.current?.focus())} />
          <label className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs text-fg-muted">
            Row limit
            <Select className="h-7 w-24 px-2 text-xs" value={rowLimit} onChange={(e) => setRowLimit(Number(e.target.value))}>
              {ROW_LIMITS.map((n) => (
                <option key={n} value={n}>
                  {n.toLocaleString()}
                </option>
              ))}
            </Select>
          </label>
          <IconButton title={`${wrap ? "Don't wrap" : "Wrap"} long lines (Alt+Z)`} aria-pressed={wrap} className={clsx(wrap && "text-accent-fg")} onClick={() => setWrap(!wrap)}>
            <WrapText size={14} />
          </IconButton>
          {tx !== "idle" && conn && (
            <div
              className={clsx(
                "flex shrink-0 items-center gap-1 rounded-md border py-0.5 pl-2 pr-0.5 text-xs",
                tx === "failed" ? "border-danger/40 bg-danger/10 text-danger" : "border-warn/40 bg-warn/10 text-warn",
              )}
              role="status"
            >
              {tx === "failed" ? "Transaction failed: roll back to continue" : "Transaction open"}
              {tx === "open" && (
                <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={() => endTx("COMMIT")}>
                  Commit
                </Button>
              )}
              <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={() => endTx("ROLLBACK")}>
                Rollback
              </Button>
            </div>
          )}
          <div className="flex-1" />
          {conn?.production && <ProdBadge />}
          {conn?.safety === "read-only" && (
            <span
              className="flex shrink-0 items-center gap-1 rounded bg-surface-3 px-1.5 py-0.5 text-2xs text-fg-muted"
              title={engine?.file && profile.viaHostId ? "A copy of the file on the server, made when you connected. Reconnect to fetch it again." : "This connection refuses writes"}
            >
              <Lock size={11} /> {engine?.file && profile.viaHostId ? "Read-only copy" : "Read-only"}
            </span>
          )}
          <span className={clsx("flex min-w-0 items-center gap-1.5 truncate text-xs", conn ? "text-fg-subtle" : "text-fg-muted")}>
            <span className={clsx("h-2 w-2 shrink-0 rounded-full", conn ? "bg-ok" : connecting ? "bg-warn" : "bg-fg-subtle")} />
            <span className="truncate" title={conn?.serverVersion}>{conn ? conn.serverVersion.replace(/\s*\(.*$/, "") : connecting ? "Connecting…" : "Not connected"}</span>
          </span>
        </div>

        {connErr && !conn ? (
          <ConnectionError
            name={profile.name}
            message={connErr}
            retrying={connecting}
            onRetry={connect}
            onEdit={() => setDbEditor(profile)}
            onUnlock={/unlock the vault/i.test(connErr) ? () => setUnlockPrompt(true) : undefined}
          />
        ) : (
          <>
            {/* The shared code editor (M3.2): SQL highlighting, line numbers, search. */}
            <div className="flex shrink-0 bg-surface-0" style={{ height: editorH }}>
              <Editor
                ref={editorRef}
                value={sql}
                onChange={setSql}
                language="sql"
                sql={editorSql}
                wrap={wrap}
                onToggleWrap={() => setWrap((w) => !w)}
                onRun={() => run()}
                placeholder="Write SQL. Ctrl+Enter runs it (or just the selection)."
                className="min-w-0 flex-1"
              />
            </div>
            <div
              role="separator"
              aria-orientation="horizontal"
              title="Drag to resize"
              className="h-1.5 shrink-0 cursor-row-resize border-y border-border bg-surface-1 hover:bg-accent/40"
              onMouseDown={(e) => {
                const h0 = editorH;
                const max = (mainRef.current?.clientHeight ?? 600) - 140;
                startDrag(
                  e,
                  "row-resize",
                  (_, dy) => setEditorH(clamp(h0 + dy, 64, Math.max(64, max))),
                  () => setEditorH((h) => (writeStr("shellport.db.editorHeight", String(h)), h)),
                );
              }}
              onDoubleClick={() => setEditorH(200)}
            />
            <div className="flex min-h-0 flex-1 flex-col">
              {!plan && output && output.results.length > 1 && (
                <div className="flex shrink-0 gap-0.5 overflow-x-auto border-b border-border px-1 pt-1">
                  {output.results.map((r, i) => (
                    <button
                      key={i}
                      onClick={async () => i !== resultIdx && (await mayReplaceResults("Switching to another result")) && setResultIdx(i)}
                      className={clsx("rounded-t-md px-2.5 py-1 text-xs cursor-pointer", i === resultIdx ? "bg-surface-3 text-fg" : "text-fg-muted hover:bg-surface-2")}
                    >
                      {i + 1}. {r.columns.length ? `${r.rows.length}${r.truncated ? "+" : ""} rows` : `${r.rowsAffected ?? 0} affected`}
                    </button>
                  ))}
                </div>
              )}
              {lostNotice && (
                <div className="flex shrink-0 items-center gap-2 border-b border-warn/30 bg-warn/10 px-3 py-1.5 text-xs text-warn" role="status">
                  <RefreshCw size={12} className={clsx(connecting && "animate-spin")} />
                  <span className="flex-1">
                    {connecting ? "Connection lost. Reconnecting…" : "The connection dropped and was re-established. Your last query was not run again."}
                  </span>
                  {!connecting && conn && (
                    <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={() => run(lostNotice)}>
                      Run again
                    </Button>
                  )}
                  <IconButton title="Dismiss" className="h-6 w-6" onClick={() => setLostNotice(null)}>
                    <X size={12} />
                  </IconButton>
                </div>
              )}
              {queryErr && <pre className="m-3 max-h-64 shrink-0 select-text overflow-auto whitespace-pre-wrap break-words rounded-md border border-danger/30 bg-danger/10 p-3 font-mono text-xs text-danger">{queryErr}</pre>}
              {plan && <PlanView plan={plan} onClose={() => setPlan(null)} />}
              {output && current ? (
                // Stays in place under a plan, so unsaved row changes survive it.
                <div className={clsx("min-h-0 flex-1 flex-col", plan ? "hidden" : "flex")}>
                  <ResultPane
                    key={`${lastRun.current.n}:${resultIdx}`}
                    conn={conn}
                    dbName={profile.name}
                    out={output}
                    result={current}
                    running={running}
                    onDirty={setDirty}
                    onSaved={() => {
                      dirtyRef.current = 0;
                      run(lastRun.current.sql, true);
                    }}
                  />
                </div>
              ) : plan ? null : running ? (
                <div className="flex flex-1 items-center justify-center gap-2 text-sm text-fg-subtle">
                  <Loader2 size={14} className="animate-spin" /> Running…
                </div>
              ) : (
                !queryErr &&
                conn && (
                  <Empty icon={<Play size={28} />} title="Run a query">
                    <span className="block">
                      <Kbd>Ctrl</Kbd>+<Kbd>Enter</Kbd> runs the editor, or just the selected text.
                    </span>
                    <span className="mt-1 block">Double-click a table to preview it; right-click for more.</span>
                  </Empty>
                )
              )}
            </div>
          </>
        )}
      </div>

      {confirm && (
        <Modal
          title="Run risky statements?"
          onClose={() => setConfirm(null)}
          width="max-w-2xl"
          footer={
            <>
              <span className="mr-auto text-xs text-fg-subtle">Safety level: Confirm risky. Change it in the connection settings.</span>
              <Button onClick={() => setConfirm(null)}>Cancel</Button>
              <Button
                variant="danger"
                autoFocus
                onClick={() => {
                  const c = confirm;
                  setConfirm(null);
                  run(c.sql, true);
                }}
              >
                Run anyway
              </Button>
            </>
          }
        >
          <p className="mb-3 text-sm text-fg-muted">
            On <span className="font-medium text-fg">{profile.name}</span>:
          </p>
          <ul className="space-y-2">
            {confirm.risks.map((r, i) => (
              <li key={i} className="rounded-md border border-danger/30 bg-danger/5 p-3">
                <div className="flex items-center gap-1.5 text-sm font-medium text-danger">
                  <ShieldAlert size={14} /> {r.reason}
                </div>
                <pre className="mt-1.5 whitespace-pre-wrap break-words font-mono text-xs text-fg-muted">{r.statement}</pre>
              </li>
            ))}
          </ul>
        </Modal>
      )}

      {definition && (
        <Modal
          title={definition.name}
          onClose={() => setDefinition(null)}
          width="max-w-3xl"
          footer={
            <>
              <Button
                onClick={() => {
                  insert(definition.sql);
                  setDefinition(null);
                }}
              >
                Insert into editor
              </Button>
              <Button variant="primary" onClick={() => navigator.clipboard.writeText(definition.sql).then(() => toast("CREATE statement copied"))}>
                <Copy size={14} /> Copy
              </Button>
            </>
          }
        >
          <Editor value={definition.sql} language="sql" readOnly wrap className="h-96 rounded-md border border-border" />
        </Modal>
      )}

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[
            ...(menu.node.previewSql ? [{ label: "Preview rows", action: () => preview(menu.node) }] : []),
            ...(/^(table|view|function|procedure)$/.test(menu.node.kind) ? [{ label: "Show CREATE statement", action: () => showDefinition(menu.node) }] : []),
            { label: "Insert into editor", action: () => insert(menu.node.insertText || menu.node.name) },
            {
              label: "Copy name",
              action: () => navigator.clipboard.writeText(menu.node.insertText || menu.node.name).then(() => toast("Name copied")),
            },
            ...(menu.node.previewSql
              ? [{ label: "Copy SELECT query", action: () => navigator.clipboard.writeText(menu.node.previewSql!).then(() => toast("Query copied")) }]
              : []),
          ]}
        />
      )}
    </div>
  );
}

function Kbd({ children }: { children: React.ReactNode }) {
  return <kbd className="mx-0.5 rounded border border-border bg-surface-2 px-1.5 py-0.5 font-mono text-2xs text-fg-muted">{children}</kbd>;
}


function ConnectionError({
  name,
  message,
  retrying,
  onRetry,
  onEdit,
  onUnlock,
}: {
  name: string;
  message: string;
  retrying: boolean;
  onRetry: () => void;
  onEdit: () => void;
  onUnlock?: () => void;
}) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-8">
      <div className="w-full max-w-lg rounded-xl border border-border bg-surface-1 p-6">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-danger/15 text-danger">{onUnlock ? <Lock size={18} /> : <Unplug size={18} />}</div>
          <div className="min-w-0">
            <div className="text-sm font-semibold">{onUnlock ? "The vault is locked" : "Couldn't connect"}</div>
            <div className="truncate text-xs text-fg-muted">{name}</div>
          </div>
        </div>
        <pre className="mt-4 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-surface-0 p-3 font-mono text-xs text-fg-muted">{message}</pre>
        <div className="mt-4 flex justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={onEdit}>
            <Pencil size={13} /> Edit connection
          </Button>
          {onUnlock ? (
            <Button size="sm" variant="primary" onClick={onUnlock}>
              <Lock size={13} /> Unlock vault
            </Button>
          ) : (
            <Button size="sm" variant="primary" onClick={onRetry} disabled={retrying}>
              <RefreshCw size={13} className={clsx(retrying && "animate-spin")} /> {retrying ? "Connecting…" : "Retry"}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------- schema tree ----------

const KIND_ICON: Record<string, React.ReactNode> = {
  schema: <Layers size={13} />,
  folder: <Folder size={13} />,
  table: <Table2 size={13} />,
  view: <Eye size={13} />,
  column: <Columns3 size={13} />,
  function: <FunctionSquare size={13} />,
  procedure: <FunctionSquare size={13} />,
};

/** Kinds the filter applies to; schemas, folders and columns always show. */
const FILTERED_KINDS = new Set(["table", "view", "function", "procedure"]);

const TreeCtx = createContext<{
  sessionId: string;
  filter: string;
  onPreview: (n: SchemaNode) => void;
  onMenu: (e: React.MouseEvent, n: SchemaNode) => void;
}>({ sessionId: "", filter: "", onPreview: () => {}, onMenu: () => {} });

function TreeLevel({ path, depth }: { path: string[]; depth: number }) {
  const { sessionId, filter } = useContext(TreeCtx);
  const [nodes, setNodes] = useState<SchemaNode[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const key = path.join("\u0000");
  useEffect(() => {
    let live = true;
    api
      .dbChildren(sessionId, path)
      .then((n) => live && setNodes(n))
      .catch((e) => live && setErr(errMsg(e)));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, key]);
  const pad = { paddingLeft: 22 + depth * 12 };
  if (err) return <div className="px-2 py-1 text-danger" style={pad}>{err}</div>;
  if (!nodes)
    return (
      <div className="flex items-center gap-1.5 py-1 text-fg-subtle" style={pad}>
        <Loader2 size={12} className="animate-spin" /> Loading…
      </div>
    );
  const shown = filter ? nodes.filter((n) => !FILTERED_KINDS.has(n.kind) || n.name.toLowerCase().includes(filter)) : nodes;
  if (!shown.length)
    return (
      <div className="py-1 italic text-fg-subtle" style={pad}>
        {nodes.length ? "no matches" : "empty"}
      </div>
    );
  return (
    <div role="group">
      {shown.map((n) => (
        <TreeNode key={n.path.join("\u0000") + n.name} n={n} depth={depth} />
      ))}
    </div>
  );
}

/** Move focus to the next/previous visible tree row. */
function focusSibling(el: HTMLElement, step: 1 | -1) {
  const all = Array.from(el.closest("[data-tree]")?.querySelectorAll<HTMLElement>("[data-tree-node]") ?? []);
  all[all.indexOf(el) + step]?.focus();
}

function TreeNode({ n, depth }: { n: SchemaNode; depth: number }) {
  const { onPreview, onMenu } = useContext(TreeCtx);
  const [open, setOpen] = useState(false);
  return (
    <>
      <div
        data-tree-node
        role="treeitem"
        aria-expanded={n.hasChildren ? open : undefined}
        tabIndex={0}
        className="mx-1 flex cursor-pointer select-none items-center gap-1 rounded py-0.5 pr-2 outline-none hover:bg-surface-3 focus-visible:bg-surface-3 focus-visible:ring-1 focus-visible:ring-accent"
        style={{ paddingLeft: 4 + depth * 12 }}
        onClick={() => n.hasChildren && setOpen((o) => !o)}
        onDoubleClick={() => onPreview(n)}
        onContextMenu={(e) => onMenu(e, n)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") focusSibling(e.currentTarget, 1);
          else if (e.key === "ArrowUp") focusSibling(e.currentTarget, -1);
          else if (e.key === "ArrowRight" && n.hasChildren && !open) setOpen(true);
          else if (e.key === "ArrowRight" && open) focusSibling(e.currentTarget, 1);
          else if (e.key === "ArrowLeft" && open) setOpen(false);
          else if (e.key === "Enter") n.previewSql ? onPreview(n) : n.hasChildren && setOpen((o) => !o);
          else if (e.key === " " && n.hasChildren) setOpen((o) => !o);
          else if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
            const r = e.currentTarget.getBoundingClientRect();
            onMenu({ preventDefault: () => {}, clientX: r.left + 24, clientY: r.bottom } as React.MouseEvent, n);
          } else return;
          e.preventDefault();
        }}
        title={n.previewSql ? "Double-click or Enter to preview rows; right-click for more" : undefined}
      >
        <span className="w-3.5 shrink-0 text-fg-subtle">{n.hasChildren ? open ? <ChevronDown size={12} /> : <ChevronRight size={12} /> : null}</span>
        <span className={clsx("shrink-0", n.system ? "text-fg-subtle" : "text-fg-muted")}>{KIND_ICON[n.kind] ?? <Square size={11} />}</span>
        <span className={clsx("shrink-0 truncate", n.system && "text-fg-subtle")} style={{ maxWidth: "70%" }} title={n.name}>
          {n.name}
        </span>
        {(n.detail || n.system) && (
          <span className="ml-auto min-w-0 truncate pl-2 text-right text-2xs text-fg-subtle" title={n.detail ?? undefined}>
            {n.detail ?? "system"}
          </span>
        )}
      </div>
      {open && <TreeLevel path={n.path} depth={depth + 1} />}
    </>
  );
}

/** Explain, with the measured variant in a small menu. */
function ExplainButton({ disabled, canMeasure, onExplain }: { disabled: boolean; canMeasure: boolean; onExplain: (analyze: boolean) => void }) {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  return (
    <div className="flex shrink-0 items-center">
      <Button size="sm" variant="ghost" onClick={() => onExplain(false)} disabled={disabled} title="Show how the server would run the query, without running it">
        <Gauge size={13} /> Explain
      </Button>
      {canMeasure && (
        <IconButton
          title="More ways to explain"
          className="h-7 w-5"
          disabled={disabled}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setAt({ x: r.left - 70, y: r.bottom + 4 });
          }}
        >
          <ChevronDown size={12} />
        </IconButton>
      )}
      {at && (
        <ContextMenu
          x={at.x}
          y={at.y}
          onClose={() => setAt(null)}
          items={[
            { label: "Explain (doesn't run the query)", action: () => onExplain(false) },
            { label: "Explain and measure (runs it)", action: () => onExplain(true) },
          ]}
        />
      )}
    </div>
  );
}

/** Recent queries on this database (from Activity), newest first; picking one puts it in the editor. */
function QueryHistory({ dbId, onPick }: { dbId: string; onPick: (sql: string) => void }) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<ActivityEntry[]>([]);
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    api
      .activityList({ dbId, kind: "query", limit: 30 })
      .then((list) => {
        // One row per distinct statement, keeping the newest.
        const seen = new Set<string>();
        setItems(list.filter((e) => !seen.has(e.detail.trim()) && (seen.add(e.detail.trim()), true)));
      })
      .catch(() => setItems([]));
    const close = (e: MouseEvent) => boxRef.current && !boxRef.current.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", esc);
    };
  }, [open, dbId]);
  return (
    <div ref={boxRef}>
      <Button size="sm" variant="ghost" onClick={() => setOpen(!open)} title="Recent queries on this database" aria-expanded={open}>
        <History size={13} /> History
      </Button>
      {open && (
        <div className="absolute inset-x-2 top-full z-30 mt-1 max-h-96 max-w-[34rem] overflow-y-auto rounded-lg border border-border bg-surface-2 py-1 shadow-2xl">
          {items.length === 0 ? (
            <div className="px-3 py-2 text-xs text-fg-subtle">No queries yet. Queries you run here are kept on this machine.</div>
          ) : (
            items.map((e) => (
              <button
                key={e.id}
                className="flex w-full items-start gap-2 px-3 py-1.5 text-left hover:bg-surface-3"
                onClick={() => {
                  onPick(e.detail);
                  setOpen(false);
                }}
                title={e.detail}
              >
                <span className={clsx("mt-0.5 h-1.5 w-1.5 shrink-0 rounded-full", e.ok ? "bg-ok" : "bg-danger")} />
                <span className="min-w-0 flex-1 truncate font-mono text-xs">{e.detail.replace(/\s+/g, " ")}</span>
                <span className="shrink-0 text-2xs tabular-nums text-fg-subtle">{when(e.at)}</span>
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}
