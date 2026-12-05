use crate::protocol::{Condition, ErrorCode, Failure, Outcome, OutcomeStatus};
use crate::{text, tree};
use std::time::{Duration, Instant};

pub const DEFAULT_TIMEOUT_MS: u32 = 2_000;
const POLL: Duration = Duration::from_millis(100);

#[derive(Debug, Clone, PartialEq)]
pub struct Check {
    pub met: bool,
    pub state: String,
}

impl Check {
    pub fn new(met: bool, state: impl Into<String>) -> Check {
        Check { met, state: state.into() }
    }
}

pub fn condition<E>(
    condition: &Condition,
    live: impl Fn(u32) -> Result<Option<E>, Failure>,
    secure: impl Fn(&E) -> bool,
    value: impl Fn(&E) -> Option<text::Held>,
    titles: impl FnOnce() -> Result<Vec<String>, Failure>,
) -> Result<Check, Failure> {
    let gone = |index: u32| Check::new(false, format!("element {index} is gone"));
    Ok(match condition {
        Condition::Gone { index } => match live(*index)? {
            None => Check::new(true, format!("element {index} is gone")),
            Some(_) => Check::new(false, format!("element {index} is still present")),
        },
        Condition::Value { index, equals } => match live(*index)? {
            None => gone(*index),
            Some(e) if secure(&e) => {
                return Err(Failure::new(
                    ErrorCode::ActionFailed,
                    format!("element {index} is a password field; its value is never read, so it cannot be checked"),
                ))
            }
            Some(e) => match value(&e) {
                Some(value) => {
                    Check::new(text::reads(&value, equals), format!("element {index} reads {:?}", tree::clip(&value.shown(), 80)))
                }
                None => Check::new(false, format!("element {index}'s value cannot be read")),
            },
        },
        Condition::Window { title, open } => {
            let needle = title.to_lowercase();
            let found = titles()?.into_iter().find(|t| t.to_lowercase().contains(&needle));
            match (found, *open) {
                (Some(t), true) => Check::new(true, format!("window {:?} is open", tree::clip(&t, 80))),
                (None, true) => Check::new(false, format!("no window titled {title:?} is open")),
                (None, false) => Check::new(true, format!("no window titled {title:?} is open")),
                (Some(t), false) => Check::new(false, format!("window {:?} is still open", tree::clip(&t, 80))),
            }
        }
    })
}

pub fn before(check: Check) -> Option<Outcome> {
    check.met.then(|| Outcome { status: OutcomeStatus::Already, detail: format!("{} before the action, so it was not sent", check.state) })
}

pub fn after(
    mut check: impl FnMut() -> Result<Check, Failure>,
    timeout_ms: u32,
    mut sleep: impl FnMut(Duration),
    cancelled: impl Fn() -> bool,
) -> Result<Outcome, Failure> {
    let limit = Duration::from_millis(u64::from(timeout_ms));
    let start = Instant::now();
    loop {
        let current = check()?;
        if current.met {
            return Ok(Outcome { status: OutcomeStatus::Verified, detail: current.state });
        }
        let elapsed = start.elapsed();
        if elapsed >= limit || cancelled() {
            return Ok(Outcome {
                status: OutcomeStatus::Unmet,
                detail: format!("after {} ms, {}", elapsed.as_millis().min(u128::from(timeout_ms)), current.state),
            });
        }
        sleep(POLL.min(limit - elapsed));
    }
}

pub fn confirm(
    index: u32,
    value: &str,
    want: &text::Held,
    old: Option<&text::Held>,
    texty: bool,
    mut read: impl FnMut() -> Option<text::Held>,
) -> Result<(), Failure> {
    let mut now = None;
    after(
        || {
            now = read();
            Ok(Check::new(now.as_ref().is_some_and(|now| text::holds(want, now)), ""))
        },
        crate::activity::SETTLE_MAX.as_millis() as u32,
        crate::cancellation::wait,
        crate::cancellation::cancelled,
    )?;
    let message = match now {
        Some(now) if text::holds(want, &now) => return Ok(()),
        Some(now) if texty && Some(&now) == old => {
            format!(
                "element {index} did not take the value (it still reads {:?}); click it and use typeText or paste",
                tree::clip(&now.shown(), 80)
            )
        }
        Some(now) => {
            format!("element {index} reads {:?} after the write, not {value:?}; observe it before retrying", tree::clip(&now.shown(), 80))
        }
        None => format!("element {index}'s value could not be read back after the write, so it is unconfirmed; observe it before retrying"),
    };
    Err(Failure::new(ErrorCode::ActionFailed, message))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::ErrorCode;

    #[test]
    fn a_condition_already_met_skips_the_action() {
        assert_eq!(before(Check::new(false, "element 4 is still present")), None);
        let outcome = before(Check::new(true, "element 4 is gone")).unwrap();
        assert_eq!(outcome.status, OutcomeStatus::Already);
        assert_eq!(outcome.detail, "element 4 is gone before the action, so it was not sent");
    }

    #[test]
    fn verifies_once_the_condition_holds() {
        let mut polls = 0;
        let outcome = after(
            || {
                polls += 1;
                Ok(if polls < 3 { Check::new(false, "element 4 is still present") } else { Check::new(true, "element 4 is gone") })
            },
            2_000,
            |_| {},
            || false,
        )
        .unwrap();
        assert_eq!(polls, 3);
        assert_eq!(outcome, Outcome { status: OutcomeStatus::Verified, detail: "element 4 is gone".into() });
    }

    #[test]
    fn reports_the_last_state_when_the_condition_never_holds() {
        let mut slept = Duration::ZERO;
        let outcome = after(
            || Ok(Check::new(false, "element 4 is still present")),
            30,
            |d| {
                slept += d;
                std::thread::sleep(d);
            },
            || false,
        )
        .unwrap();
        assert_eq!(outcome.status, OutcomeStatus::Unmet);
        assert!(outcome.detail.starts_with("after "), "{}", outcome.detail);
        assert!(outcome.detail.ends_with(" ms, element 4 is still present"), "{}", outcome.detail);
        assert!(slept <= Duration::from_millis(30));
    }

    #[test]
    fn cancellation_and_errors_stop_polling() {
        let outcome = after(|| Ok(Check::new(false, "no window titled \"Save\" is open")), 10_000, |_| panic!("slept"), || true).unwrap();
        assert_eq!(outcome.status, OutcomeStatus::Unmet);
        let error = after(|| Err(Failure::new(ErrorCode::BadIndex, "gone")), 10_000, |_| {}, || false).unwrap_err();
        assert_eq!(error.code, ErrorCode::BadIndex);
    }
}
