//! A small SQL scanner used for safety checks: splits a script into
//! statements and spots the ones that change or destroy data.
//!
//! It is not a parser. It understands each engine's quoting and comments (see
//! `lexer.rs`) and parentheses well enough to find the top-level
//! keywords of each statement, which is all the checks need. It errs on the
//! side of warning: an unusual statement may be flagged, a plain one never
//! slips through as "read-only" when it writes.

use super::lexer::{tokens, Kind};
use super::DbEngine;
use serde::Serialize;

/// One statement of a script.
#[derive(Debug, Clone, PartialEq)]
pub struct Statement {
    /// The statement text, trimmed, without the trailing `;`.
    pub text: String,
    /// Bare words outside parentheses, lowercased, in order.
    pub top: Vec<String>,
    /// Bare words at any depth, lowercased.
    pub all: Vec<String>,
}

/// Split a script into statements.
pub fn split(sql: &str, engine: DbEngine) -> Vec<Statement> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut depth = 0i32;
    let mut top = Vec::new();
    let mut all: Vec<String> = Vec::new();
    let mut push = |from: usize, to: usize, top: &mut Vec<String>, all: &mut Vec<String>| {
        if all.is_empty() {
            top.clear();
        } else {
            out.push(Statement {
                text: sql[from..to].trim().to_string(),
                top: std::mem::take(top),
                all: std::mem::take(all),
            });
        }
    };
    for t in tokens(sql, engine) {
        match t.kind {
            Kind::Punct(b'(') => depth += 1,
            Kind::Punct(b')') => depth = (depth - 1).max(0),
            Kind::Punct(b';') => {
                push(start, t.start, &mut top, &mut all);
                start = t.end;
                depth = 0;
            }
            Kind::Word => {
                let w = sql[t.start..t.end].to_ascii_lowercase();
                if depth == 0 {
                    top.push(w.clone());
                }
                all.push(w);
            }
            _ => {}
        }
    }
    push(start, sql.len(), &mut top, &mut all);
    out
}

/// Why a statement needs a second look.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Risk {
    /// The statement (shortened for display).
    pub statement: String,
    pub reason: String,
}

/// The verb that decides what a statement does: the first word, or for
/// `WITH …` the first top-level verb after the CTEs.
fn verb(s: &Statement) -> &str {
    let first = s.top.first().map(String::as_str).unwrap_or("");
    if first == "with" {
        if let Some(v) = s.top.iter().find(|w| {
            matches!(
                w.as_str(),
                "select" | "insert" | "update" | "delete" | "merge" | "values" | "table"
            )
        }) {
            return v;
        }
    }
    // EXPLAIN ANALYZE (and MariaDB's ANALYZE <statement>) runs the statement.
    // MySQL also spells EXPLAIN as DESCRIBE or DESC.
    let explain = matches!(first, "explain" | "describe" | "desc");
    if explain && !s.all.iter().any(|w| w == "analyze" || w == "analyse") {
        return "explain";
    }
    if explain || first == "analyze" {
        return s
            .top
            .iter()
            .find(|w| {
                matches!(
                    w.as_str(),
                    "select" | "insert" | "update" | "delete" | "merge" | "replace"
                )
            })
            .map(String::as_str)
            .unwrap_or(if explain { "explain" } else { first });
    }
    first
}

fn shorten(s: &str) -> String {
    let one_line = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if one_line.chars().count() > 160 {
        format!("{}…", one_line.chars().take(160).collect::<String>())
    } else {
        one_line
    }
}

/// Statements that change or destroy a lot of data at once.
pub fn classify(sql: &str, engine: DbEngine) -> Vec<Risk> {
    let mut risks = Vec::new();
    for s in split(sql, engine) {
        let has_where = s.top.iter().any(|w| w == "where");
        let reason = match verb(&s) {
            "update" if !has_where => Some("UPDATE without WHERE changes every row".to_string()),
            "delete" if !has_where => Some("DELETE without WHERE removes every row".to_string()),
            "truncate" => Some("TRUNCATE removes every row".to_string()),
            "drop" => {
                let what = s.top.get(1).map(String::as_str).unwrap_or("object");
                Some(format!("DROP {} cannot be undone", what.to_uppercase()))
            }
            "alter" if s.top.iter().skip(1).any(|w| w == "drop") => {
                Some("ALTER … DROP removes part of an object".to_string())
            }
            _ => None,
        };
        if let Some(reason) = reason {
            risks.push(Risk {
                statement: shorten(&s.text),
                reason,
            });
        }
    }
    risks
}

/// True when every statement only reads (used for read-only connections that
/// the server cannot enforce, e.g. behind a transaction-mode pooler).
pub fn is_read_only(sql: &str, engine: DbEngine) -> bool {
    split(sql, engine).iter().all(|s| {
        let writes_anywhere = s.all.iter().any(|w| {
            matches!(
                w.as_str(),
                "insert" | "update" | "delete" | "merge" | "truncate" | "copy"
            )
        });
        match verb(s) {
            "select" => !writes_anywhere && !s.top.iter().any(|w| w == "into"),
            "values" | "table" | "show" | "explain" | "fetch" => !writes_anywhere,
            "begin" | "start" | "commit" | "end" | "rollback" | "abort" | "close" => true,
            _ => false,
        }
    })
}

/// A single plain query whose rows can be read through a cursor.
pub fn as_cursor_query(sql: &str, engine: DbEngine) -> Option<String> {
    let stmts = split(sql, engine);
    let [s] = stmts.as_slice() else { return None };
    let verb = verb(s);
    let writes = s
        .all
        .iter()
        .any(|w| matches!(w.as_str(), "insert" | "update" | "delete" | "merge"));
    let plain = matches!(verb, "select" | "values" | "table")
        && !writes
        && !s.top.iter().any(|w| w == "into" || w == "for");
    plain.then(|| s.text.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn split(sql: &str) -> Vec<Statement> {
        super::split(sql, DbEngine::Postgres)
    }
    fn classify(sql: &str) -> Vec<Risk> {
        super::classify(sql, DbEngine::Postgres)
    }
    fn is_read_only(sql: &str) -> bool {
        super::is_read_only(sql, DbEngine::Postgres)
    }
    fn as_cursor_query(sql: &str) -> Option<String> {
        super::as_cursor_query(sql, DbEngine::Postgres)
    }

    #[test]
    fn mysql_and_sqlite_statements() {
        let my = |s: &str| super::classify(s, DbEngine::Mysql).len();
        assert_eq!(my(r"SELECT 'it\'s; DROP TABLE t'"), 0);
        assert_eq!(my("/*!50000 DROP TABLE t */"), 1);
        assert_eq!(my("ANALYZE FORMAT=JSON DELETE FROM t"), 1);
        assert_eq!(my("EXPLAIN ANALYZE UPDATE t SET a = 1"), 1);
        assert_eq!(my("DELETE FROM `where`"), 1, "a quoted name is no WHERE");
        assert_eq!(my("ANALYZE TABLE t"), 0);
        assert_eq!(
            super::classify("DELETE FROM [where]", DbEngine::Sqlite).len(),
            1
        );
        assert!(!is_read_only("EXPLAIN (ANALYZE) DELETE FROM t"));
    }

    #[test]
    fn splits_respecting_quotes_and_comments() {
        let s =
            split("SELECT ';' AS a; -- c;\nSELECT $f$ ; $f$, \"x;y\" /* ; /* nested ; */ */ ; ;");
        assert_eq!(s.len(), 2);
        assert_eq!(s[0].text, "SELECT ';' AS a");
        assert_eq!(s[1].top, vec!["select"]);
    }

    #[test]
    fn flags_dangerous_statements() {
        let r = classify("update users set active = false; delete from logs; truncate t; drop table x; alter table y drop column z");
        let reasons: Vec<_> = r.iter().map(|x| x.reason.as_str()).collect();
        assert_eq!(r.len(), 5, "{reasons:?}");
        assert!(reasons[3].contains("DROP TABLE"));
    }

    #[test]
    fn where_inside_subquery_does_not_count() {
        assert_eq!(
            classify("UPDATE t SET a = (SELECT 1 FROM u WHERE u.id = 2)").len(),
            1
        );
        assert!(classify("UPDATE t SET a = 1 WHERE id = 2").is_empty());
        assert!(classify("DELETE FROM t WHERE id IN (SELECT id FROM u)").is_empty());
        assert!(classify("SELECT 'delete from x'").is_empty());
    }

    #[test]
    fn with_clause_uses_main_verb() {
        assert_eq!(
            classify("WITH old AS (SELECT id FROM t) DELETE FROM t").len(),
            1
        );
        assert!(classify("WITH x AS (SELECT 1) SELECT * FROM x").is_empty());
    }

    #[test]
    fn read_only_detection() {
        assert!(is_read_only("SELECT 1; SHOW work_mem; EXPLAIN SELECT 1"));
        assert!(!is_read_only("SELECT 1; UPDATE t SET a = 1 WHERE b"));
        assert!(!is_read_only(
            "WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d"
        ));
        assert!(!is_read_only("SELECT * INTO new_t FROM t"));
        assert!(!is_read_only("EXPLAIN ANALYZE DELETE FROM t"));
        assert!(!is_read_only("CREATE TABLE t (a int)"));
    }

    #[test]
    fn cursor_queries() {
        assert_eq!(
            as_cursor_query("SELECT * FROM t;  ").as_deref(),
            Some("SELECT * FROM t")
        );
        assert!(as_cursor_query("SELECT 1; SELECT 2").is_none());
        assert!(as_cursor_query("SELECT * FROM t FOR UPDATE").is_none());
        assert!(as_cursor_query("WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d").is_none());
        assert!(as_cursor_query("SHOW work_mem").is_none());
    }

    #[test]
    fn dollar_params_are_not_quotes() {
        assert_eq!(split("SELECT $1; SELECT 2").len(), 2);
    }
}
