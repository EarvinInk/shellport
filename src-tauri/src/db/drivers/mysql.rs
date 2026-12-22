//! MySQL and MariaDB driver (mysql_async + rustls/ring).
//!
//! Queries go over the text protocol, which runs scripts of several
//! statements. A single plain SELECT runs with `sql_select_limit` set, so the
//! server stops after `row_limit` rows. The driver never answers the server's
//! LOAD DATA LOCAL requests, so a hostile server can't read local files.

use crate::db::edit::{self, Origin, Style, TableColumn, TableInfo};
use crate::db::plan::{self, Plan};
use crate::db::{
    risk, Capabilities, Cell, ColumnMeta, Completions, ConnectParams, DbDriver, DbEngine,
    DbSession, EngineInfo, QueryOutput, SchemaNode, SslMode, StatementResult, TxState,
    COMPLETION_LIMIT,
};
use anyhow::{anyhow, bail, Result};
use async_trait::async_trait;
use mysql_async::consts::{ColumnFlags, ColumnType, StatusFlags};
use mysql_async::prelude::Queryable;
use mysql_async::{Column, Conn, DriverError, Error, Opts, OptsBuilder, Row, SslOpts, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

pub struct Mysql;

const TIMEOUT: Duration = Duration::from_secs(15);

async fn dial(opts: &Opts) -> Result<Conn, Error> {
    match tokio::time::timeout(TIMEOUT, Conn::new(opts.clone())).await {
        Ok(r) => r,
        Err(_) => Err(Error::Other("the server didn't answer in time".into())),
    }
}

#[async_trait]
impl DbDriver for Mysql {
    fn info(&self) -> EngineInfo {
        EngineInfo {
            engine: DbEngine::Mysql,
            label: "MySQL / MariaDB",
            default_port: 3306,
            capabilities: Capabilities {
                cancel: true,
                transactions: true,
                tls: true,
            },
        }
    }

    async fn connect(&self, p: ConnectParams) -> Result<Arc<dyn DbSession>> {
        let filled = |s: &str| Some(s.to_string()).filter(|s| !s.is_empty());
        let mut b = OptsBuilder::default()
            .ip_or_hostname(p.connect_host.clone())
            .tcp_port(p.connect_port)
            .user(filled(&p.username))
            .pass(p.password.as_ref().map(|s| s.to_string()))
            .db_name(filled(&p.database))
            // Stay on this connection, which may be an SSH tunnel.
            .prefer_socket(false)
            .tcp_keepalive(Some(Duration::from_secs(30)))
            // Count matched rows, also when an UPDATE changes nothing.
            .client_found_rows(true);
        if p.read_only {
            b = b.setup(vec!["SET SESSION TRANSACTION READ ONLY".to_string()]);
        }
        let verify = p.ssl_mode == SslMode::VerifyFull;
        let mut opts: Opts = b.clone().into();
        if p.ssl_mode != SslMode::Disable {
            // The certificate names the server, not the tunnel's local end.
            let tls = SslOpts::default()
                .with_danger_accept_invalid_certs(!verify)
                .with_danger_skip_domain_validation(!verify)
                .with_danger_tls_hostname_override(Some(p.host.clone()));
            opts = b.clone().ssl_opts(tls).into();
        }
        let conn = match dial(&opts).await {
            Err(Error::Driver(DriverError::NoClientSslFlagFromServer))
                if p.ssl_mode == SslMode::Prefer =>
            {
                opts = b.into();
                dial(&opts).await
            }
            r => r,
        };
        let mut conn = conn.map_err(my_err)?;
        let version: String = conn
            .query_first("SELECT VERSION()")
            .await
            .map_err(my_err)?
            .unwrap_or_default();
        let maria = version.to_lowercase().contains("mariadb");
        let short = version.split('-').next().unwrap_or(&version);
        let numbers: Vec<u32> = short.split('.').filter_map(|n| n.parse().ok()).collect();
        Ok(Arc::new(MySession {
            id: conn.id(),
            opts,
            conn: Mutex::new(conn),
            lost: AtomicBool::new(false),
            version: format!("{} {short}", if maria { "MariaDB" } else { "MySQL" }),
            maria,
            tree_plans: !maria && numbers >= vec![8, 0, 18],
        }))
    }
}

struct MySession {
    conn: Mutex<Conn>,
    /// The server's id for this connection, for KILL QUERY.
    id: u32,
    opts: Opts,
    lost: AtomicBool,
    version: String,
    maria: bool,
    /// EXPLAIN FORMAT=TREE and EXPLAIN ANALYZE (MySQL 8.0.18+).
    tree_plans: bool,
}

const SYSTEM_SCHEMAS: &str = "('mysql', 'information_schema', 'performance_schema', 'sys')";

impl MySession {
    /// Note a broken connection, then describe the error.
    fn err(&self, e: Error) -> anyhow::Error {
        if e.is_fatal() {
            self.lost.store(true, Ordering::Relaxed);
        }
        my_err(e)
    }

    /// Rows of a lookup query as text ("" for NULL).
    async fn lookup(&self, sql: &str, params: &[&str]) -> Result<Vec<Vec<String>>> {
        let params: Vec<Value> = params.iter().map(|p| Value::from(*p)).collect();
        let mut c = self.conn.lock().await;
        let rows: Vec<Row> = if params.is_empty() {
            c.query(sql).await
        } else {
            c.exec(sql, params).await
        }
        .map_err(|e| self.err(e))?;
        Ok(rows.into_iter().map(texts).collect())
    }

    /// Run a script, keeping at most `limit` rows of each result.
    async fn script(
        &self,
        c: &mut Conn,
        sql: &str,
        limit: usize,
    ) -> Result<(Vec<StatementResult>, Vec<Option<Origin>>)> {
        let mut res = c.query_iter(sql).await.map_err(|e| self.err(e))?;
        let mut out = Vec::new();
        let mut origins = Vec::new();
        while let Some(cols) = res.columns() {
            let mut r = StatementResult {
                columns: cols
                    .iter()
                    .map(|c| ColumnMeta {
                        name: c.name_str().into_owned(),
                        type_name: type_name(c).into(),
                    })
                    .collect(),
                ..Default::default()
            };
            if cols.is_empty() {
                r.rows_affected = Some(res.affected_rows());
            }
            origins = cols.iter().map(origin).collect();
            // Also moves on to the next result when this one is done.
            while let Some(row) = res.next().await.map_err(|e| self.err(e))? {
                if r.rows.len() >= limit {
                    r.truncated = true;
                    continue;
                }
                r.rows.push(
                    row.unwrap_raw()
                        .into_iter()
                        .zip(cols.iter())
                        .map(|(v, c)| cell(v, c))
                        .collect(),
                );
            }
            if !cols.is_empty() {
                r.rows_affected = Some(r.rows.len() as u64);
            }
            out.push(r);
        }
        // The library keeps a later statement's error until the next read.
        res.next().await.map_err(|e| self.err(e))?;
        Ok((out, origins))
    }

    async fn tx(&self, c: &mut Conn) -> Result<TxState> {
        c.query_drop("DO 0").await.map_err(|e| self.err(e))?;
        let open = c.last_ok_packet().is_some_and(|p| {
            p.status_flags()
                .contains(StatusFlags::SERVER_STATUS_IN_TRANS)
        });
        Ok(if open { TxState::Open } else { TxState::Idle })
    }
}

fn texts(row: Row) -> Vec<String> {
    row.unwrap_raw()
        .into_iter()
        .map(|v| match v {
            None | Some(Value::NULL) => String::new(),
            Some(Value::Bytes(b)) => String::from_utf8_lossy(&b).into_owned(),
            Some(Value::Int(i)) => i.to_string(),
            Some(Value::UInt(i)) => i.to_string(),
            Some(v) => v.as_sql(true).trim_matches('\'').to_string(),
        })
        .collect()
}

/// The table column behind a result column.
fn origin(c: &Column) -> Option<Origin> {
    let (t, n) = (c.org_table_str(), c.org_name_str());
    (!t.is_empty() && !n.is_empty()).then(|| Origin {
        schema: c.schema_str().into_owned(),
        table: t.into_owned(),
        column: n.into_owned(),
    })
}

/// Character set 63 marks binary data.
fn is_binary(c: &Column) -> bool {
    c.character_set() == 63
}

fn type_name(c: &Column) -> &'static str {
    use ColumnType::*;
    let unsigned = c.flags().contains(ColumnFlags::UNSIGNED_FLAG);
    let pick = |a, b| if unsigned { b } else { a };
    match c.column_type() {
        MYSQL_TYPE_TINY => pick("tinyint", "tinyint unsigned"),
        MYSQL_TYPE_SHORT => pick("smallint", "smallint unsigned"),
        MYSQL_TYPE_INT24 => pick("mediumint", "mediumint unsigned"),
        MYSQL_TYPE_LONG => pick("int", "int unsigned"),
        MYSQL_TYPE_LONGLONG => pick("bigint", "bigint unsigned"),
        MYSQL_TYPE_DECIMAL | MYSQL_TYPE_NEWDECIMAL => "decimal",
        MYSQL_TYPE_FLOAT => "float",
        MYSQL_TYPE_DOUBLE => "double",
        MYSQL_TYPE_YEAR => "year",
        MYSQL_TYPE_DATE | MYSQL_TYPE_NEWDATE => "date",
        MYSQL_TYPE_TIME | MYSQL_TYPE_TIME2 => "time",
        MYSQL_TYPE_DATETIME | MYSQL_TYPE_DATETIME2 => "datetime",
        MYSQL_TYPE_TIMESTAMP | MYSQL_TYPE_TIMESTAMP2 => "timestamp",
        MYSQL_TYPE_JSON => "json",
        MYSQL_TYPE_BIT => "bit",
        MYSQL_TYPE_GEOMETRY => "geometry",
        MYSQL_TYPE_NULL => "null",
        _ if c.flags().contains(ColumnFlags::ENUM_FLAG) => "enum",
        _ if c.flags().contains(ColumnFlags::SET_FLAG) => "set",
        MYSQL_TYPE_STRING if is_binary(c) => "binary",
        MYSQL_TYPE_STRING => "char",
        MYSQL_TYPE_VARCHAR | MYSQL_TYPE_VAR_STRING if is_binary(c) => "varbinary",
        MYSQL_TYPE_VARCHAR | MYSQL_TYPE_VAR_STRING => "varchar",
        _ if is_binary(c) => "blob",
        _ => "text",
    }
}

fn cell(v: Option<Value>, c: &Column) -> Cell {
    let b = match v {
        None | Some(Value::NULL) => return Cell::Null,
        Some(Value::Bytes(b)) => b,
        Some(v) => return Cell::Text(v.as_sql(true).trim_matches('\'').to_string()),
    };
    let text = |b: &[u8]| Cell::Text(String::from_utf8_lossy(b).into_owned());
    let parsed = std::str::from_utf8(&b).ok();
    match type_name(c) {
        t if t.contains("int") || t == "year" => match parsed.and_then(|s| s.parse().ok()) {
            Some(i) => Cell::int(i),
            None => text(&b), // above the signed 64-bit range
        },
        "float" | "double" => match parsed.and_then(|s| s.parse::<f64>().ok()) {
            Some(f) if f.is_finite() => Cell::Float(f),
            _ => text(&b),
        },
        "json" => Cell::Json(String::from_utf8_lossy(&b).into_owned()),
        "bit" if b.len() <= 7 => Cell::int(b.iter().fold(0, |n, x| n << 8 | i64::from(*x))),
        "bit" | "binary" | "varbinary" | "blob" | "geometry" => Cell::bytes(&b),
        _ => text(&b),
    }
}

/// Server errors the way the `mysql` client prints them.
fn my_err(e: Error) -> anyhow::Error {
    match e {
        Error::Server(s) => anyhow!("ERROR {} ({}): {}", s.code, s.state, s.message),
        Error::Driver(DriverError::NoClientSslFlagFromServer) => anyhow!(
            "the server doesn't offer TLS. Set TLS to Prefer or Disable in the connection settings"
        ),
        e => {
            let mut s = e.to_string();
            let mut src = std::error::Error::source(&e);
            while let Some(c) = src {
                let t = c.to_string();
                if !s.contains(&t) {
                    s.push_str(&format!(": {t}"));
                }
                src = c.source();
            }
            anyhow!(s)
        }
    }
}

#[async_trait]
impl DbSession for MySession {
    fn engine(&self) -> DbEngine {
        DbEngine::Mysql
    }

    fn server_version(&self) -> String {
        self.version.clone()
    }

    async fn children(&self, path: &[String]) -> Result<Vec<SchemaNode>> {
        let q = |s: &str| DbEngine::Mysql.quote(s);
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
        match path {
            [] => {
                let rows = self
                    .lookup(
                        &format!(
                            "SELECT schema_name, schema_name IN {SYSTEM_SCHEMAS} FROM information_schema.schemata \
                             ORDER BY 2, schema_name <> COALESCE(DATABASE(), ''), 1"
                        ),
                        &[],
                    )
                    .await?;
                Ok(rows
                    .iter()
                    .map(|r| {
                        let mut n = node(&r[0], vec![r[0].clone()], "schema");
                        n.system = r[1] == "1";
                        n.insert_text = Some(q(&r[0]));
                        n
                    })
                    .collect())
            }
            [db] => Ok([
                ("Tables", "tables"),
                ("Views", "views"),
                ("Functions", "functions"),
            ]
            .iter()
            .map(|(n, f)| node(n, vec![db.clone(), f.to_string()], "folder"))
            .collect()),
            [db, folder] if folder == "functions" => {
                let rows = self
                    .lookup(
                        "SELECT routine_name, LOWER(routine_type) FROM information_schema.routines WHERE routine_schema = ? ORDER BY 1 LIMIT 1000",
                        &[db],
                    )
                    .await?;
                Ok(rows
                    .iter()
                    .map(|r| {
                        let mut n =
                            node(&r[0], vec![db.clone(), folder.clone(), r[0].clone()], &r[1]);
                        n.has_children = false;
                        n.insert_text = Some(format!("{}.{}", q(db), q(&r[0])));
                        n
                    })
                    .collect())
            }
            [db, folder] => {
                let views = folder == "views";
                let rows = self
                    .lookup(
                        &format!(
                            "SELECT table_name, table_rows FROM information_schema.tables WHERE table_schema = ? AND table_type {} LIKE '%VIEW' ORDER BY 1",
                            if views { "" } else { "NOT" }
                        ),
                        &[db],
                    )
                    .await?;
                Ok(rows
                    .iter()
                    .map(|r| {
                        let full = format!("{}.{}", q(db), q(&r[0]));
                        let mut n = node(
                            &r[0],
                            vec![db.clone(), folder.clone(), r[0].clone()],
                            if views { "view" } else { "table" },
                        );
                        n.detail = (!r[1].is_empty() && !views).then(|| format!("~{} rows", r[1]));
                        n.preview_sql = Some(format!("SELECT * FROM {full} LIMIT 100;"));
                        n.insert_text = Some(full);
                        n
                    })
                    .collect())
            }
            [db, _, table] => {
                let rows = self
                    .lookup(
                        "SELECT column_name, column_type, column_key, is_nullable FROM information_schema.columns \
                         WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position",
                        &[db, table],
                    )
                    .await?;
                Ok(rows
                    .iter()
                    .map(|r| {
                        let mut p = path.to_vec();
                        p.push(r[0].clone());
                        let mut n = node(&r[0], p, "column");
                        n.has_children = false;
                        n.insert_text = Some(q(&r[0]));
                        n.detail = Some(match (r[2].as_str(), r[3].as_str()) {
                            ("PRI", _) => format!("{} · PK", r[1]),
                            (_, "NO") => format!("{} · not null", r[1]),
                            _ => r[1].clone(),
                        });
                        n
                    })
                    .collect())
            }
            _ => Ok(Vec::new()),
        }
    }

    async fn query(&self, sql: &str, row_limit: usize) -> Result<QueryOutput> {
        let started = Instant::now();
        let mut c = self.conn.lock().await;
        let plain = risk::as_cursor_query(sql, DbEngine::Mysql).is_some();
        if plain {
            c.query_drop(format!("SET SESSION sql_select_limit = {}", row_limit + 1))
                .await
                .map_err(|e| self.err(e))?;
        }
        let res = self.script(&mut c, sql, row_limit).await;
        if plain && !self.is_closed() {
            c.query_drop("SET SESSION sql_select_limit = DEFAULT")
                .await
                .map_err(|e| self.err(e))?;
        }
        let (mut results, origins) = res?;
        if plain {
            if let [r] = results.as_mut_slice() {
                r.source = edit::source(sql, DbEngine::Mysql, origins);
            }
        }
        let tx = self.tx(&mut c).await?;
        Ok(QueryOutput {
            results,
            notices: Vec::new(),
            elapsed_ms: started.elapsed().as_millis() as u64,
            tx,
        })
    }

    async fn cancel(&self) -> Result<()> {
        let mut c = dial(&self.opts).await.map_err(my_err)?;
        c.query_drop(format!("KILL QUERY {}", self.id))
            .await
            .map_err(my_err)?;
        let _ = c.disconnect().await;
        Ok(())
    }

    async fn close(&self) {
        // Busy with a query: stop that first, or the server keeps running it.
        if self.conn.try_lock().is_err() {
            let _ = self.cancel().await;
        }
        self.lost.store(true, Ordering::Relaxed);
    }

    fn is_closed(&self) -> bool {
        self.lost.load(Ordering::Relaxed)
    }

    async fn tx_state(&self) -> Result<TxState> {
        let mut c = self.conn.lock().await;
        self.tx(&mut c).await
    }

    async fn completions(&self) -> Result<Completions> {
        let db = self.lookup("SELECT DATABASE()", &[]).await?;
        let rows = self
            .lookup(
                &format!(
                    "SELECT table_schema, table_name, column_name FROM information_schema.columns \
                     WHERE table_schema NOT IN {SYSTEM_SCHEMAS} ORDER BY 1, 2, ordinal_position LIMIT {COMPLETION_LIMIT}"
                ),
                &[],
            )
            .await?;
        Ok(Completions::collect(
            db.first().map(|r| r[0].clone()).unwrap_or_default(),
            rows.into_iter().filter_map(|r| {
                let [s, t, c]: [String; 3] = r.try_into().ok()?;
                Some((s, t, c))
            }),
        ))
    }

    async fn definition(&self, path: &[String]) -> Result<String> {
        let [db, folder, name] = path else {
            bail!("only tables, views and functions have a CREATE statement");
        };
        let q = |s: &str| DbEngine::Mysql.quote(s);
        let full = format!("{}.{}", q(db), q(name));
        // The statement's column differs per kind of object.
        let (what, at) = match folder.as_str() {
            "views" => ("VIEW", 1),
            "functions" => {
                let kind = self
                    .lookup(
                        "SELECT routine_type FROM information_schema.routines WHERE routine_schema = ? AND routine_name = ?",
                        &[db, name],
                    )
                    .await?;
                match kind.first().map(|r| r[0].as_str()) {
                    Some("PROCEDURE") => ("PROCEDURE", 2),
                    _ => ("FUNCTION", 2),
                }
            }
            _ => ("TABLE", 1),
        };
        let rows = self
            .lookup(&format!("SHOW CREATE {what} {full}"), &[])
            .await?;
        match rows
            .first()
            .and_then(|r| r.get(at))
            .filter(|s| !s.is_empty())
        {
            Some(s) => Ok(format!("{s};")),
            None => bail!("the server doesn't let this user see the definition of {full}"),
        }
    }

    async fn explain(&self, sql: &str, analyze: bool) -> Result<Plan> {
        let sql = plan::target(sql, DbEngine::Mysql, analyze)?;
        let prefix = match (self.tree_plans, self.maria, analyze) {
            (true, _, true) => "EXPLAIN ANALYZE",
            (true, _, false) => "EXPLAIN FORMAT=TREE",
            (_, true, true) => "ANALYZE FORMAT=JSON",
            (_, _, false) => "EXPLAIN FORMAT=JSON",
            _ => bail!("measuring needs MySQL 8.0.18 or later, or MariaDB"),
        };
        let rows = self.lookup(&format!("{prefix} {sql}"), &[]).await?;
        let raw = rows
            .first()
            .and_then(|r| r.first())
            .cloned()
            .unwrap_or_default();
        if self.tree_plans {
            let p = plan::mysql_tree(raw);
            if p.nodes.is_empty() {
                bail!("the server has no plan for this statement:\n{}", p.raw);
            }
            Ok(p)
        } else {
            plan::mysql_json(raw)
        }
    }

    async fn table_info(&self, schema: &str, table: &str) -> Result<TableInfo> {
        let rows = self
            .lookup(
                "SELECT column_name, column_type, column_key, is_nullable, column_default, extra, data_type, column_default IS NULL \
                 FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position",
                &[schema, table],
            )
            .await?;
        let safe = self
            .lookup(
                "SELECT e.transactions, t.engine, t.table_type LIKE '%VIEW' FROM information_schema.tables t LEFT JOIN information_schema.engines e ON e.engine = t.engine \
                 WHERE t.table_schema = ? AND t.table_name = ?",
                &[schema, table],
            )
            .await?;
        let mut info = TableInfo::new(
            schema,
            table,
            rows.iter()
                .map(|r| {
                    let extra = r[5].to_uppercase();
                    let ty = r[6].to_lowercase();
                    TableColumn {
                        name: r[0].clone(),
                        type_name: r[1].clone(),
                        primary_key: r[2] == "PRI",
                        nullable: r[3] == "YES",
                        default: if extra.contains("AUTO_INCREMENT") {
                            Some("auto increment".into())
                        } else if r[7] == "1" || r[4] == "NULL" {
                            None
                        } else {
                            Some(r[4].clone())
                        },
                        // DEFAULT_GENERATED only means the default is an expression.
                        generated: [
                            "VIRTUAL GENERATED",
                            "STORED GENERATED",
                            "PERSISTENT GENERATED",
                        ]
                        .iter()
                        .any(|g| extra.contains(g)),
                        numeric: matches!(
                            ty.as_str(),
                            "tinyint"
                                | "smallint"
                                | "mediumint"
                                | "int"
                                | "bigint"
                                | "decimal"
                                | "float"
                                | "double"
                                | "year"
                                | "bit"
                        ),
                        binary: ty.contains("blob")
                            || ty.contains("binary")
                            || ty.contains("geometry")
                            || ty.contains("point")
                            || ty.contains("polygon")
                            || ty.contains("linestring"),
                    }
                })
                .collect(),
        );
        if let Some(r) = safe.first() {
            if r[2] == "1" {
                info.locked = Some("it is a view; edit the table behind it".into());
            } else if info.locked.is_none() && r[0] != "YES" {
                info.locked = Some(format!(
                    "{} tables have no transactions, so a failed save couldn't be undone",
                    r[1]
                ));
            }
        }
        Ok(info)
    }

    async fn style(&self) -> Result<Style> {
        let mode = self.lookup("SELECT @@SESSION.sql_mode", &[]).await?;
        Ok(Style {
            engine: DbEngine::Mysql,
            plain_backslash: mode
                .first()
                .is_some_and(|r| r[0].contains("NO_BACKSLASH_ESCAPES")),
        })
    }

    async fn execute(&self, stmts: &[String]) -> Result<Vec<u64>> {
        let mut c = self.conn.lock().await;
        // One round trip for all of them: they may cross a slow tunnel.
        let (res, _) = self.script(&mut c, &stmts.join(";\n"), 1).await?;
        Ok(res.iter().map(|r| r.rows_affected.unwrap_or(0)).collect())
    }
}
