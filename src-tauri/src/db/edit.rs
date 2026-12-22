//! Editing rows in the result grid (M6.5).
//!
//! A result can be edited when every row of it is one row of one table: a
//! plain `SELECT … FROM table` whose columns the server traced back to that
//! table, with the whole primary key among them. Changes become ordinary
//! UPDATE/INSERT/DELETE statements that the user sees first. They run in one
//! transaction, and each must touch exactly one row, or nothing is kept.

use super::lexer::{tokens, Kind};
use super::{Cell, DbEngine, DbSession, TxState};
use anyhow::{anyhow, bail, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

/// Where a result column comes from, as reported by the server.
#[derive(Clone, Debug, PartialEq)]
pub struct Origin {
    pub schema: String,
    pub table: String,
    pub column: String,
}

/// The table behind a result, with the table column behind each result column.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Source {
    pub schema: String,
    pub table: String,
    pub columns: Vec<Option<String>>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TableColumn {
    pub name: String,
    pub type_name: String,
    pub primary_key: bool,
    pub nullable: bool,
    pub default: Option<String>,
    /// Computed by the server, so it can't be set.
    pub generated: bool,
    /// Values are numbers and are written without quotes.
    pub numeric: bool,
    /// Binary data, which the grid can show but not edit.
    pub binary: bool,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TableInfo {
    pub schema: String,
    pub table: String,
    pub columns: Vec<TableColumn>,
    /// Why rows can't be edited, if they can't.
    pub locked: Option<String>,
}

impl TableInfo {
    pub fn new(schema: &str, table: &str, columns: Vec<TableColumn>) -> Self {
        let locked = if columns.is_empty() {
            Some("the table was not found, or you may not see its columns".into())
        } else if !columns.iter().any(|c| c.primary_key) {
            Some("the table has no primary key, so a row can't be told apart from others".into())
        } else {
            None
        };
        TableInfo {
            schema: schema.into(),
            table: table.into(),
            columns,
            locked,
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct KeyPart {
    pub column: String,
    pub value: Cell,
}

/// A new value as typed; `None` is NULL.
#[derive(Clone, Debug, Deserialize)]
pub struct NewValue {
    pub column: String,
    pub value: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RowEdit {
    Update {
        key: Vec<KeyPart>,
        set: Vec<NewValue>,
    },
    /// Columns that are left out get their default.
    Insert {
        set: Vec<NewValue>,
    },
    Delete {
        key: Vec<KeyPart>,
    },
}

/// The table a plain `SELECT … FROM table [WHERE …]` reads, if it is one.
fn only_table(sql: &str, engine: DbEngine) -> Option<String> {
    let toks: Vec<_> = tokens(sql, engine);
    let end = toks
        .iter()
        .rposition(|t| t.kind != Kind::Punct(b';'))
        .map_or(0, |i| i + 1);
    let toks = &toks[..end];
    let word = |i: usize| match toks.get(i) {
        Some(t) if t.kind == Kind::Word => sql[t.start..t.end].to_ascii_lowercase(),
        _ => String::new(),
    };
    if word(0) != "select" || toks.iter().any(|t| t.kind == Kind::Punct(b';')) {
        return None;
    }
    let mut from = None;
    for i in 1..toks.len() {
        match word(i).as_str() {
            "from" if from.is_none() => from = Some(i),
            // A second table, or rows that aren't table rows one to one.
            // `extract(x FROM y)` also lands here, which only turns editing off.
            "from" | "join" | "union" | "intersect" | "except" | "distinct" | "group"
            | "having" | "with" | "into" => return None,
            _ => {}
        }
    }
    let mut i = from? + 1;
    if engine == DbEngine::Postgres && word(i) == "only" {
        i += 1;
    }
    let is_name = |i: usize| {
        toks.get(i)
            .is_some_and(|t| matches!(t.kind, Kind::Word | Kind::Name))
    };
    if !is_name(i) {
        return None;
    }
    while toks.get(i + 1).is_some_and(|t| t.kind == Kind::Punct(b'.')) && is_name(i + 2) {
        i += 2;
    }
    let table = toks[i].text(sql);
    i += 1;
    let clause = |i: usize| {
        i >= toks.len()
            || matches!(
                word(i).as_str(),
                "where" | "order" | "limit" | "offset" | "fetch" | "for" | "lock"
            )
    };
    if word(i) == "as" {
        i += 1;
    }
    if !clause(i) && is_name(i) {
        i += 1; // alias
    }
    clause(i).then_some(table)
}

/// Worth asking the server where the columns come from?
pub fn plausible(sql: &str, engine: DbEngine) -> bool {
    only_table(sql, engine).is_some()
}

/// Decide whether a result can be edited, from the query and what the server
/// says about its columns.
pub fn source(sql: &str, engine: DbEngine, origins: Vec<Option<Origin>>) -> Option<Source> {
    let table = only_table(sql, engine)?;
    let first = origins.iter().flatten().next()?.clone();
    // A view reports the table under it; editing goes by what the query names.
    if !first.table.eq_ignore_ascii_case(&table) {
        return None;
    }
    let mut seen = BTreeSet::new();
    for o in origins.iter().flatten() {
        if o.schema != first.schema || o.table != first.table || !seen.insert(&o.column) {
            return None;
        }
    }
    Some(Source {
        schema: first.schema,
        table: first.table,
        columns: origins.into_iter().map(|o| o.map(|o| o.column)).collect(),
    })
}

/// How values are written for a session.
#[derive(Clone, Copy)]
pub struct Style {
    pub engine: DbEngine,
    /// MySQL's NO_BACKSLASH_ESCAPES mode, where `\` is an ordinary character.
    pub plain_backslash: bool,
}

fn is_number(s: &str) -> bool {
    let b = s.strip_prefix('-').unwrap_or(s);
    let (mantissa, exp) = b
        .split_once(['e', 'E'])
        .map_or((b, None), |(m, e)| (m, Some(e)));
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit());
    let mantissa_ok = match mantissa.split_once('.') {
        Some((a, f)) => digits(a) && digits(f),
        None => digits(mantissa),
    };
    mantissa_ok && exp.is_none_or(|e| digits(e.strip_prefix(['-', '+']).unwrap_or(e)))
}

impl Style {
    pub fn string(&self, s: &str) -> Result<String> {
        if s.contains('\0') {
            bail!("a value contains a NUL character, which can't be saved as text");
        }
        let quoted = s.replace('\'', "''");
        Ok(match self.engine {
            // E'' reads the same whatever standard_conforming_strings says.
            DbEngine::Postgres if s.contains('\\') => {
                format!("E'{}'", quoted.replace('\\', "\\\\"))
            }
            DbEngine::Mysql if !self.plain_backslash => {
                format!("'{}'", quoted.replace('\\', "\\\\"))
            }
            _ => format!("'{quoted}'"),
        })
    }

    fn value(&self, s: &str, numeric: bool) -> Result<String> {
        // Bare numbers only for number columns: MySQL compares a text column
        // with a number by converting every row, which can match the wrong one.
        if numeric && is_number(s) {
            Ok(s.to_string())
        } else {
            self.string(s)
        }
    }

    /// `column = value` for finding a row.
    fn matches(&self, col: &TableColumn, v: &Cell) -> Result<String> {
        let name = self.engine.quote(&col.name);
        let v = match v {
            Cell::Null => return Ok(format!("{name} IS NULL")),
            Cell::Bool(b) => b.to_string(),
            Cell::Int(i) if col.numeric || self.engine == DbEngine::Sqlite => i.to_string(),
            Cell::Int(i) => self.string(&i.to_string())?,
            Cell::Float(f) => f.to_string(),
            Cell::Text(s) | Cell::Json(s) => self.value(s, col.numeric)?,
            Cell::Bytes(h) => {
                let hex = h.strip_prefix("\\x").unwrap_or(h);
                if !hex.bytes().all(|c| c.is_ascii_hexdigit()) {
                    bail!("unexpected binary value in the key");
                }
                match self.engine {
                    DbEngine::Postgres => format!("'\\x{hex}'::bytea"),
                    _ => format!("X'{hex}'"),
                }
            }
        };
        Ok(format!("{name} = {v}"))
    }

    fn filter(&self, info: &TableInfo, key: &[KeyPart]) -> Result<String> {
        let pk: Vec<_> = info.columns.iter().filter(|c| c.primary_key).collect();
        if key.len() != pk.len() {
            bail!("the whole primary key is needed to find a row");
        }
        let parts = pk
            .iter()
            .map(|c| {
                let k = key
                    .iter()
                    .find(|k| k.column == c.name)
                    .ok_or_else(|| anyhow!("primary key column \"{}\" is missing", c.name))?;
                self.matches(c, &k.value)
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(parts.join(" AND "))
    }

    /// (quoted column, SQL value) for each new value.
    fn assignments(&self, info: &TableInfo, set: &[NewValue]) -> Result<Vec<(String, String)>> {
        let mut seen = BTreeSet::new();
        set.iter()
            .map(|n| {
                let c = info
                    .columns
                    .iter()
                    .find(|c| c.name == n.column)
                    .ok_or_else(|| anyhow!("column \"{}\" doesn't exist", n.column))?;
                if c.generated {
                    bail!("\"{}\" is computed by the server", c.name);
                }
                if c.binary {
                    bail!(
                        "\"{}\" holds binary data, which can't be edited here",
                        c.name
                    );
                }
                if !seen.insert(&n.column) {
                    bail!("\"{}\" is set twice", c.name);
                }
                let v = match &n.value {
                    None => "NULL".to_string(),
                    Some(s) => self.value(s, c.numeric)?,
                };
                Ok((self.engine.quote(&c.name), v))
            })
            .collect()
    }

    /// The statements for a set of edits: deletes first, so that a new row
    /// can take a removed one's place.
    pub fn statements(&self, info: &TableInfo, edits: &[RowEdit]) -> Result<Vec<String>> {
        if let Some(why) = &info.locked {
            bail!("these rows can't be edited: {why}");
        }
        let table = format!(
            "{}.{}",
            self.engine.quote(&info.schema),
            self.engine.quote(&info.table)
        );
        let (mut del, mut upd, mut ins) = (Vec::new(), Vec::new(), Vec::new());
        for e in edits {
            match e {
                RowEdit::Delete { key } => del.push(format!(
                    "DELETE FROM {table} WHERE {}",
                    self.filter(info, key)?
                )),
                RowEdit::Update { key, set } => {
                    if set.is_empty() {
                        continue;
                    }
                    let a = self.assignments(info, set)?;
                    let a: Vec<_> = a.iter().map(|(c, v)| format!("{c} = {v}")).collect();
                    upd.push(format!(
                        "UPDATE {table} SET {} WHERE {}",
                        a.join(", "),
                        self.filter(info, key)?
                    ));
                }
                RowEdit::Insert { set } => {
                    let a = self.assignments(info, set)?;
                    ins.push(if !a.is_empty() {
                        let (c, v): (Vec<_>, Vec<_>) = a.into_iter().unzip();
                        format!(
                            "INSERT INTO {table} ({}) VALUES ({})",
                            c.join(", "),
                            v.join(", ")
                        )
                    } else if self.engine == DbEngine::Mysql {
                        format!("INSERT INTO {table} () VALUES ()")
                    } else {
                        format!("INSERT INTO {table} DEFAULT VALUES")
                    });
                }
            }
        }
        del.append(&mut upd);
        del.append(&mut ins);
        Ok(del)
    }
}

/// Run the statements so that all of them happen or none do. Inside the
/// user's own transaction they are left for the user to commit.
pub async fn apply(s: &dyn DbSession, stmts: &[String]) -> Result<()> {
    let own = match s.tx_state().await? {
        TxState::Failed => bail!("the open transaction failed; roll it back first"),
        TxState::Idle => true,
        TxState::Open => false,
    };
    let (begin, undo, keep): (&str, &[&str], &str) = if own {
        ("BEGIN", &["ROLLBACK"], "COMMIT")
    } else {
        (
            "SAVEPOINT shellport_edit",
            &[
                "ROLLBACK TO SAVEPOINT shellport_edit",
                "RELEASE SAVEPOINT shellport_edit",
            ],
            "RELEASE SAVEPOINT shellport_edit",
        )
    };
    s.execute(&[begin.to_string()]).await?;
    let res = async {
        let counts = s.execute(stmts).await?;
        for (sql, n) in stmts.iter().zip(&counts) {
            if *n != 1 {
                bail!(
                    "{}, so nothing was saved. The row may have been changed or removed since you loaded it; run the query again.\n{sql}",
                    if *n == 0 { "a statement matched no row".into() } else { format!("a statement matched {n} rows") }
                );
            }
        }
        if counts.len() != stmts.len() {
            bail!("the server didn't confirm every statement, so nothing was saved");
        }
        // Deferred constraints are checked here.
        s.execute(&[keep.to_string()]).await.map(|_| ())
    }
    .await;
    if res.is_err() {
        for u in undo {
            let _ = s.execute(&[u.to_string()]).await;
        }
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    fn o(t: &str, c: &str) -> Option<Origin> {
        Some(Origin {
            schema: "s".into(),
            table: t.into(),
            column: c.into(),
        })
    }

    #[test]
    fn only_plain_single_table_queries_are_editable() {
        let pg = DbEngine::Postgres;
        for (sql, t) in [
            ("SELECT * FROM shop.orders LIMIT 100;", "orders"),
            (
                "select id, upper(name) from \"Odd\"\"T\" as x where id in (1,2) order by 1",
                "Odd\"T",
            ),
            ("SELECT * FROM ONLY t FOR UPDATE", "t"),
            ("SELECT * FROM t a -- c", "t"),
        ] {
            assert_eq!(only_table(sql, pg).as_deref(), Some(t), "{sql}");
        }
        for sql in [
            "SELECT * FROM a, b",
            "SELECT * FROM a x, a y",
            "SELECT * FROM a JOIN b USING (id)",
            "SELECT * FROM a NATURAL JOIN b",
            "SELECT DISTINCT * FROM a",
            "SELECT a FROM a GROUP BY a",
            "SELECT * FROM a UNION ALL SELECT * FROM a",
            "SELECT * FROM (SELECT 1) x",
            "SELECT * FROM a WHERE id IN (SELECT id FROM b)",
            "WITH a AS (SELECT 1) SELECT * FROM a",
            "SELECT * FROM generate_series(1, 2)",
            "SELECT 1",
            "SELECT * FROM a; SELECT * FROM b",
            "UPDATE a SET b = 1",
        ] {
            assert_eq!(only_table(sql, pg), None, "{sql}");
        }
    }

    #[test]
    fn source_needs_matching_origins() {
        let q = "SELECT * FROM t";
        let e = DbEngine::Mysql;
        let s = source(q, e, vec![o("t", "id"), None, o("t", "b")]).unwrap();
        assert_eq!(s.columns, vec![Some("id".into()), None, Some("b".into())]);
        assert!(
            source("SELECT * FROM v", e, vec![o("t", "id")]).is_none(),
            "view"
        );
        assert!(
            source(q, e, vec![o("t", "id"), o("t", "id")]).is_none(),
            "twice"
        );
        assert!(source(q, e, vec![None]).is_none());
    }

    fn info() -> TableInfo {
        let c = |name: &str, numeric, primary_key| TableColumn {
            name: name.into(),
            type_name: String::new(),
            primary_key,
            nullable: true,
            default: None,
            generated: name == "gen",
            numeric,
            binary: name == "bin",
        };
        TableInfo::new(
            "s",
            "t",
            vec![
                c("id", true, true),
                c("n", true, false),
                c("txt", false, false),
                c("gen", false, false),
                c("bin", false, false),
            ],
        )
    }

    fn style(engine: DbEngine) -> Style {
        Style {
            engine,
            plain_backslash: false,
        }
    }

    fn set(column: &str, v: Option<&str>) -> NewValue {
        NewValue {
            column: column.into(),
            value: v.map(Into::into),
        }
    }

    fn key(v: Cell) -> Vec<KeyPart> {
        vec![KeyPart {
            column: "id".into(),
            value: v,
        }]
    }

    #[test]
    fn statements_quote_and_order() {
        let edits = [
            RowEdit::Insert {
                set: vec![set("txt", Some("x"))],
            },
            RowEdit::Insert { set: vec![] },
            RowEdit::Update {
                key: key(Cell::Int(1)),
                set: vec![
                    set("n", Some("2.5")),
                    set("txt", Some("it's \\ 5")),
                    set("n", None),
                ][..2]
                    .to_vec(),
            },
            RowEdit::Update {
                key: key(Cell::Int(1)),
                set: vec![],
            },
            RowEdit::Delete {
                key: key(Cell::Text("9007199254740993".into())),
            },
        ];
        assert_eq!(
            style(DbEngine::Postgres)
                .statements(&info(), &edits)
                .unwrap(),
            [
                r#"DELETE FROM "s"."t" WHERE "id" = 9007199254740993"#,
                r#"UPDATE "s"."t" SET "n" = 2.5, "txt" = E'it''s \\ 5' WHERE "id" = 1"#,
                r#"INSERT INTO "s"."t" ("txt") VALUES ('x')"#,
                r#"INSERT INTO "s"."t" DEFAULT VALUES"#,
            ]
        );
        let my = style(DbEngine::Mysql).statements(&info(), &edits).unwrap();
        assert_eq!(
            my[1],
            r"UPDATE `s`.`t` SET `n` = 2.5, `txt` = 'it''s \\ 5' WHERE `id` = 1"
        );
        assert_eq!(my[3], "INSERT INTO `s`.`t` () VALUES ()");
        let lite = style(DbEngine::Sqlite).statements(&info(), &edits).unwrap();
        assert!(lite[1].contains(r"'it''s \ 5'"), "{}", lite[1]);
    }

    #[test]
    fn values_cannot_break_out() {
        for e in DbEngine::ALL {
            for evil in [
                "'; DROP TABLE t; --",
                r"\'; DROP TABLE t; -- ",
                r"\",
                "1; DROP TABLE t",
                "1 OR 1=1",
            ] {
                let sql = style(*e)
                    .statements(
                        &info(),
                        &[RowEdit::Update {
                            key: key(Cell::Text(evil.into())),
                            set: vec![set("n", Some(evil)), set("txt", Some(evil))],
                        }],
                    )
                    .unwrap()
                    .remove(0);
                let all = &super::super::risk::split(&sql, *e);
                assert_eq!(all.len(), 1, "{e:?}: {sql}");
                assert!(
                    !all[0].all.iter().any(|w| w == "drop" || w == "or"),
                    "{e:?}: {sql}"
                );
            }
        }
    }

    #[test]
    fn unsafe_edits_are_refused() {
        let s = style(DbEngine::Postgres);
        let mut i = info();
        assert!(s
            .statements(&i, &[RowEdit::Delete { key: vec![] }])
            .is_err());
        assert!(s
            .statements(
                &i,
                &[RowEdit::Insert {
                    set: vec![set("gen", None)]
                }]
            )
            .is_err());
        assert!(s
            .statements(
                &i,
                &[RowEdit::Insert {
                    set: vec![set("bin", Some("x"))]
                }]
            )
            .is_err());
        assert!(s
            .statements(
                &i,
                &[RowEdit::Insert {
                    set: vec![set("txt", Some("a\0b"))]
                }]
            )
            .is_err());
        assert!(s
            .statements(
                &i,
                &[RowEdit::Insert {
                    set: vec![set("nope", None)]
                }]
            )
            .is_err());
        i.columns[0].primary_key = false;
        let i = TableInfo::new("s", "t", i.columns);
        assert!(s
            .statements(&i, &[RowEdit::Insert { set: vec![] }])
            .is_err());
    }

    #[test]
    fn number_forms() {
        for n in ["0", "-1", "1.5", "2e10", "-1.5E-3"] {
            assert!(is_number(n), "{n}");
        }
        for n in ["", "-", "1.", ".5", "0x1F", "1e", "NaN", "1 ", "--1", "1;2"] {
            assert!(!is_number(n), "{n}");
        }
    }
}
