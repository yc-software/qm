mod apps;
mod capture;
mod clipboard;
mod events;
mod input;
mod menus;
mod uia;

use crate::activity;
use crate::cancellation;
use crate::drive::{self, App, Element, Platform, Shown};
use crate::protocol::*;
use crate::text;
use crate::tree::{self, Props};
use crate::walk::{self, MAX_DEPTH};
use events::{Events, Notices};
use input::Foreground;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};
use uia::El;
use windows::Win32::Foundation::{HWND, POINT, RPC_E_CHANGED_MODE};
use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};
use windows::Win32::UI::HiDpi::{SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};
use windows::Win32::UI::WindowsAndMessaging::WindowFromPoint;

type Node = walk::Node<El>;

thread_local! {
    static STARTED: std::cell::OnceCell<Result<(), String>> = const { std::cell::OnceCell::new() };
}

fn fail(code: ErrorCode, m: impl Into<String>) -> Failure {
    Failure::new(code, m)
}

fn active() -> Result<(), Failure> {
    if cancellation::cancelled() {
        Err(fail(ErrorCode::ActionFailed, "Computer action cancelled"))
    } else {
        Ok(())
    }
}

fn pump() {
    cancellation::wait(Duration::from_millis(50));
}

fn interrupted() -> bool {
    active().is_err()
}

fn start() -> Result<(), Failure> {
    STARTED
        .with(|started| {
            started
                .get_or_init(|| unsafe {
                    let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
                    let joined = CoInitializeEx(None, COINIT_MULTITHREADED);
                    if joined.is_ok() || joined == RPC_E_CHANGED_MODE {
                        Ok(())
                    } else {
                        Err(windows::core::Error::from(joined).message())
                    }
                })
                .clone()
        })
        .map_err(|m| fail(ErrorCode::ActionFailed, format!("UI Automation is unavailable: {m}")))
}

fn permissions() -> Reply {
    Reply::Permissions {
        accessibility: true,
        screen_recording: true,
        input_monitoring: true,
        binary: std::env::current_exe().map(|p| p.display().to_string()).unwrap_or_default(),
        help: "Windows asks for no permission to read apps, send input or capture the screen. Apps running as administrator \
cannot be observed or driven unless QM also runs as administrator (User Interface Privilege Isolation)."
            .to_string(),
    }
}

fn reach(pid: i32, p: Point) -> Result<(), Failure> {
    let hwnd = unsafe { WindowFromPoint(POINT { x: p.x.round() as i32, y: p.y.round() as i32 }) };
    if apps::owner_pid(apps::root(hwnd)) == pid {
        Ok(())
    } else {
        Err(fail(ErrorCode::ActionFailed, "Another window covers the target point; observe again"))
    }
}

fn keyboard(pid: i32) -> Result<(), Failure> {
    if apps::owner_pid(apps::foreground()) == pid {
        Ok(())
    } else {
        Err(fail(ErrorCode::ActionFailed, "The focused element changed while preparing keyboard input; observe again"))
    }
}

fn menu_open(pid: i32, hwnd: HWND, buttons: &[El]) -> bool {
    input::menu_mode(hwnd)
        || apps::popups(pid, hwnd).into_iter().any(|p| apps::class(p) == "#32768" || El::window(p).is_ok_and(|e| e.role() == "AXMenu"))
        || buttons.iter().any(|b| b.actions().iter().any(|a| a == "AXCollapse"))
}

fn popups(pid: i32, hwnd: HWND) -> Vec<El> {
    apps::popups(pid, hwnd).into_iter().filter_map(|p| El::window(p).ok()).collect()
}

fn focused(pid: i32) -> Option<El> {
    uia::focused().filter(|e| e.pid() == Some(pid))
}

fn field(pid: i32) -> Option<crate::pasteboard::Field<El>> {
    let element = focused(pid)?;
    let value = element.value()?;
    let selection = element.selection();
    Some(crate::pasteboard::Field { element, value, selection })
}

fn paste(pid: i32, s: &str, format: PasteFormat) -> Result<(), Failure> {
    if focused(pid).is_some_and(|e| e.secure()) {
        return Err(fail(ErrorCode::ActionFailed, crate::pasteboard::PASSWORD_PASTE));
    }
    let board = clipboard::Board::new()?;
    crate::pasteboard::paste(&board, s, format, input::ctrl_v, || field(pid), &active)
}

pub fn run(args: &[String]) -> Result<(), String> {
    let (program, rest) = args.split_first().ok_or("usage: desk run -- <program> [arguments]")?;
    let job = apps::contain()?;
    let status = std::process::Command::new(program).args(rest).status().map_err(|e| format!("could not start {program}: {e}"))?;
    if let Err(e) = apps::release(job) {
        eprintln!("desk could not let processes {program} started outlive it: {}", e.message());
    }
    std::process::exit(status.code().unwrap_or(1))
}

#[derive(Default)]
pub struct Desk {
    core: drive::Core<El>,
    events: Option<Events>,
    ready: HashSet<i32>,
}

impl Desk {
    pub fn handle(&mut self, cmd: Command, pace: &mut dyn FnMut(u32, Point) -> Result<(), Failure>) -> Reply {
        if let Err(error) = start() {
            return Reply::Error(error);
        }
        uia::refresh();
        if matches!(cmd, Command::Observe { .. } | Command::Act { .. } | Command::PressMenu { .. }) && self.events.is_none() {
            match Events::begin(Arc::clone(&self.core.activity)) {
                Ok(events) => self.events = Some(events),
                Err(error) => return Reply::Error(error),
            }
        }
        let r = match cmd {
            Command::Permissions { .. } => Ok(permissions()),
            Command::Apps => apps::list(),
            Command::Windows { app } => apps::reply(&app),
            Command::MenuBar { app } => menus::reply(&app),
            Command::PressMenu { app, path } => menus::press(&app, &path),
            Command::Observe { app, screenshot, diff, tree, window: selected } => {
                self.resolve(&app, selected).and_then(|a| self.observe(&a, screenshot, diff, tree, selected)).map(Reply::Observation)
            }
            Command::Act { app, actions, observe, screenshot, pace: paced, diff, window: selected, expect } => {
                let pace = if paced { Some(pace) } else { None };
                self.act(&app, &actions, observe.then_some((screenshot, diff)), pace, selected, expect.as_ref())
            }
            Command::Arrived => Err(fail(ErrorCode::BadRequest, "arrived outside a paced act")),
        };
        r.unwrap_or_else(Reply::Error)
    }

    fn notices(&self, pid: i32) -> Arc<Notices> {
        self.events.as_ref().map(|events| events.notices(pid)).unwrap_or_default()
    }

    fn set_value(
        &self,
        pid: i32,
        hwnd: HWND,
        foreground: Option<&Foreground>,
        index: u32,
        value: &str,
        submit: Option<bool>,
    ) -> Result<(), Failure> {
        let e = self.element(pid, index)?;
        if e.secure() {
            return Err(fail(
                ErrorCode::ActionFailed,
                format!("element {index} is a password field; setValue never reads password fields, so it cannot verify them. Click it and use typeText"),
            ));
        }
        if !e.settable() {
            return Err(fail(
                ErrorCode::ActionFailed,
                format!("element {index}'s value cannot be set; click it and use typeText or paste, or use its controls"),
            ));
        }
        let old = e.held();
        let texty = drive::TEXT_ROLES.contains(&e.role().as_str());
        active()?;
        let want = e.write(value, index)?;
        crate::outcome::confirm(index, value, &want, old.as_ref(), texty, || e.held())?;
        if submit == Some(true) {
            if let Some(f) = foreground {
                f.bring(hwnd, false)?;
            }
            e.focus()?;
            keyboard(pid)?;
            if !e.focused() {
                return Err(fail(
                    ErrorCode::ActionFailed,
                    format!("element {index} does not have keyboard focus; observe it before continuing"),
                ));
            }
            input::press_key("return", 0)?;
        }
        Ok(())
    }
}

impl Platform for Desk {
    type El = El;
    type Window = HWND;
    type Guard = Foreground;
    type Source = uia::Source;

    fn core(&self) -> &drive::Core<El> {
        &self.core
    }

    fn core_mut(&mut self) -> &mut drive::Core<El> {
        &mut self.core
    }

    fn active(&self) -> Result<(), Failure> {
        active()
    }

    fn hooks(&self) -> Result<(), Failure> {
        self.events.as_ref().map_or(Ok(()), Events::check)
    }

    fn forget(&mut self, pid: i32) {
        self.ready.remove(&pid);
    }

    fn resolve(&self, query: &str, selected: Option<u32>) -> Result<App, Failure> {
        apps::resolve(query, |a| apps::window(a, selected).map(drop))
    }

    fn window(&self, app: &App, selected: Option<u32>) -> Result<HWND, Failure> {
        apps::window(app, selected)
    }

    fn shown(&self, hwnd: &HWND) -> Result<Shown<El>, Failure> {
        Ok(Shown { element: El::window(*hwnd)?, id: apps::id(*hwnd), frame: apps::frame(*hwnd) })
    }

    fn bounds(&self, hwnd: &HWND) -> Option<Rect> {
        apps::frame(*hwnd)
    }

    fn title(&self, hwnd: &HWND) -> String {
        apps::title(*hwnd)
    }

    fn extras(&self, pid: i32, window: u32, _element: &El) -> Vec<El> {
        popups(pid, apps::handle(window))
    }

    fn titles(&self, pid: i32) -> Result<Vec<String>, Failure> {
        Ok(apps::titles(pid))
    }

    fn capture(&self, pid: i32, hwnd: &HWND, frame: Rect, _extras: &[El]) -> Result<Screenshot, Failure> {
        capture::window(*hwnd, frame, &apps::popups(pid, *hwnd))
    }

    fn settle(&self, pid: i32, hwnd: &HWND, since: Instant) {
        if let Ok(w) = El::window(*hwnd) {
            activity::settle(since, Some(&self.notices(pid).last), pump, interrupted, || uia::busy(&w));
        }
        uia::refresh();
    }

    fn prepare(&mut self, app: &App, hwnd: &HWND) -> Result<(), Failure> {
        self.notices(app.pid);
        if self.ready.contains(&app.pid) {
            return Ok(());
        }
        let w = El::window(*hwnd)?;
        let required = apps::electron(app);
        walk::await_web_ready(required, || uia::web_ready(&w, required))?;
        self.ready.insert(app.pid);
        Ok(())
    }

    fn source(&mut self, _pid: i32) -> uia::Source {
        uia::Source
    }

    fn fetch(&self, e: &El) -> Node {
        uia::fetch(e)
    }

    fn focused(&self, pid: i32, _hwnd: &HWND) -> Option<El> {
        focused(pid)
    }

    fn hit(&self, _hwnd: &HWND, p: Point) -> Option<El> {
        uia::at(p)
    }

    fn perform(&self, _hwnd: &HWND, e: &El, action: &str) -> Result<(), Failure> {
        e.perform(action)
    }

    fn menu_open(&self, pid: i32, hwnd: &HWND, popups: &[El]) -> Result<bool, Failure> {
        Ok(menu_open(pid, *hwnd, popups))
    }

    fn scroller(&self, e: &El) -> Option<El> {
        e.scroller()
    }

    fn scroll_pages(&self, _hwnd: &HWND, area: &El, direction: Direction, pages: f64) -> Result<bool, Failure> {
        area.scroll_pages(direction, pages)
    }

    fn wheel(&self, pid: i32, _hwnd: &HWND, p: Point, direction: Direction, pixels: i32) -> Result<(), Failure> {
        reach(pid, p)?;
        input::scroll(p, direction, pixels)
    }

    fn begin(&self, _app: &App, _window: u32, actions: &[Action]) -> Result<Option<Foreground>, Failure> {
        Ok(actions.iter().any(|a| !matches!(a, Action::Wait { .. })).then(Foreground::begin))
    }

    fn pause(&self, pid: i32, previous: Instant) {
        activity::quiet(
            previous,
            &self.notices(pid).last,
            pump,
            interrupted,
            Duration::from_millis(60),
            Duration::from_millis(120),
            Duration::from_millis(800),
        );
    }

    fn before(&self, _pid: i32, _guard: &mut Option<Foreground>, _a: &Action) -> Result<(), Failure> {
        uia::refresh();
        Ok(())
    }

    fn front(&self, hwnd: &HWND, guard: Option<&Foreground>, a: &Action, pressed: bool) -> Result<(), Failure> {
        let pointer = match a {
            Action::Click { .. } if pressed => return Ok(()),
            Action::Click { .. } | Action::Scroll { .. } | Action::Drag { .. } => true,
            Action::TypeText { .. } | Action::Paste { .. } | Action::PressKey { .. } => false,
            _ => return Ok(()),
        };
        guard.map_or(Ok(()), |f| f.bring(*hwnd, pointer))
    }

    fn step(&self, app: &App, hwnd: &HWND, guard: Option<&Foreground>, a: &Action) -> Result<(), Failure> {
        let pid = app.pid;
        match a {
            Action::Click { target, button, count, modifiers, hold_ms } => {
                let p = self.point(pid, hwnd, *target)?;
                reach(pid, p)?;
                input::click(p, *button, *count, modifiers, *hold_ms)
            }
            Action::TypeText { text } => input::type_text(pid, text),
            Action::Paste { text, format } => {
                keyboard(pid)?;
                paste(pid, text, *format)
            }
            Action::SelectText { index, text: wanted, prefix, suffix, selection } => {
                let e = self.element(pid, *index)?;
                if e.secure() {
                    return Err(fail(
                        ErrorCode::ActionFailed,
                        "The element is a password field; its text is never read, so selectText is unavailable",
                    ));
                }
                let value = e.value().ok_or_else(|| fail(ErrorCode::ActionFailed, "The element's text value could not be read"))?;
                let observed = self.core.cache.get(&pid).and_then(|s| s.text.get(index));
                let range = text::observed_selection_range(&value, observed, wanted, prefix, suffix, *selection)
                    .map_err(|message| fail(ErrorCode::ActionFailed, message))?;
                active()?;
                e.select_range(&value, range)
            }
            Action::PressKey { key, hold_ms } => {
                keyboard(pid)?;
                input::press_key(key, *hold_ms)
            }
            Action::Drag { from, to } => {
                let (a, b) = (self.point(pid, hwnd, Target::Point(*from))?, self.point(pid, hwnd, Target::Point(*to))?);
                reach(pid, a)?;
                input::drag(a, b)
            }
            Action::SetValue { index, value, submit } => self.set_value(pid, *hwnd, guard, *index, value, *submit),
            Action::Raise => match guard {
                Some(f) => {
                    f.raise();
                    f.bring(*hwnd, false)
                }
                None => Ok(()),
            },
            Action::Perform { .. } | Action::Scroll { .. } | Action::Wait { .. } => Ok(()),
        }
    }

    fn finish(&self, guard: Foreground, _failure: &mut Option<Failure>) {
        guard.finish();
    }
}
