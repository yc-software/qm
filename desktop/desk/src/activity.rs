use crate::cancellation;
use crate::protocol::{ErrorCode, Failure};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const QUIET: Duration = Duration::from_secs(5);
const CAP: Duration = Duration::from_secs(100);
pub const SETTLE: Duration = Duration::from_millis(1000);
pub const SETTLE_MIN: Duration = Duration::from_millis(200);
pub const SETTLE_QUIET: Duration = Duration::from_millis(300);
pub const SETTLE_MAX: Duration = Duration::from_millis(2000);
static EPOCH: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();

pub fn now_ms() -> i64 {
    EPOCH.get_or_init(Instant::now).elapsed().as_millis() as i64
}

#[derive(Default)]
pub struct Registry {
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    sessions: HashSet<i32>,
    events: HashMap<i32, Instant>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Gate {
    Ready,
    Wait(Duration),
    Changed,
    Busy(Duration),
}

impl Registry {
    pub fn session(&self, pid: i32, active: bool) {
        if let Ok(mut state) = self.state.lock() {
            if active {
                state.sessions.insert(pid);
            } else {
                state.sessions.remove(&pid);
                state.events.remove(&pid);
            }
        }
    }

    pub fn record(&self, pid: i32, now: Instant) {
        if let Ok(mut state) = self.state.lock() {
            if state.sessions.contains(&pid) {
                state.events.insert(pid, now);
            }
        }
    }

    pub fn gate(&self, pid: i32, start: Instant, now: Instant) -> Gate {
        let Ok(state) = self.state.lock() else { return Gate::Changed };
        let Some(last) = state.events.get(&pid) else { return Gate::Ready };
        let elapsed = now.saturating_duration_since(*last);
        if elapsed >= QUIET {
            return Gate::Changed;
        }
        let left = CAP.saturating_sub(now.saturating_duration_since(start));
        if left.is_zero() {
            Gate::Busy(QUIET.saturating_sub(elapsed))
        } else {
            Gate::Wait(QUIET.saturating_sub(elapsed).min(left).min(Duration::from_millis(250)))
        }
    }

    pub fn clear(&self, pid: i32, observed_at: Instant) {
        if let Ok(mut state) = self.state.lock() {
            if state.events.get(&pid).is_some_and(|last| *last <= observed_at) {
                state.events.remove(&pid);
            }
        }
    }

    pub fn wait_for_user(&self, pid: i32, name: &str, observing: bool, check: impl Fn() -> Result<(), Failure>) -> Result<(), Failure> {
        let start = Instant::now();
        loop {
            if cancellation::cancelled() {
                return Err(Failure::new(ErrorCode::ActionFailed, "Computer action cancelled"));
            }
            check()?;
            match self.gate(pid, start, Instant::now()) {
                Gate::Ready => return Ok(()),
                Gate::Changed if observing => return Ok(()),
                Gate::Busy(left) => {
                    return Err(Failure::new(
                        ErrorCode::ActionFailed,
                        format!(
                            "The user is still interacting with '{name}'; wait {} seconds and retry.",
                            left.as_secs_f64().ceil() as u64
                        ),
                    ))
                }
                Gate::Wait(duration) => cancellation::wait(duration),
                Gate::Changed => {
                    return Err(Failure::new(
                        ErrorCode::ActionFailed,
                        format!("The user changed '{name}'. Observe it again before sending more actions."),
                    ))
                }
            }
        }
    }
}

pub fn quiet(
    since: Instant,
    last: &AtomicI64,
    mut pump: impl FnMut(),
    interrupted: impl Fn() -> bool,
    minimum: Duration,
    silence: Duration,
    maximum: Duration,
) {
    let start = now_ms() - since.elapsed().as_millis() as i64;
    loop {
        pump();
        let elapsed = since.elapsed();
        let last = last.load(Ordering::Relaxed).max(start);
        if interrupted() || elapsed >= maximum {
            return;
        }
        if elapsed >= minimum && now_ms() - last >= silence.as_millis() as i64 {
            return;
        }
    }
}

pub fn settle(
    since: Instant,
    last: Option<&AtomicI64>,
    pump: impl FnMut(),
    interrupted: impl Fn() -> bool,
    mut busy: impl FnMut() -> bool,
) {
    if let Some(last) = last {
        quiet(since, last, pump, interrupted, SETTLE_MIN, SETTLE_QUIET, SETTLE_MAX);
    } else {
        cancellation::wait(SETTLE.saturating_sub(since.elapsed()));
    }
    for _ in 0..16 {
        if cancellation::cancelled() || !busy() {
            return;
        }
        std::thread::sleep(Duration::from_millis(300));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quiet_restarts_and_observation_clears() {
        let registry = Registry::default();
        let start = Instant::now();
        registry.record(3, start);
        assert_eq!(registry.gate(3, start, start), Gate::Ready);
        registry.session(3, true);
        registry.record(3, start);
        assert_eq!(registry.gate(3, start, start), Gate::Wait(Duration::from_millis(250)));
        registry.record(3, start + Duration::from_secs(4));
        assert!(matches!(registry.gate(3, start, start + Duration::from_secs(6)), Gate::Wait(_)));
        assert_eq!(registry.gate(3, start, start + Duration::from_secs(9)), Gate::Changed);
        registry.clear(3, start + Duration::from_secs(9));
        assert_eq!(registry.gate(3, start, start + Duration::from_secs(9)), Gate::Ready);
    }

    #[test]
    fn observation_preserves_input_received_during_capture() {
        let registry = Registry::default();
        let start = Instant::now();
        registry.session(3, true);
        registry.record(3, start);
        let observed_at = start + Duration::from_secs(5);
        registry.record(3, observed_at + Duration::from_millis(1));
        registry.clear(3, observed_at);
        assert!(matches!(registry.gate(3, start, observed_at), Gate::Wait(_)));
        assert_eq!(registry.gate(4, start, observed_at), Gate::Ready);
    }

    #[test]
    fn cap_fails_before_a_continually_busy_app_quiets() {
        let registry = Registry::default();
        let start = Instant::now();
        registry.session(3, true);
        registry.record(3, start + Duration::from_secs(99));
        assert_eq!(registry.gate(3, start, start + Duration::from_secs(100)), Gate::Busy(Duration::from_secs(4)));
        registry.session(3, false);
        assert_eq!(registry.gate(3, start, start + Duration::from_secs(100)), Gate::Ready);
    }
}
