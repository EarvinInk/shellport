//! The one place that maps an engine to its driver.

use super::drivers::{mysql::Mysql, postgres::Postgres, sqlite::Sqlite};
use super::{DbDriver, DbEngine, EngineInfo};

pub fn driver(engine: DbEngine) -> &'static dyn DbDriver {
    match engine {
        DbEngine::Postgres => &Postgres,
        DbEngine::Mysql => &Mysql,
        DbEngine::Sqlite => &Sqlite,
    }
}

pub fn engines() -> Vec<EngineInfo> {
    DbEngine::ALL.iter().map(|e| driver(*e).info()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_engine_has_a_matching_driver() {
        for e in DbEngine::ALL {
            assert_eq!(driver(*e).info().engine, *e);
        }
    }
}
