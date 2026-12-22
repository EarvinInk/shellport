//! Query plans (M6.4): one tree shape for every engine, with each step's
//! share of the total so the slowest ones stand out.

use super::lexer::tokens;
use super::DbEngine;
use anyhow::{anyhow, bail, Result};
use serde::Serialize;
use serde_json::{Map, Value};

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlanNode {
    /// What the step does, e.g. "Seq Scan on orders".
    pub title: String,
    /// The condition or key that matters most.
    pub detail: Option<String>,
    pub rows_estimated: Option<f64>,
    /// Rows this step really returned, over all its loops.
    pub rows_actual: Option<f64>,
    pub loops: Option<f64>,
    /// Estimated cost including the steps below.
    pub cost: Option<f64>,
    /// Measured time including the steps below, over all loops.
    pub time_ms: Option<f64>,
    /// This step's own part of the whole plan, 0 to 1.
    pub share: Option<f64>,
    /// Something worth a look, e.g. a full table scan.
    pub warning: Option<String>,
    pub extra: Vec<(String, String)>,
    pub children: Vec<PlanNode>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub nodes: Vec<PlanNode>,
    /// What `share` is based on: "time", "cost" or "none".
    pub basis: &'static str,
    pub planning_ms: Option<f64>,
    pub execution_ms: Option<f64>,
    /// The plan as the server printed it.
    pub raw: String,
}

/// The one statement to explain, without a trailing `;`.
pub fn target(sql: &str, engine: DbEngine, analyze: bool) -> Result<String> {
    let stmts = super::risk::split(sql, engine);
    let [s] = stmts.as_slice() else {
        bail!("pick a single statement to explain: select it in the editor first");
    };
    let first = s.top.first().map(String::as_str).unwrap_or("");
    if !matches!(
        first,
        "select"
            | "with"
            | "insert"
            | "update"
            | "delete"
            | "merge"
            | "replace"
            | "values"
            | "table"
    ) {
        bail!("only queries can be explained (SELECT, INSERT, UPDATE, DELETE…)");
    }
    if analyze && !super::risk::is_read_only(sql, engine) {
        bail!("measuring runs the statement, so it only works for queries that just read data; use Explain without measuring");
    }
    // A comment after the statement would hide what a driver adds.
    let end = tokens(&s.text, engine).last().map_or(0, |t| t.end);
    Ok(s.text[..end].to_string())
}

impl Plan {
    /// Work out every step's own share, from time if measured, else cost.
    pub fn finish(mut self) -> Self {
        fn has(n: &PlanNode, f: fn(&PlanNode) -> Option<f64>) -> bool {
            f(n).is_some() || n.children.iter().any(|c| has(c, f))
        }
        // The nearest known totals below: steps without one pass theirs through.
        fn below(n: &PlanNode, f: fn(&PlanNode) -> Option<f64>) -> f64 {
            n.children
                .iter()
                .map(|c| f(c).unwrap_or_else(|| below(c, f)))
                .sum()
        }
        fn own(n: &PlanNode, f: fn(&PlanNode) -> Option<f64>) -> Option<f64> {
            f(n).map(|v| (v - below(n, f)).max(0.0))
        }
        fn sum(n: &PlanNode, f: fn(&PlanNode) -> Option<f64>) -> f64 {
            own(n, f).unwrap_or(0.0) + n.children.iter().map(|c| sum(c, f)).sum::<f64>()
        }
        fn set(n: &mut PlanNode, f: fn(&PlanNode) -> Option<f64>, total: f64) {
            n.share = own(n, f).map(|v| if total > 0.0 { v / total } else { 0.0 });
            n.children.iter_mut().for_each(|c| set(c, f, total));
        }
        let time: fn(&PlanNode) -> Option<f64> = |n| n.time_ms;
        let cost: fn(&PlanNode) -> Option<f64> = |n| n.cost;
        self.basis = "none";
        for (f, name) in [(time, "time"), (cost, "cost")] {
            if self.nodes.iter().any(|n| has(n, f)) {
                let total = self.nodes.iter().map(|n| sum(n, f)).sum();
                self.nodes.iter_mut().for_each(|n| set(n, f, total));
                self.basis = name;
                break;
            }
        }
        self
    }
}

fn text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Array(a) => a.iter().map(text).collect::<Vec<_>>().join(", "),
        v => v.to_string(),
    }
}

/// A number, also when it is written as a string (MySQL costs).
fn num(v: Option<&Value>) -> Option<f64> {
    let v = v?;
    v.as_f64().or_else(|| v.as_str()?.parse().ok())
}

// ---------- PostgreSQL: EXPLAIN (FORMAT JSON) ----------

pub fn postgres(raw: String) -> Result<Plan> {
    let v: Value = serde_json::from_str(&raw)?;
    let top = v
        .get(0)
        .and_then(Value::as_object)
        .ok_or_else(|| anyhow!("unexpected plan format"))?;
    let node = top
        .get("Plan")
        .and_then(Value::as_object)
        .ok_or_else(|| anyhow!("this statement has no plan"))?;
    Ok(Plan {
        nodes: vec![pg_node(node)],
        planning_ms: num(top.get("Planning Time")),
        execution_ms: num(top.get("Execution Time")),
        raw: serde_json::to_string_pretty(&v)?,
        ..Default::default()
    }
    .finish())
}

fn pg_node(o: &Map<String, Value>) -> PlanNode {
    let s = |k: &str| o.get(k).map(text);
    let mut title = s("Node Type").unwrap_or_default();
    if let Some(j) = s("Join Type").filter(|j| j != "Inner") {
        title = format!("{title} ({j})");
    }
    if let Some(i) = s("Index Name") {
        title.push_str(&format!(" using {i}"));
    }
    if let Some(r) = s("Relation Name")
        .or_else(|| s("CTE Name"))
        .or_else(|| s("Function Name"))
    {
        title.push_str(&format!(" on {r}"));
        if let Some(a) = s("Alias").filter(|a| *a != r) {
            title.push_str(&format!(" {a}"));
        }
    }
    let loops = num(o.get("Actual Loops"));
    let per_loop = |k: &str| num(o.get(k)).map(|v| v * loops.unwrap_or(1.0));
    const MAIN: [&str; 7] = [
        "Index Cond",
        "Hash Cond",
        "Merge Cond",
        "Join Filter",
        "Recheck Cond",
        "Sort Key",
        "Group Key",
    ];
    let mut detail = s("Filter").map(|f| format!("Filter: {f}"));
    for k in MAIN {
        if let Some(v) = s(k) {
            detail = Some(match detail {
                Some(d) => format!("{k}: {v} · {d}"),
                None => format!("{k}: {v}"),
            });
            break;
        }
    }
    let removed = per_loop("Rows Removed by Filter").unwrap_or(0.0);
    let actual = per_loop("Actual Rows");
    let spilled = s("Sort Space Type").is_some_and(|t| t == "Disk")
        || num(o.get("Hash Batches")).is_some_and(|b| b > 1.0);
    let warning = if spilled {
        Some("Didn't fit in memory, so it used the disk (see work_mem)".into())
    } else if title.starts_with("Seq Scan")
        && removed > 1000.0
        && removed > 9.0 * actual.unwrap_or(0.0)
    {
        Some(format!(
            "Read {removed:.0} rows only to throw them away; an index may help"
        ))
    } else {
        None
    };
    const SHOWN: [&str; 15] = [
        "Node Type",
        "Join Type",
        "Index Name",
        "Relation Name",
        "CTE Name",
        "Function Name",
        "Alias",
        "Actual Loops",
        "Actual Rows",
        "Plan Rows",
        "Total Cost",
        "Actual Total Time",
        "Plans",
        "Filter",
        "Parallel Aware",
    ];
    PlanNode {
        detail,
        rows_estimated: num(o.get("Plan Rows")),
        rows_actual: actual,
        loops,
        cost: num(o.get("Total Cost")),
        time_ms: per_loop("Actual Total Time"),
        warning,
        extra: o
            .iter()
            .filter(|(k, v)| {
                !SHOWN.contains(&k.as_str())
                    && !v.is_object()
                    && **v != Value::from(0)
                    && **v != Value::Bool(false)
            })
            .map(|(k, v)| (k.clone(), text(v)))
            .collect(),
        children: o
            .get("Plans")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_object)
            .map(pg_node)
            .collect(),
        title,
        ..Default::default()
    }
}

// ---------- MySQL 8: EXPLAIN FORMAT=TREE / EXPLAIN ANALYZE ----------

/// `(cost=0.35 rows=1)` or `(actual time=0.1..0.2 rows=1 loops=1)` values.
fn group<'a>(line: &'a str, open: &str) -> Option<(&'a str, usize)> {
    let at = line.rfind(open)?;
    let end = line[at..].find(')')?;
    Some((&line[at + 1..at + end], at))
}

fn field(g: &str, key: &str) -> Option<f64> {
    g.split_whitespace()
        .find_map(|p| p.strip_prefix(key))
        .and_then(|v| v.rsplit("..").next())
        .and_then(|v| v.parse().ok())
}

pub fn mysql_tree(raw: String) -> Plan {
    // (indent, node) of the steps that may still get children.
    let mut stack: Vec<(usize, PlanNode)> = Vec::new();
    let mut roots = Vec::new();
    fn pop(stack: &mut Vec<(usize, PlanNode)>, roots: &mut Vec<PlanNode>) {
        if let Some((_, n)) = stack.pop() {
            match stack.last_mut() {
                Some((_, p)) => p.children.push(n),
                None => roots.push(n),
            }
        }
    }
    for line in raw.lines() {
        let Some(at) = line.find("-> ") else { continue };
        let body = line[at + 3..].trim();
        let actual = group(body, "(actual time=");
        let cost = group(body, "(cost=");
        let cut = [actual, cost]
            .iter()
            .flatten()
            .map(|g| g.1)
            .min()
            .unwrap_or(body.len());
        let what = body[..cut]
            .trim()
            .trim_end_matches("(never executed)")
            .trim();
        // "Filter: (a > 1)" → title and detail.
        let (title, detail) = match what.split_once(": ") {
            Some((t, d)) => (t.to_string(), Some(d.to_string())),
            None => (what.to_string(), None),
        };
        let loops = actual.and_then(|g| field(g.0, "loops="));
        let times = |v: Option<f64>| v.map(|v| v * loops.unwrap_or(1.0));
        while stack.last().is_some_and(|(i, _)| *i >= at) {
            pop(&mut stack, &mut roots);
        }
        stack.push((
            at,
            PlanNode {
                warning: (title.starts_with("Table scan on") && !title.contains('<'))
                    .then(|| "Reads the whole table".into()),
                title,
                detail,
                rows_estimated: cost.and_then(|g| field(g.0, "rows=")),
                rows_actual: times(actual.and_then(|g| field(g.0, "rows="))),
                loops,
                cost: cost.and_then(|g| field(g.0, "cost=")),
                time_ms: times(actual.and_then(|g| field(g.0, "time="))),
                ..Default::default()
            },
        ));
    }
    while !stack.is_empty() {
        pop(&mut stack, &mut roots);
    }
    Plan {
        nodes: roots,
        raw,
        ..Default::default()
    }
    .finish()
}

// ---------- MariaDB and older MySQL: FORMAT=JSON ----------

pub fn mysql_json(raw: String) -> Result<Plan> {
    let v: Value = serde_json::from_str(&raw)?;
    let top = v
        .as_object()
        .ok_or_else(|| anyhow!("unexpected plan format"))?;
    let mut nodes = Vec::new();
    for (k, v) in top {
        json_nodes(k, v, &mut nodes);
    }
    let execution_ms = v
        .get("query_block")
        .and_then(|q| num(q.get("r_total_time_ms")));
    Ok(Plan {
        nodes,
        execution_ms,
        raw,
        ..Default::default()
    }
    .finish())
}

/// Add the step (or steps) that `key: value` stands for.
fn json_nodes(key: &str, v: &Value, out: &mut Vec<PlanNode>) {
    let o = match v {
        // A list of steps: the objects in it carry the names.
        Value::Array(a) => {
            let mut children = Vec::new();
            for o in a.iter().filter_map(Value::as_object) {
                if o.values().any(Value::is_object) && !o.contains_key("table_name") {
                    o.iter().for_each(|(k, v)| json_nodes(k, v, &mut children));
                } else {
                    json_nodes(key, &Value::Object(o.clone()), &mut children);
                }
            }
            if !children.is_empty() {
                out.push(PlanNode {
                    title: human(key),
                    children,
                    ..Default::default()
                });
            }
            return;
        }
        Value::Object(o) => o,
        _ => return,
    };
    if matches!(key, "cost_info" | "query_optimization" | "r_engine_stats") {
        return;
    }
    let s = |k: &str| o.get(k).map(text);
    let access = s("access_type").unwrap_or_default();
    let title = match s("table_name") {
        Some(t) => {
            let how = match access.as_str() {
                "ALL" => "Full table scan on",
                "index" => "Full index scan on",
                "range" => "Index range scan on",
                "const" | "system" => "Single row from",
                "eq_ref" => "Unique lookup in",
                "ref" | "ref_or_null" => "Index lookup in",
                _ => "Read",
            };
            match s("key") {
                Some(k) => format!("{how} {t} using {k}"),
                None => format!("{how} {t}"),
            }
        }
        None => human(key),
    };
    let ci = o.get("cost_info");
    let loops = num(o.get("r_loops"));
    let mut n = PlanNode {
        title,
        detail: s("attached_condition").map(|c| format!("Filter: {c}")),
        rows_estimated: num(o.get("rows")).or_else(|| num(o.get("rows_examined_per_scan"))),
        rows_actual: num(o.get("r_rows")).map(|r| r * loops.unwrap_or(1.0)),
        loops,
        cost: num(o.get("cost"))
            .or_else(|| ci.and_then(|c| num(c.get("query_cost"))))
            .or_else(|| {
                let c = ci?;
                Some(num(c.get("read_cost"))? + num(c.get("eval_cost")).unwrap_or(0.0))
            }),
        time_ms: num(o.get("r_total_time_ms")).or_else(|| {
            Some(num(o.get("r_table_time_ms"))? + num(o.get("r_other_time_ms")).unwrap_or(0.0))
        }),
        warning: (access == "ALL").then(|| "Reads the whole table".into()),
        ..Default::default()
    };
    for (k, v) in o {
        let nested = v.is_object() || v.as_array().is_some_and(|a| a.iter().any(Value::is_object));
        if nested {
            json_nodes(k, v, &mut n.children);
        } else if !matches!(
            k.as_str(),
            "table_name"
                | "access_type"
                | "key"
                | "attached_condition"
                | "rows"
                | "r_rows"
                | "r_loops"
                | "cost"
        ) {
            n.extra.push((k.clone(), text(v)));
        }
    }
    out.push(n);
}

/// "duplicates_removal" → "Duplicates removal".
fn human(key: &str) -> String {
    let s = key.replace('_', " ");
    let mut c = s.chars();
    match c.next() {
        Some(f) => f.to_uppercase().chain(c).collect(),
        None => s,
    }
}

// ---------- SQLite: EXPLAIN QUERY PLAN ----------

/// `rows` are (id, parent id, detail), parents first.
pub fn sqlite(rows: &[(i64, i64, String)]) -> Plan {
    fn under(rows: &[(i64, i64, String)], parent: i64, depth: usize) -> Vec<PlanNode> {
        if depth > 100 {
            return Vec::new();
        }
        rows.iter()
            .filter(|r| r.1 == parent && r.0 != parent)
            .map(|(id, _, d)| PlanNode {
                title: d.clone(),
                warning: if d.starts_with("SCAN ")
                    && !d.contains("USING")
                    && d != "SCAN CONSTANT ROW"
                {
                    Some("Reads the whole table".into())
                } else if d.starts_with("USE TEMP B-TREE") {
                    Some("Sorts in a temporary table; an index may avoid it".into())
                } else {
                    None
                },
                children: under(rows, *id, depth + 1),
                ..Default::default()
            })
            .collect()
    }
    Plan {
        nodes: under(rows, 0, 0),
        raw: rows
            .iter()
            .map(|(i, p, d)| format!("{i}\t{p}\t{d}"))
            .collect::<Vec<_>>()
            .join("\n"),
        ..Default::default()
    }
    .finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_one_explainable_statement() {
        let t = |s, a| target(s, DbEngine::Postgres, a);
        assert_eq!(t("SELECT 1 -- note\n;", true).unwrap(), "SELECT 1");
        assert!(t("SELECT 1; SELECT 2", false).is_err());
        assert!(t("DROP TABLE t", false).is_err());
        assert!(t("DELETE FROM t", false).is_ok());
        assert!(t("DELETE FROM t", true).is_err(), "must not run a write");
        assert!(t(
            "WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d",
            true
        )
        .is_err());
    }

    #[test]
    fn postgres_plan_shares() {
        let raw = r#"[{"Plan":{"Node Type":"Limit","Total Cost":100,"Plan Rows":5,"Actual Total Time":10,"Actual Rows":5,"Actual Loops":1,
          "Plans":[{"Node Type":"Nested Loop","Join Type":"Inner","Total Cost":90,"Actual Total Time":9,"Actual Loops":1,"Actual Rows":5,
            "Plans":[{"Node Type":"Seq Scan","Relation Name":"orders","Alias":"o","Filter":"(paid)","Rows Removed by Filter":5000,"Actual Total Time":2,"Actual Rows":5,"Actual Loops":1},
                     {"Node Type":"Index Scan","Index Name":"pk","Relation Name":"c","Alias":"c","Index Cond":"(id = 1)","Actual Total Time":1,"Actual Rows":1,"Actual Loops":5}]}]},
          "Planning Time":0.2,"Execution Time":10.5}]"#;
        let p = postgres(raw.into()).unwrap();
        assert_eq!((p.basis, p.execution_ms), ("time", Some(10.5)));
        let join = &p.nodes[0].children[0];
        assert_eq!(join.title, "Nested Loop");
        let (scan, idx) = (&join.children[0], &join.children[1]);
        assert_eq!(scan.title, "Seq Scan on orders o");
        assert!(scan.warning.as_deref().unwrap().contains("5000 rows"));
        assert_eq!(idx.title, "Index Scan using pk on c");
        assert_eq!(idx.time_ms, Some(5.0), "per-loop time times loops");
        assert_eq!(idx.share, Some(0.5));
        assert_eq!(join.share, Some(0.2));
    }

    #[test]
    fn mysql_tree_plan() {
        let p = mysql_tree(
            "-> Limit: 5 row(s)  (cost=10.5 rows=5) (actual time=0.1..4 rows=5 loops=1)\n    -> Filter: (o.paid = (1))  (cost=10.5 rows=250) (actual time=0.1..4 rows=5 loops=1)\n        -> Table scan on o  (cost=10.5 rows=2500) (actual time=0.1..3 rows=15 loops=1)\n    -> Hash\n        -> Index scan on c using x  (never executed)\n".into(),
        );
        let l = &p.nodes[0];
        assert_eq!(
            (l.title.as_str(), l.detail.as_deref()),
            ("Limit", Some("5 row(s)"))
        );
        assert_eq!(l.children[0].detail.as_deref(), Some("(o.paid = (1))"));
        let scan = &l.children[0].children[0];
        assert_eq!(
            (scan.title.as_str(), scan.time_ms, scan.rows_estimated),
            ("Table scan on o", Some(3.0), Some(2500.0))
        );
        assert_eq!(scan.share, Some(0.75));
        assert_eq!(l.children[1].children[0].title, "Index scan on c using x");
    }

    #[test]
    fn mariadb_json_plan() {
        let p = mysql_json(r#"{"query_block":{"select_id":1,"r_loops":1,"r_total_time_ms":2,"nested_loop":[{"table":{"table_name":"o","access_type":"ALL","rows":2500,"r_rows":2500,"r_loops":1,"r_table_time_ms":1,"r_other_time_ms":0.5}},{"table":{"table_name":"c","access_type":"eq_ref","key":"PRIMARY","r_loops":2500,"r_rows":1,"r_table_time_ms":0.25}}]}}"#.into()).unwrap();
        let nl = &p.nodes[0].children[0];
        assert_eq!(nl.title, "Nested loop");
        assert_eq!(nl.children[0].title, "Full table scan on o");
        assert_eq!(nl.children[0].share, Some(0.75));
        assert_eq!(nl.children[1].title, "Unique lookup in c using PRIMARY");
        assert_eq!(nl.children[1].rows_actual, Some(2500.0));
    }

    #[test]
    fn sqlite_plan() {
        let p = sqlite(&[
            (3, 0, "SCAN o".into()),
            (5, 0, "SEARCH c USING INTEGER PRIMARY KEY (rowid=?)".into()),
            (9, 5, "SCAN x USING INDEX i".into()),
        ]);
        assert_eq!(p.nodes.len(), 2);
        assert!(p.nodes[0].warning.is_some());
        assert_eq!(p.nodes[1].children[0].warning, None);
        assert_eq!(p.basis, "none");
    }
}
