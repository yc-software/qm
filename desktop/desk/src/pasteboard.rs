use crate::protocol::{ErrorCode, Failure, PasteFormat};
use crate::text;
use std::time::{Duration, Instant};

const SHOW_TIMEOUT: Duration = Duration::from_secs(3);

pub const PASSWORD_PASTE: &str =
    "The focused field is a password field. paste never reads password fields, so it cannot confirm the paste; click the field and use typeText instead";
pub const CONCEALED_PASTE: &str = "The clipboard holds a concealed item, such as a password, so desk did not paste. Use typeText instead.";
pub const UNPRESERVED: &str = "Could not preserve the current clipboard; paste was not attempted.";
pub const CONFLICT: &str = "The clipboard changed during the paste, probably because the user copied something. \
The app may have pasted that instead of your text. Observe the app and check what was pasted before continuing.";

pub trait Board {
    type Saved;
    const SHORTCUT: &'static str;
    fn count(&self) -> isize;
    fn snapshot(&self) -> Result<(Self::Saved, isize), Failure>;
    fn write(&self, plain: &str, html: Option<&str>, expected: isize) -> Result<(Result<(), String>, isize), Failure>;
    fn restore(&self, saved: &Self::Saved, expected: isize) -> bool;
}

fn fail(code: ErrorCode, m: &str) -> Failure {
    Failure::new(code, m)
}

pub struct Field<E> {
    pub element: E,
    pub value: String,
    pub selection: Option<(usize, usize)>,
}

enum Check {
    Landed,
    NotYet,
    Unreadable,
}

fn uncertain(board: &impl Board, ours: isize, why: &str) -> Failure {
    if board.count() != ours {
        return fail(ErrorCode::PasteConflict, &format!("{why}. {CONFLICT}"));
    }
    fail(
        ErrorCode::ActionFailed,
        &format!(
            "desk could not confirm that the app pasted the text: {why}. The pasted text is still on the clipboard, and the user's previous clipboard was not restored, \
because restoring it now could let the app paste that instead. Observe the field to check what was pasted before continuing."
        ),
    )
}

pub fn paste<B: Board, E: PartialEq>(
    board: &B,
    text: &str,
    format: PasteFormat,
    ready: impl FnOnce() -> Result<(), Failure>,
    keystroke: impl FnOnce() -> Result<(), Failure>,
    field: impl Fn() -> Option<Field<E>>,
    interrupted: &dyn Fn() -> Result<(), Failure>,
) -> Result<(), Failure> {
    let before = field();
    let pasted = text::expected(text, format);
    let check = || match (&before, field()) {
        (Some(b), Some(now)) if now.element == b.element && pasted.iter().any(|p| text::inserted(&b.value, b.selection, &now.value, p)) => {
            Check::Landed
        }
        (Some(_), Some(_)) => Check::NotYet,
        _ => Check::Unreadable,
    };
    let (plain, html) = text::payload(text, format);
    let (saved, previous) = board.snapshot()?;
    interrupted()?;
    let (written, cleared) = board.write(&plain, html.as_deref(), previous)?;
    if let Err(detail) = written {
        let unrestored = if board.restore(&saved, cleared) { "" } else { ", and the previous clipboard could not be restored" };
        return Err(fail(ErrorCode::ActionFailed, &format!("Could not put the text on the clipboard{detail}{unrestored}.")));
    }
    let ours = cleared;
    if let Err(mut e) = ready() {
        if !board.restore(&saved, ours) {
            e.message = format!("{}; the previous clipboard could not be restored", e.message);
        }
        return Err(e);
    }
    if let Err(e) = keystroke() {
        return Err(uncertain(board, ours, &format!("sending {} failed ({})", B::SHORTCUT, e.message)));
    }

    let start = Instant::now();
    loop {
        crate::cancellation::wait(Duration::from_millis(100));
        if board.count() != ours {
            return Err(fail(ErrorCode::PasteConflict, CONFLICT));
        }
        if let Err(e) = interrupted() {
            return Err(uncertain(board, ours, &format!("the paste was interrupted after {} was sent ({})", B::SHORTCUT, e.message)));
        }
        match check() {
            Check::Landed => break,
            Check::Unreadable => return Err(uncertain(board, ours, "desk cannot read the text of the app's focused field")),
            Check::NotYet if start.elapsed() >= SHOW_TIMEOUT => {
                return Err(uncertain(board, ours, "the focused field does not show the pasted text"));
            }
            Check::NotYet => {}
        }
    }
    if !board.restore(&saved, ours) {
        return Err(fail(
            ErrorCode::ActionFailed,
            "The text was pasted, but the previous clipboard could not be restored. Check the clipboard before continuing.",
        ));
    }
    Ok(())
}
