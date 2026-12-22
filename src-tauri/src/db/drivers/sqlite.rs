//! SQLite driver (rusqlite with its own copy of SQLite).
//!
//! `ConnectParams.database` is the path of a local file; for a file on a
//! server the session layer fetches a copy first (see `session.rs`) and hands
//! it over in `ConnectParams.temp`, which is deleted with the session.
//! SQLite calls block, so they run on tokio's blocking threads.

use crate::db::edit::{self, Origin, Style, TableColumn, TableInfo};
use crate::db::plan::{self, Plan};
use crate::db::{
    quote_ident, Capabilities, Cell, ColumnMeta, Completions, ConnectParams, DbDriver, DbEngine,
    DbSession, EngineInfo, QueryOutput, SchemaNode, StatementResult, TxState, COMPLETION_LIMIT,
};
use anyhow::{anyhow, bail, Context, Result};
use async_trait::async_trait;
use parking_lot::Mutex;
use rusqlite::types::ValueRef;
use rusqlite::{Connection, InterruptHandle, OpenFlags, Statement};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub struct Sqlite;

#[async_trait]
impl DbDriver for Sqlite {
    fn info(&self) -> EngineInfo {
        EngineInfo {
            engine: DbEngine::Sqlite,
            label: "SQLite",
            default_port: 0,
            capabilities: Capabilities {
                cancel: true,
                transactions: true,
                tls: false,
            },
        }
    }

    async fn connect(&self, p: ConnectParams) -> Result<Arc<dyn DbSession>> {
        let path = crate::paths::expand_tilde(&p.database);
        if !path.is_file() {
            bail!("there is no file at {}", path.display());
        }
        let access = if p.read_only {
            OpenFlags::SQLITE_OPEN_READ_ONLY
        } else {
            // Without CREATE: a typo must not leave an empty database behind.
            OpenFlags::SQLITE_OPEN_READ_WRITE
        };
        let copy = p.temp.is_some();
        let conn =
            tokio::task::spawn_blocking(move || -> Result<Connection> {
                if copy {
                    // A copy taken mid-write carries a journal that has to be
                    // played back first, which a read-only connection can't do.
                    Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_WRITE)?
                        .query_row("SELECT count(*) FROM sqlite_master", [], |_| Ok(()))?;
                }
                let c =
                    Connection::open_with_flags(&path, access | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
                // Another program may be writing: wait a little rather than fail.
                c.busy_timeout(Duration::from_secs(5))?;
                // SQLite only looks at the file on the first read.
                c.query_row("SELECT count(*) FROM sqlite_master", [], |_| Ok(()))
                    .with_context(|| format!("opening {}", path.display()))?;
                Ok(c)
            })
            .await??;
        Ok(Arc::new(LiteSession {
            stop: conn.get_interrupt_handle(),
            conn: Arc::new(Mutex::new(conn)),
            closed: AtomicBool::new(false),
            _temp: p.temp,
        }))
    }
}

struct LiteSession {
    conn: Arc<Mutex<Connection>>,
    stop: InterruptHandle,
    closed: AtomicBool,
    /// The fetched copy, removed when the session ends.
    _temp: Option<tempfile::TempDir>,
}

impl LiteSession {
    async fn with<T: Send + 'static>(
        &self,
        f: impl FnOnce(&Connection) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let c = self.conn.clone();
        tokio::task::spawn_blocking(move || f(&c.lock())).await?
    }

    /// Rows of a lookup query as text ("" for NULL).
    async fn lookup(&self, sql: String, params: Vec<String>) -> Result<Vec<Vec<String>>> {
        self.with(move |c| lookup(c, &sql, &params)).await
    }
}

fn lookup(c: &Connection, sql: &str, params: &[String]) -> Result<Vec<Vec<String>>> {
    let mut st = c.prepare(sql)?;
    let n = st.column_count();
    let mut rows = st.query(rusqlite::params_from_iter(params))?;
    let mut out = Vec::new();
    while let Some(r) = rows.next()? {
        out.push(
            (0..n)
                .map(|i| {
                    Ok(match r.get_ref(i)? {
                        ValueRef::Null => String::new(),
                        ValueRef::Integer(v) => v.to_string(),
                        ValueRef::Real(v) => v.to_string(),
                        ValueRef::Text(v) | ValueRef::Blob(v) => {
                            String::from_utf8_lossy(v).into_owned()
                        }
                    })
                })
                .collect::<Result<_>>()?,
        );
    }
    Ok(out)
}

fn cell(v: ValueRef<'_>, decl: &str) -> Cell {
    match v {
        ValueRef::Null => Cell::Null,
        ValueRef::Integer(i) => Cell::int(i),
        ValueRef::Real(f) if f.is_finite() => Cell::Float(f),
        ValueRef::Real(f) => Cell::Text(f.to_string()),
        ValueRef::Text(t) => {
            let s = String::from_utf8_lossy(t).into_owned();
            if decl.eq_ignore_ascii_case("json") {
                Cell::Json(s)
            } else {
                Cell::Text(s)
            }
        }
        ValueRef::Blob(b) => Cell::bytes(b),
    }
}

/// Run one prepared statement, keeping at most `limit` rows.
fn run(c: &Connection, st: &mut Statement<'_>, limit: usize) -> Result<StatementResult> {
    let before = c.total_changes();
    let columns: Vec<ColumnMeta> = st
        .columns()
        .map(|c| ColumnMeta {
            name: c.name().to_string(),
            type_name: c.decl_type().unwrap_or("").to_lowercase(),
        })
        .collect();
    let mut out = StatementResult::default();
    if columns.is_empty() {
        st.raw_execute()?;
        // `changes` keeps the last write's count, also after CREATE or BEGIN.
        let wrote = c.total_changes() != before;
        out.rows_affected = Some(if wrote { c.changes() } else { 0 });
        return Ok(out);
    }
    let mut rows = st.raw_query();
    while let Some(r) = rows.next()? {
        if out.rows.len() >= limit {
            out.truncated = true;
            break;
        }
        out.rows.push(
            columns
                .iter()
                .enumerate()
                .map(|(i, m)| Ok(cell(r.get_ref(i)?, &m.type_name)))
                .collect::<Result<_>>()?,
        );
    }
    out.rows_affected = Some(out.rows.len() as u64);
    out.columns = columns;
    Ok(out)
}

/// SQLite's own rule for which declared types prefer numbers.
fn is_numeric(decl: &str) -> bool {
    let t = decl.to_ascii_uppercase();
    t.contains("INT")
        || (!t.is_empty()
            && !["CHAR", "CLOB", "TEXT", "BLOB"]
                .iter()
                .any(|x| t.contains(x)))
}

#[async_trait]
impl DbSession for LiteSession {
    fn engine(&self) -> DbEngine {
        DbEngine::Sqlite
    }

    fn server_version(&self) -> String {
        format!("SQLite {}", rusqlite::version())
    }

    async fn children(&self, path: &[String]) -> Result<Vec<SchemaNode>> {
        let node = |name: &str, path: Vec<String>, kind: &str| SchemaNode {
            name: name.into(),
            path,
            kind: kind.into(),
            detail: None,
            has_children: true,
            preview_sql: None,
            insert_text: None,
            system: false,
        };
        let folders = |db: &str| {
            [("Tables", "tables"), ("Views", "views")]
                .map(|(n, f)| node(n, vec![db.into(), f.into()], "folder"))
        };
        match path {
            // Straight to the file's tables; attached databases come below.
            [] => {
                let mut out: Vec<_> = folders("main").into();
                for r in self.lookup("PRAGMA database_list".into(), vec![]).await? {
                    if r[1] != "main" && r[1] != "temp" {
                        let mut n = node(&r[1], vec![r[1].clone()], "schema");
                        n.insert_text = Some(quote_ident(&r[1]));
                        out.push(n);
                    }
                }
                Ok(out)
            }
            [db] => Ok(folders(db).into()),
            [db, folder] => {
                let kind = if folder == "views" { "view" } else { "table" };
                let rows = self
                    .lookup(
                        format!(
                            "SELECT name FROM {}.sqlite_master WHERE type = ?1 AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name COLLATE NOCASE",
                            quote_ident(db)
                        ),
                        vec![kind.into()],
                    )
                    .await?;
                Ok(rows
                    .iter()
                    .map(|r| {
                        let name = &r[0];
                        let full = if db == "main" {
                            quote_ident(name)
                        } else {
                            format!("{}.{}", quote_ident(db), quote_ident(name))
                        };
                        let mut n =
                            node(name, vec![db.clone(), folder.clone(), name.clone()], kind);
                        n.preview_sql = Some(format!("SELECT * FROM {full} LIMIT 100;"));
                        n.insert_text = Some(full);
                        n
                    })
                    .collect())
            }
            [db, _, table] => {
                let info = self.table_info(db, table).await?;
                Ok(info
                    .columns
                    .iter()
                    .map(|c| {
                        let mut p = path.to_vec();
                        p.push(c.name.clone());
                        let mut n = node(&c.name, p, "column");
                        n.has_children = false;
                        n.insert_text = Some(quote_ident(&c.name));
                        let mark = if c.primary_key {
                            " · PK"
                        } else if !c.nullable {
                            " · not null"
                        } else {
                            ""
                        };
                        n.detail = Some(format!("{}{mark}", c.type_name).trim().to_string());
                        n
                    })
                    .collect())
            }
            _ => Ok(Vec::new()),
        }
    }

    async fn query(&self, sql: &str, row_limit: usize) -> Result<QueryOutput> {
        let sql = sql.to_string();
        self.with(move |c| {
            use fallible_iterator::FallibleIterator;
            let started = Instant::now();
            let mut out = QueryOutput::default();
            let mut batch = rusqlite::Batch::new(c, &sql);
            let mut origins = Vec::new();
            while let Some(mut st) = batch.next()? {
                if st.parameter_count() > 0 {
                    bail!("this statement has parameters (?, :name); write the values in instead");
                }
                origins = st
                    .columns_with_metadata()
                    .map(|m| {
                        Some(Origin {
                            schema: m.database_name()?.into(),
                            table: m.table_name()?.into(),
                            column: m.origin_name()?.into(),
                        })
                    })
                    .collect();
                out.results.push(run(c, &mut st, row_limit)?);
            }
            if let [r] = out.results.as_mut_slice() {
                r.source = edit::source(&sql, DbEngine::Sqlite, origins);
            }
            out.elapsed_ms = started.elapsed().as_millis() as u64;
            out.tx = tx(c);
            Ok(out)
        })
        .await
    }

    async fn cancel(&self) -> Result<()> {
        self.stop.interrupt();
        Ok(())
    }

    async fn close(&self) {
        self.closed.store(true, Ordering::Relaxed);
        self.stop.interrupt();
    }

    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Relaxed)
    }

    async fn tx_state(&self) -> Result<TxState> {
        self.with(|c| Ok(tx(c))).await
    }

    async fn completions(&self) -> Result<Completions> {
        self.with(|c| {
            let mut rows = Vec::new();
            for db in lookup(c, "PRAGMA database_list", &[])? {
                let sql = format!(
                    "SELECT m.name, p.name FROM {}.sqlite_master m JOIN pragma_table_xinfo(m.name, ?1) p \
                     WHERE m.type IN ('table', 'view') AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\' \
                     ORDER BY m.name, p.cid LIMIT {COMPLETION_LIMIT}",
                    quote_ident(&db[1])
                );
                // A view over a missing table fails the lookup; do without then.
                for mut r in lookup(c, &sql, &[db[1].clone()]).unwrap_or_default() {
                    let column = r.pop().unwrap_or_default();
                    rows.push((db[1].clone(), r.pop().unwrap_or_default(), column));
                }
            }
            Ok(Completions::collect("main".into(), rows))
        })
        .await
    }

    async fn definition(&self, path: &[String]) -> Result<String> {
        let [db, _, name] = path else {
            bail!("only tables and views have a CREATE statement");
        };
        let rows = self
            .lookup(
                format!(
                    "SELECT sql FROM {}.sqlite_master WHERE tbl_name = ?1 COLLATE NOCASE AND sql IS NOT NULL \
                     ORDER BY type NOT IN ('table', 'view'), type, name",
                    quote_ident(db)
                ),
                vec![name.clone()],
            )
            .await?;
        if rows.is_empty() {
            bail!("\"{name}\" was not found");
        }
        let all: Vec<_> = rows.iter().map(|r| format!("{};", r[0])).collect();
        Ok(all.join("\n\n"))
    }

    async fn explain(&self, sql: &str, analyze: bool) -> Result<Plan> {
        if analyze {
            bail!("SQLite can't measure the steps of a query");
        }
        let sql = plan::target(sql, DbEngine::Sqlite, false)?;
        let rows = self
            .lookup(format!("EXPLAIN QUERY PLAN {sql}"), vec![])
            .await?;
        let rows: Vec<_> = rows
            .into_iter()
            .map(|r| {
                (
                    r[0].parse().unwrap_or(0),
                    r[1].parse().unwrap_or(0),
                    r[3].clone(),
                )
            })
            .collect();
        Ok(plan::sqlite(&rows))
    }

    async fn table_info(&self, schema: &str, table: &str) -> Result<TableInfo> {
        // hidden: 1 = virtual table's own column, 2 and 3 = generated.
        let rows = self
            .lookup(
                "SELECT name, type, \"notnull\", dflt_value, pk, hidden FROM pragma_table_xinfo(?1, ?2) WHERE hidden <> 1 ORDER BY cid".into(),
                vec![table.into(), schema.into()],
            )
            .await?;
        // A lone INTEGER PRIMARY KEY numbers itself.
        let keys = rows.iter().filter(|r| r[4] != "0").count();
        let columns = rows
            .iter()
            .map(|r| {
                let pk = r[4] != "0";
                TableColumn {
                    name: r[0].clone(),
                    type_name: r[1].to_lowercase(),
                    primary_key: pk,
                    nullable: r[2] == "0" && !pk,
                    default: if !r[3].is_empty() {
                        Some(r[3].clone())
                    } else if pk && keys == 1 && r[1].eq_ignore_ascii_case("integer") {
                        Some("rowid".into())
                    } else {
                        None
                    },
                    generated: r[5] != "0",
                    numeric: is_numeric(&r[1]),
                    binary: r[1].eq_ignore_ascii_case("blob"),
                }
            })
            .collect();
        Ok(TableInfo::new(schema, table, columns))
    }

    async fn style(&self) -> Result<Style> {
        Ok(Style {
            engine: DbEngine::Sqlite,
            plain_backslash: true,
        })
    }

    async fn execute(&self, stmts: &[String]) -> Result<Vec<u64>> {
        let stmts = stmts.to_vec();
        self.with(move |c| {
            stmts
                .iter()
                .map(|s| {
                    let before = c.total_changes();
                    c.execute(s, [])?;
                    Ok(if c.total_changes() == before {
                        0
                    } else {
                        c.changes()
                    })
                })
                .collect()
        })
        .await
        .map_err(|e: anyhow::Error| anyhow!("{e:#}"))
    }
}

fn tx(c: &Connection) -> TxState {
    if c.is_autocommit() {
        TxState::Idle
    } else {
        TxState::Open
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::edit::{apply, KeyPart, NewValue, RowEdit};
    use crate::db::SslMode;

    async fn open(path: &std::path::Path, read_only: bool) -> Result<Arc<dyn DbSession>> {
        Sqlite
            .connect(ConnectParams {
                host: String::new(),
                connect_host: String::new(),
                connect_port: 0,
                database: path.to_string_lossy().into(),
                username: String::new(),
                password: None,
                ssl_mode: SslMode::Disable,
                options: Default::default(),
                read_only,
                temp: None,
            })
            .await
    }

    async fn demo(dir: &std::path::Path) -> std::path::PathBuf {
        let p = dir.join("demo.db");
        std::fs::File::create(&p).unwrap();
        let s = open(&p, false).await.unwrap();
        s.query(
            "CREATE TABLE orders (id INTEGER PRIMARY KEY, name TEXT NOT NULL, total REAL, big BIGINT, raw BLOB, twice AS (total * 2));
             CREATE INDEX by_name ON orders(name);
             CREATE TABLE nokey (a);
             CREATE VIEW v AS SELECT * FROM orders;
             INSERT INTO orders VALUES (1, 'a;b', 1.5, 9007199254740993, x'00ff'), (2, 'b', NULL, 2, NULL), (3, 'c', 3, 3, NULL);",
            10,
        )
        .await
        .unwrap();
        p
    }

    #[tokio::test]
    async fn queries_schema_and_plans() {
        let dir = tempfile::tempdir().unwrap();
        let p = demo(dir.path()).await;
        let s = open(&p, false).await.unwrap();
        let out = s.query("SELECT * FROM orders", 2).await.unwrap();
        let r = &out.results[0];
        assert!(r.truncated && r.rows.len() == 2);
        assert_eq!(r.rows[0][3], Cell::Text("9007199254740993".into()));
        assert_eq!(r.rows[0][4], Cell::Bytes("\\x00ff".into()));
        assert_eq!(r.source.as_ref().unwrap().table, "orders");
        for q in ["SELECT * FROM v", "SELECT count(*) FROM orders", "SELECT 1"] {
            assert!(
                s.query(q, 5).await.unwrap().results[0].source.is_none(),
                "{q}"
            );
        }
        let out = s
            .query(
                "UPDATE orders SET total = 1; CREATE TABLE x (a); SELECT 1",
                5,
            )
            .await
            .unwrap();
        let n: Vec<_> = out.results.iter().map(|r| r.rows_affected).collect();
        assert_eq!(n, [Some(3), Some(0), Some(1)]);
        assert!(s.query("SELECT ?1", 5).await.is_err());

        let tables = s.children(&["main".into(), "tables".into()]).await.unwrap();
        assert_eq!(
            tables.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(),
            ["nokey", "orders", "x"]
        );
        let cols = s.children(&tables[1].path).await.unwrap();
        assert_eq!(cols[0].detail.as_deref(), Some("integer · PK"));
        let c = s.completions().await.unwrap();
        assert!(c
            .tables
            .iter()
            .any(|t| t.name == "orders" && t.columns.contains(&"twice".to_string())));
        let ddl = s.definition(&tables[1].path).await.unwrap();
        assert!(
            ddl.starts_with("CREATE TABLE orders") && ddl.contains("CREATE INDEX by_name"),
            "{ddl}"
        );
        let plan = s
            .explain("SELECT * FROM orders WHERE total > 1", false)
            .await
            .unwrap();
        assert!(plan.nodes[0].warning.is_some(), "{plan:?}");

        s.query("BEGIN", 1).await.unwrap();
        assert_eq!(s.tx_state().await.unwrap(), TxState::Open);
        s.query("ROLLBACK", 1).await.unwrap();
    }

    #[tokio::test]
    async fn cancel_stops_a_query() {
        let dir = tempfile::tempdir().unwrap();
        let s = open(&demo(dir.path()).await, false).await.unwrap();
        let s2 = s.clone();
        let q = tokio::spawn(async move {
            s2.query("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT max(i) FROM n", 1).await
        });
        tokio::time::sleep(Duration::from_millis(200)).await;
        s.cancel().await.unwrap();
        let err = q.await.unwrap().unwrap_err().to_string();
        assert!(err.contains("interrupt"), "{err}");
    }

    #[tokio::test]
    async fn read_only_and_bad_files() {
        let dir = tempfile::tempdir().unwrap();
        let p = demo(dir.path()).await;
        let ro = open(&p, true).await.unwrap();
        let err = ro.query("DELETE FROM orders", 1).await.unwrap_err();
        assert!(err.to_string().contains("readonly"), "{err}");
        let extra = dir.path().join("extra.db");
        let _ = ro
            .query(
                &format!("ATTACH '{}' AS x; CREATE TABLE x.t (a)", extra.display()),
                1,
            )
            .await;
        assert!(!extra.exists(), "read-only must not create files");
        assert!(open(&dir.path().join("typo.db"), false).await.is_err());
        assert!(!dir.path().join("typo.db").exists());
        let txt = dir.path().join("note.txt");
        std::fs::write(&txt, "x".repeat(2000)).unwrap();
        assert!(open(&txt, false).await.is_err());
    }

    #[tokio::test]
    async fn edits_are_all_or_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let s = open(&demo(dir.path()).await, false).await.unwrap();
        let info = s.table_info("main", "orders").await.unwrap();
        assert!(info.locked.is_none() && info.columns[5].generated);
        assert!(s
            .table_info("main", "nokey")
            .await
            .unwrap()
            .locked
            .is_some());
        let key = |id| {
            vec![KeyPart {
                column: "id".into(),
                value: Cell::Int(id),
            }]
        };
        let set = |c: &str, v: &str| {
            vec![NewValue {
                column: c.into(),
                value: Some(v.into()),
            }]
        };
        let style = s.style().await.unwrap();
        let names = || async {
            let out = s
                .query(
                    "SELECT group_concat(name, '|') FROM (SELECT name FROM orders ORDER BY id)",
                    1,
                )
                .await
                .unwrap();
            format!("{:?}", out.results[0].rows[0][0])
        };
        let good = style
            .statements(
                &info,
                &[
                    RowEdit::Update {
                        key: key(1),
                        set: set("name", "it's"),
                    },
                    RowEdit::Delete { key: key(2) },
                    RowEdit::Insert {
                        set: set("name", "new"),
                    },
                ],
            )
            .unwrap();
        apply(s.as_ref(), &good).await.unwrap();
        assert_eq!(names().await, r#"Text("it's|c|new")"#);
        // The second statement matches nothing: the first is undone too.
        let bad = style
            .statements(
                &info,
                &[
                    RowEdit::Update {
                        key: key(1),
                        set: set("name", "lost"),
                    },
                    RowEdit::Update {
                        key: key(99),
                        set: set("name", "x"),
                    },
                ],
            )
            .unwrap();
        let err = apply(s.as_ref(), &bad).await.unwrap_err().to_string();
        assert!(err.contains("matched no row"), "{err}");
        assert_eq!(names().await, r#"Text("it's|c|new")"#);
        assert_eq!(s.tx_state().await.unwrap(), TxState::Idle);
        // In the user's transaction: undone alone, and theirs stays open.
        s.query("BEGIN; UPDATE orders SET name = 'mine' WHERE id = 3", 1)
            .await
            .unwrap();
        assert!(apply(s.as_ref(), &bad).await.is_err());
        assert_eq!(s.tx_state().await.unwrap(), TxState::Open);
        assert_eq!(names().await, r#"Text("it's|mine|new")"#);
        s.query("ROLLBACK", 1).await.unwrap();
    }
}
