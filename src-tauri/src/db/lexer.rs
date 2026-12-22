//! Splits SQL into words, quoted names, strings and punctuation for one
//! engine's quoting rules. Used by the safety checks and row editing; it is
//! not a parser. Comments are skipped, except MySQL's `/*! … */`, whose
//! content the server runs.

use super::DbEngine;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// A bare word (keyword or name).
    Word,
    /// A quoted name; `text()` gives it without quotes.
    Name,
    /// A string literal.
    Str,
    /// Any other single character.
    Punct(u8),
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Token {
    pub kind: Kind,
    pub start: usize,
    pub end: usize,
}

impl Token {
    /// The word or name, unquoted.
    pub fn text(&self, sql: &str) -> String {
        let raw = &sql[self.start..self.end];
        if self.kind != Kind::Name {
            return raw.to_string();
        }
        let q = raw.as_bytes()[0];
        let close = if q == b'[' { ']' } else { q as char };
        let inner = raw[1..].strip_suffix(close).unwrap_or(&raw[1..]);
        inner.replace(&format!("{close}{close}"), &close.to_string())
    }
}

pub fn is_word(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'_' || c == b'$' || c >= 0x80
}

/// End of a quoted run that starts at `i` (after the closing quote).
fn quoted_end(b: &[u8], i: usize, close: u8, backslash: bool) -> usize {
    let mut j = i + 1;
    while j < b.len() {
        if backslash && b[j] == b'\\' {
            j += 2;
        } else if b[j] == close {
            if b.get(j + 1) == Some(&close) {
                j += 2;
            } else {
                return j + 1;
            }
        } else {
            j += 1;
        }
    }
    b.len()
}

pub fn tokens(sql: &str, engine: DbEngine) -> Vec<Token> {
    let b = sql.as_bytes();
    let my = engine == DbEngine::Mysql;
    let pg = engine == DbEngine::Postgres;
    let mut out = Vec::new();
    let mut i = 0;
    // Inside MySQL's executable comment, where `*/` only ends the comment.
    let mut exec_comment = false;
    while i < b.len() {
        let c = b[i];
        let next = b.get(i + 1).copied();
        let start = i;
        let kind = match c {
            // MySQL only takes `--` as a comment when a space follows it.
            b'-' if next == Some(b'-')
                && (!my || b.get(i + 2).is_none_or(|c| c.is_ascii_whitespace())) =>
            {
                while i < b.len() && b[i] != b'\n' {
                    i += 1;
                }
                continue;
            }
            b'#' if my => {
                while i < b.len() && b[i] != b'\n' {
                    i += 1;
                }
                continue;
            }
            b'/' if next == Some(b'*') => {
                let rest = &b[i + 2..];
                if my && (rest.starts_with(b"!") || rest.starts_with(b"M!")) {
                    i += if rest[0] == b'M' { 4 } else { 3 };
                    while i < b.len() && b[i].is_ascii_digit() {
                        i += 1;
                    }
                    exec_comment = true;
                    continue;
                }
                // Only PostgreSQL nests block comments.
                let mut level = 0;
                while i < b.len() {
                    if b[i..].starts_with(b"/*") && (pg || level == 0) {
                        level += 1;
                        i += 2;
                    } else if b[i..].starts_with(b"*/") {
                        level -= 1;
                        i += 2;
                        if level == 0 {
                            break;
                        }
                    } else {
                        i += 1;
                    }
                }
                continue;
            }
            b'*' if exec_comment && next == Some(b'/') => {
                exec_comment = false;
                i += 2;
                continue;
            }
            b'\'' => {
                // PostgreSQL's E'…' strings allow backslash escapes too.
                let escapes = my
                    || (pg
                        && i > 0
                        && matches!(b[i - 1], b'E' | b'e')
                        && (i < 2 || !is_word(b[i - 2])));
                i = quoted_end(b, i, b'\'', escapes);
                Kind::Str
            }
            b'"' => {
                i = quoted_end(b, i, b'"', my);
                if my {
                    Kind::Str
                } else {
                    Kind::Name
                }
            }
            b'`' if !pg => {
                i = quoted_end(b, i, b'`', false);
                Kind::Name
            }
            b'[' if engine == DbEngine::Sqlite => {
                while i < b.len() && b[i] != b']' {
                    i += 1;
                }
                i = (i + 1).min(b.len());
                Kind::Name
            }
            b'$' if pg => {
                // $tag$ … $tag$ (tag may be empty). `$1` parameters are not tags.
                let mut j = i + 1;
                while j < b.len() && (b[j].is_ascii_alphanumeric() || b[j] == b'_') {
                    j += 1;
                }
                if b.get(j) == Some(&b'$') && !b[i + 1].is_ascii_digit() {
                    let tag = &sql[i..=j];
                    i = match sql[j + 1..].find(tag) {
                        Some(end) => j + 1 + end + tag.len(),
                        None => b.len(),
                    };
                    Kind::Str
                } else {
                    i += 1;
                    Kind::Punct(c)
                }
            }
            c if c.is_ascii_alphabetic() || c == b'_' || c >= 0x80 => {
                while i < b.len() && is_word(b[i]) {
                    i += 1;
                }
                Kind::Word
            }
            c if c.is_ascii_digit() => {
                // Numbers, including the letters of 1e5 or 0xFF.
                while i < b.len() && (is_word(b[i]) || b[i] == b'.') {
                    i += 1;
                }
                Kind::Punct(b'0')
            }
            c if c.is_ascii_whitespace() => {
                i += 1;
                continue;
            }
            c => {
                i += 1;
                Kind::Punct(c)
            }
        };
        out.push(Token {
            kind,
            start,
            end: i.min(b.len()),
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(sql: &str, e: DbEngine) -> Vec<String> {
        tokens(sql, e)
            .iter()
            .filter(|t| matches!(t.kind, Kind::Word | Kind::Name))
            .map(|t| t.text(sql))
            .collect()
    }

    #[test]
    fn quoting_follows_the_engine() {
        assert_eq!(
            words(r#"a "b""c" 'x' `d`"#, DbEngine::Sqlite),
            ["a", "b\"c", "d"]
        );
        assert_eq!(words("[my col] x", DbEngine::Sqlite), ["my col", "x"]);
        // MySQL: backslash escapes, "strings", # comments.
        assert_eq!(
            words(r#"a 'it\'s; drop' "b" # drop"#, DbEngine::Mysql),
            ["a"]
        );
        assert_eq!(
            words(r"a '\' drop", DbEngine::Postgres),
            ["a", "drop"],
            "a plain PostgreSQL string has no escapes"
        );
        assert_eq!(words("$f$ drop $f$ x $1", DbEngine::Postgres), ["x"]);
        assert_eq!(words("café", DbEngine::Postgres), ["café"]);
    }

    #[test]
    fn comments_follow_the_engine() {
        assert_eq!(
            words("/* a /* b */ c */ d", DbEngine::Postgres),
            ["d"],
            "nested"
        );
        assert_eq!(words("/* a /* b */ c", DbEngine::Sqlite), ["c"]);
        assert_eq!(
            words("a --b\n", DbEngine::Mysql),
            ["a", "b"],
            "--b is arithmetic in MySQL"
        );
        // MySQL runs what is inside /*! … */.
        assert_eq!(
            words("/*!50000 DROP TABLE t */ x", DbEngine::Mysql),
            ["DROP", "TABLE", "t", "x"]
        );
        assert_eq!(words("/*M!100 DROP */", DbEngine::Mysql), ["DROP"]);
    }

    #[test]
    fn unfinished_input_does_not_panic() {
        for e in DbEngine::ALL {
            for s in [
                "'a", "\"", "`", "[", "$", "$a", "$a$", "/*", "/*!", "--", "'\\", "é'",
            ] {
                tokens(s, *e);
            }
        }
    }
}
