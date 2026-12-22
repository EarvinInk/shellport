//! The same checks against real servers; `dev/live-db-test.sh` runs them.
//! Each engine gets the same small schema, written its own way.

use super::edit::{apply, KeyPart, NewValue, RowEdit};
use super::*;
use std::time::{Duration, Instant};

fn params(engine: DbEngine, port: u16, read_only: bool) -> ConnectParams {
    ConnectParams {
        host: "127.0.0.1".into(),
        connect_host: "127.0.0.1".into(),
        connect_port: port,
        database: "shellport".into(),
        username: "shellport".into(),
        password: Some("shellport-test".to_string().into()),
        ssl_mode: SslMode::Prefer,
        options: Default::default(),
        read_only,
        temp: (engine == DbEngine::Sqlite).then(|| unreachable!()),
    }
}

async fn wait_for(engine: DbEngine, port: u16) -> Arc<dyn DbSession> {
    let t = Instant::now();
    loop {
        match registry::driver(engine)
            .connect(params(engine, port, false))
            .await
        {
            Ok(s) => return s,
            Err(e) if t.elapsed() > Duration::from_secs(90) => panic!("{e:#}"),
            Err(_) => tokio::time::sleep(Duration::from_millis(500)).await,
        }
    }
}

async fn one(s: &dyn DbSession, sql: &str) -> Cell {
    s.query(sql, 10)
        .await
        .unwrap_or_else(|e| panic!("{sql}: {e:#}"))
        .results[0]
        .rows[0][0]
        .clone()
}

const NASTY: &str = "it's \\ \"5\" `x` ; -- é 😀\nline 2 \\' $$";

async fn check(engine: DbEngine, port: u16) {
    let s = wait_for(engine, port).await;
    let s = s.as_ref();
    let pg = engine == DbEngine::Postgres;
    println!("== {}", s.server_version());
    let schema = if pg { "public" } else { "shellport" };
    s.query(
        "DROP VIEW IF EXISTS edit_v; DROP TABLE IF EXISTS edit_t; DROP TABLE IF EXISTS edit_n",
        1,
    )
    .await
    .unwrap();
    let ddl = if pg {
        "CREATE TABLE edit_t (id bigserial PRIMARY KEY, name varchar(80) NOT NULL DEFAULT 'none', qty numeric(10,2), ok boolean, meta jsonb, raw bytea, up text GENERATED ALWAYS AS (upper(name)) STORED);
         COMMENT ON COLUMN edit_t.name IS 'it''s';"
    } else {
        "CREATE TABLE edit_t (id bigint PRIMARY KEY AUTO_INCREMENT, name varchar(80) NOT NULL DEFAULT 'none', qty decimal(10,2), ok tinyint(1), meta json, raw varbinary(20), up varchar(80) GENERATED ALWAYS AS (upper(name)) STORED);"
    };
    let raw = if pg { r"'\x00ff'" } else { "X'00ff'" };
    s.query(
        &format!("{ddl} CREATE INDEX edit_i ON edit_t (qty); CREATE TABLE edit_n (a int); CREATE VIEW edit_v AS SELECT * FROM edit_t;
          INSERT INTO edit_t (id, name, qty, meta, raw) VALUES (1, 'a', 1.5, '{{\"a\": 1}}', {raw}), (2, 'b', NULL, NULL, NULL), (9007199254740992, 'low', 1, NULL, NULL), (9007199254740993, 'big', 2, NULL, NULL)"),
        1,
    ).await.unwrap();

    // Results: types, exact big ids, and where rows come from.
    let out = s
        .query("SELECT * FROM edit_t ORDER BY id", 100)
        .await
        .unwrap();
    let r = &out.results[0];
    assert_eq!(r.rows[0][0], Cell::Int(1));
    assert_eq!(r.rows[0][2], Cell::Text("1.50".into()));
    assert_eq!(r.rows[0][5], Cell::Bytes("\\x00ff".into()));
    assert_eq!(r.rows[3][0], Cell::Text("9007199254740993".into()));
    assert!(r.rows[1][4] == Cell::Null);
    let src = r.source.clone().expect("editable");
    assert_eq!(
        (src.schema.as_str(), src.table.as_str()),
        (schema, "edit_t")
    );
    let renamed = s
        .query(
            "SELECT id AS x, name AS id, qty + 1 FROM edit_t t WHERE id = 1",
            5,
        )
        .await
        .unwrap();
    assert_eq!(
        renamed.results[0].source.as_ref().unwrap().columns,
        [Some("id".into()), Some("name".into()), None]
    );
    for q in [
        "SELECT a.* FROM edit_t a JOIN edit_t b ON a.id = b.id",
        "SELECT count(*) FROM edit_t",
        "SELECT 1",
    ] {
        assert!(
            s.query(q, 5).await.unwrap().results[0].source.is_none(),
            "{q}"
        );
    }

    // MariaDB reports a view as a table, so it must be locked instead.
    let v = s.query("SELECT * FROM edit_v", 5).await.unwrap();
    if let Some(src) = &v.results[0].source {
        let info = s.table_info(&src.schema, &src.table).await.unwrap();
        assert!(info.locked.unwrap().contains("view"));
    }

    // The row limit stops the server, also for a big result.
    let big = if pg {
        "SELECT * FROM generate_series(1, 3000000)"
    } else {
        "SELECT a.column_name FROM information_schema.columns a JOIN information_schema.columns b ON 1 = 1"
    };
    let t = Instant::now();
    let out = s.query(big, 100).await.unwrap();
    assert!(out.results[0].truncated && out.results[0].rows.len() == 100);
    assert!(t.elapsed() < Duration::from_secs(5), "{:?}", t.elapsed());
    // Several statements, each with its own result.
    let out = s
        .query(
            "SELECT 1; UPDATE edit_t SET ok = NULL WHERE id < 3; SELECT 2, 3",
            5,
        )
        .await
        .unwrap();
    let shape: Vec<_> = out
        .results
        .iter()
        .map(|r| (r.columns.len(), r.rows_affected))
        .collect();
    assert_eq!(shape, [(1, Some(1)), (0, Some(2)), (2, Some(1))]);
    let e = s.query("SELECT 1; SELEKT 2", 5).await.unwrap_err();
    assert!(e.to_string().to_lowercase().contains("syntax"), "{e}");

    let e = s
        .query(
            "UPDATE edit_t SET ok = NULL WHERE id < 3; SELECT * FROM no_such_t",
            5,
        )
        .await
        .unwrap_err();
    assert!(e.to_string().contains("no_such_t"), "{e}");

    // Editing: tricky text survives, and only the intended row changes.
    let info = s.table_info(schema, "edit_t").await.unwrap();
    assert_eq!(info.locked, None);
    assert_eq!(info.columns.iter().filter(|c| c.primary_key).count(), 1);
    assert!(info.columns.iter().any(|c| c.name == "up" && c.generated));
    assert!(info.columns.iter().any(|c| c.name == "raw" && c.binary));
    assert!(s
        .table_info(schema, "edit_n")
        .await
        .unwrap()
        .locked
        .is_some());
    let key = |v: Cell| {
        vec![KeyPart {
            column: "id".into(),
            value: v,
        }]
    };
    let set = |v: &[(&str, Option<&str>)]| -> Vec<NewValue> {
        v.iter()
            .map(|(c, v)| NewValue {
                column: c.to_string(),
                value: v.map(Into::into),
            })
            .collect()
    };
    let style = s.style().await.unwrap();
    let truth = if pg { "true" } else { "1" };
    let stmts = style
        .statements(
            &info,
            &[
                RowEdit::Update {
                    key: key(Cell::Int(1)),
                    set: set(&[("name", Some(NASTY)), ("qty", None), ("ok", Some(truth))]),
                },
                RowEdit::Update {
                    key: key(Cell::Text("9007199254740993".into())),
                    set: set(&[("name", Some("bigger")), ("meta", Some(r#"{"b": "x\ny"}"#))]),
                },
                RowEdit::Delete {
                    key: key(Cell::Int(2)),
                },
                RowEdit::Insert {
                    set: set(&[("id", Some("2")), ("name", Some("again"))]),
                },
                // Same value as before: still one matched row.
                RowEdit::Update {
                    key: key(Cell::Int(9007199254740992)),
                    set: set(&[("name", Some("low"))]),
                },
            ],
        )
        .unwrap();
    apply(s, &stmts)
        .await
        .unwrap_or_else(|e| panic!("{e:#}\n{}", stmts.join("\n")));
    assert_eq!(
        one(s, "SELECT name FROM edit_t WHERE id = 1").await,
        Cell::Text(NASTY.into())
    );
    assert_eq!(
        one(s, "SELECT name FROM edit_t WHERE id = 9007199254740993").await,
        Cell::Text("bigger".into())
    );
    assert_eq!(
        one(s, "SELECT name FROM edit_t WHERE id = 9007199254740992").await,
        Cell::Text("low".into())
    );
    assert_eq!(
        one(s, "SELECT name FROM edit_t WHERE id = 2").await,
        Cell::Text("again".into())
    );
    let empty = style
        .statements(&info, &[RowEdit::Insert { set: vec![] }])
        .unwrap();
    if pg {
        // The sequence hasn't reached the ids set by hand yet.
        s.query("SELECT setval('edit_t_id_seq', 9007199254740993)", 1)
            .await
            .unwrap();
    }
    apply(s, &empty).await.unwrap();
    assert_eq!(
        one(s, "SELECT count(*) FROM edit_t WHERE name = 'none'").await,
        Cell::Int(1)
    );
    // All or nothing, alone and inside the user's transaction.
    for (bad, why) in [
        (
            vec![stmts[1].clone(), "DELETE FROM edit_t WHERE id = 77".into()],
            "matched no row",
        ),
        (
            vec![
                "UPDATE edit_t SET name = 'lost' WHERE id = 1".into(),
                "INSERT INTO edit_t (id) VALUES (1)".into(),
            ],
            "uplicate",
        ),
        (vec!["UPDATE edit_t SET name = 'lost'".into()], "rows"),
    ] {
        let e = apply(s, &bad).await.unwrap_err().to_string();
        assert!(e.contains(why), "{e}");
        assert_eq!(s.tx_state().await.unwrap(), TxState::Idle);
        s.query("BEGIN; UPDATE edit_t SET name = 'mine' WHERE id = 2", 1)
            .await
            .unwrap();
        assert!(apply(s, &bad).await.is_err());
        assert_eq!(s.tx_state().await.unwrap(), TxState::Open, "{why}");
        assert_eq!(
            one(s, "SELECT name FROM edit_t WHERE id = 2").await,
            Cell::Text("mine".into())
        );
        s.query("ROLLBACK", 1).await.unwrap();
        assert_eq!(
            one(s, "SELECT name FROM edit_t WHERE id = 1").await,
            Cell::Text(NASTY.into())
        );
    }

    // Names, definitions (which must run as they are), and plans.
    let c = s.completions().await.unwrap();
    assert_eq!(c.default_schema, schema);
    let t = c.tables.iter().find(|t| t.name == "edit_t").unwrap();
    assert_eq!(t.columns[..2], ["id".to_string(), "name".to_string()]);
    let tables = s.children(&[schema.into(), "tables".into()]).await.unwrap();
    let t = tables.iter().find(|n| n.name == "edit_t").unwrap();
    assert!(s.children(&t.path).await.unwrap()[0]
        .detail
        .as_deref()
        .unwrap()
        .contains("PK"));
    assert!(s
        .query(t.preview_sql.as_deref().unwrap(), 5)
        .await
        .unwrap()
        .results[0]
        .source
        .is_some());
    let ddl = s.definition(&t.path).await.unwrap();
    println!("{ddl}\n");
    let view = s
        .definition(&[schema.into(), "views".into(), "edit_v".into()])
        .await
        .unwrap();
    assert!(view.starts_with("CREATE"), "{view}");
    s.query("DROP VIEW edit_v; DROP TABLE edit_t", 1)
        .await
        .unwrap();
    s.query(&ddl, 1)
        .await
        .unwrap_or_else(|e| panic!("{e:#}\n{ddl}"));
    s.query(&view, 1)
        .await
        .unwrap_or_else(|e| panic!("{e:#}\n{view}"));
    assert_eq!(s.definition(&t.path).await.unwrap(), ddl, "round trip");
    s.query(
        "INSERT INTO edit_t (name, qty) VALUES ('p', 1), ('q', 2), ('r', 3)",
        1,
    )
    .await
    .unwrap();
    let q = "SELECT a.name, count(*) FROM edit_t a JOIN edit_t b ON a.id = b.id WHERE a.name <> 'x' GROUP BY a.name ORDER BY 2 -- c";
    for analyze in [false, true] {
        let p = s
            .explain(q, analyze)
            .await
            .unwrap_or_else(|e| panic!("{e:#}"));
        fn show(n: &plan::PlanNode, d: usize) -> usize {
            println!(
                "{}{} [{:?}] rows {:?}/{:?} cost {:?} ms {:?} share {:.2?}",
                "  ".repeat(d),
                n.title,
                n.detail,
                n.rows_estimated,
                n.rows_actual,
                n.cost,
                n.time_ms,
                n.share
            );
            1 + n.children.iter().map(|c| show(c, d + 1)).sum::<usize>()
        }
        println!(
            "-- {} by {}",
            if analyze { "measured" } else { "estimated" },
            p.basis
        );
        let steps: usize = p.nodes.iter().map(|n| show(n, 0)).sum();
        assert!(steps >= 4, "{}", p.raw);
        assert!(p.basis == "time" || !analyze, "{}", p.raw);
    }
    assert!(s.explain("DELETE FROM edit_t", true).await.is_err());
    s.explain("DELETE FROM edit_t WHERE id = 1", false)
        .await
        .unwrap_or_else(|e| panic!("{e:#}"));
    assert_eq!(one(s, "SELECT count(*) FROM edit_t").await, Cell::Int(3));
    assert_eq!(s.tx_state().await.unwrap(), TxState::Idle);

    // Cancel, then the session still works; read-only refuses writes.
    let s2 = registry::driver(engine)
        .connect(params(engine, port, false))
        .await
        .unwrap();
    let s3 = s2.clone();
    let slow = tokio::spawn(async move {
        s3.query(
            if pg {
                "SELECT pg_sleep(30)"
            } else {
                "SELECT sleep(30), a.id FROM edit_t a"
            },
            5,
        )
        .await
    });
    tokio::time::sleep(Duration::from_millis(400)).await;
    let t = Instant::now();
    s2.cancel().await.unwrap();
    let _ = slow.await.unwrap();
    assert!(t.elapsed() < Duration::from_secs(5), "cancel didn't work");
    assert_eq!(one(s2.as_ref(), "SELECT 5").await, Cell::Int(5));
    s2.close().await;
    let ro = registry::driver(engine)
        .connect(params(engine, port, true))
        .await
        .unwrap();
    for w in [
        "DELETE FROM edit_t WHERE id = 1",
        "CREATE TABLE ro_t (a int)",
    ] {
        let e = ro.query(w, 1).await.unwrap_err().to_string().to_lowercase();
        assert!(e.contains("read-only") || e.contains("read only"), "{e}");
    }
    assert!(ro.query("SELECT * FROM edit_t", 1).await.is_ok());
    // Wrong password: a clear error, not a hang.
    let mut p = params(engine, port, false);
    p.password = Some("nope".to_string().into());
    let e = registry::driver(engine)
        .connect(p)
        .await
        .err()
        .unwrap()
        .to_string();
    assert!(e.contains("denied") || e.contains("password"), "{e}");
    // The test server's certificate is self-signed (or it has none).
    let mut p = params(engine, port, false);
    p.ssl_mode = SslMode::VerifyFull;
    println!(
        "verify-full: {}\n",
        registry::driver(engine).connect(p).await.err().unwrap()
    );
    s.query("DROP VIEW edit_v; DROP TABLE edit_t; DROP TABLE edit_n", 1)
        .await
        .unwrap();
}

#[tokio::test]
#[ignore]
async fn live_db_postgres() {
    check(DbEngine::Postgres, 55432).await;
}

#[tokio::test]
#[ignore]
async fn live_db_mysql() {
    check(DbEngine::Mysql, 53306).await;
}

#[tokio::test]
#[ignore]
async fn live_db_mariadb() {
    check(DbEngine::Mysql, 53307).await;
}
