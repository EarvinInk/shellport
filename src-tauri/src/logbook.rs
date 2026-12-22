//! The app's own messages, kept in memory for diagnostic reports (PL.2).
//! Nothing is written to disk; the report is redacted before you see it.

use parking_lot::Mutex;
use std::collections::VecDeque;

const KEEP: usize = 400;
const MAX_LINE: usize = 1000;

struct Logbook(Mutex<VecDeque<String>>);
static BOOK: Logbook = Logbook(Mutex::new(VecDeque::new()));

impl log::Log for Logbook {
    fn enabled(&self, m: &log::Metadata) -> bool {
        // Libraries can be chatty and may log what they send: warnings only.
        let ours = m.target().starts_with("shellport");
        m.level()
            <= if ours {
                log::Level::Info
            } else {
                log::Level::Warn
            }
    }
    fn log(&self, r: &log::Record) {
        if self.enabled(r.metadata()) {
            add(&format!("{} {}: {}", r.level(), r.target(), r.args()));
        }
    }
    fn flush(&self) {}
}

fn add(text: &str) {
    let time = chrono::Local::now().format("%H:%M:%S");
    let line: String = text.chars().take(MAX_LINE).collect();
    let mut b = BOOK.0.lock();
    if b.len() == KEEP {
        b.pop_front();
    }
    b.push_back(format!("{time} {}", line.replace(['\n', '\r'], " ")));
}

pub fn start() {
    if log::set_logger(&BOOK).is_ok() {
        log::set_max_level(log::LevelFilter::Info);
    }
    let before = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |p| {
        add(&format!("PANIC {p}"));
        before(p);
    }));
}

pub fn lines() -> Vec<String> {
    BOOK.0.lock().iter().cloned().collect()
}

#[cfg(test)]
mod tests {
    #[test]
    fn keeps_the_latest_lines_short() {
        for i in 0..super::KEEP + 5 {
            super::add(&format!("line {i}\n{}", "x".repeat(5000)));
        }
        let l = super::lines();
        assert_eq!(l.len(), super::KEEP);
        assert!(l.iter().all(|x| x.len() < 1100 && !x.contains('\n')));
        assert!(l
            .last()
            .unwrap()
            .contains(&format!("line {}", super::KEEP + 4)));
    }
}
