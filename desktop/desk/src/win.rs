mod apps;
mod capture;
mod clipboard;
mod events;
mod input;
mod menus;
mod uia;

use crate::activity::Registry;
use crate::cancellation;
use crate::outcome;
use crate::protocol::*;
use crate::text;
use crate::tree::{self, Item, Key, Locator, Props, ROOT};
use crate::walk::{self, Walk, WalkAt, MAX_DEPTH, MAX_TREE_CHARS};
use apps::App;
use events::{Events, Notices};
use input::Foreground;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};
use uia::El;
use windows::Win32::Foundation::{HWND, POINT};
use windows::Win32::UI::HiDpi::{SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};
use windows::Win32::UI::WindowsAndMessaging::WindowFromPoint;

type Node = walk::Node<El>;
type Snapshot = walk::Snapshot<El>;

const NOWHERE: Rect = Rect { x: 0.0, y: 0.0, w: 0.0, h: 0.0 };
const SELECTS: &[&str] = &["AXRow", "AXCell", "AXOutlineRow", "AXListItem"];
const TEXT_ROLES: &[&str] = &["AXTextField", "AXTextArea", "AXComboBox"];

static AWARE: std::sync::Once = std::sync::Once::new();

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

fn center(f: Rect) -> Point {
    Point { x: f.x + f.w / 2.0, y: f.y + f.h / 2.0 }
}

fn ancestors(e: &El, mut visit: impl FnMut(&El) -> Option<bool>) -> bool {
    let mut current = Some(e.clone());
    for _ in 0..MAX_DEPTH {
        let Some(c) = current else { return false };
        if let Some(answer) = visit(&c) {
            return answer;
        }
        current = c.parent();
    }
    false
}

fn within(hit: &El, target: &El) -> bool {
    ancestors(hit, |c| (c == target).then_some(true))
}

fn in_web(e: &El) -> bool {
    ancestors(e, |c| match c.role().as_str() {
        "AXWebArea" => Some(true),
        "AXWindow" => Some(false),
        _ => None,
    })
}

fn is_menu_item(e: &El) -> bool {
    e.role() == "AXMenuItem"
}

fn simulate(e: &El) -> bool {
    if is_menu_item(e) {
        return false;
    }
    if !e.actions().iter().any(|a| a == "AXPress") {
        return true;
    }
    SELECTS.contains(&e.role().as_str()) || in_web(e)
}

fn describe(e: &El) -> String {
    let role = e.role();
    let role = role.trim_start_matches("AX");
    match e.name() {
        Some(n) => format!("{role} \"{}\"", tree::clip(&n, 40)),
        None => role.to_string(),
    }
}

fn visible_rect(e: &El, f: Rect, window: Rect) -> Option<Rect> {
    let mut clips = vec![];
    let mut base = walk::EVERYWHERE;
    ancestors(e, |c| {
        if c == e {
            return None;
        }
        let role = c.role();
        if role == "AXWindow" {
            base = c.frame().unwrap_or(window);
            return Some(true);
        }
        if walk::CLIPS.contains(&role.as_str()) {
            clips.push((role, c.frame()));
        }
        None
    });
    let clip = clips.iter().rev().fold(base, |c, (role, f)| walk::narrow(c, role, *f));
    tree::visible(f, clip)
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

struct Field {
    element: El,
    value: String,
    selection: Option<(usize, usize)>,
}

fn focused(pid: i32) -> Option<El> {
    uia::focused().filter(|e| e.pid() == Some(pid))
}

fn field(pid: i32) -> Option<Field> {
    let element = focused(pid)?;
    let value = element.value()?;
    let selection = element.selection();
    Some(Field { element, value, selection })
}

fn paste(pid: i32, s: &str, format: PasteFormat) -> Result<(), Failure> {
    if focused(pid).is_some_and(|e| e.secure()) {
        return Err(fail(ErrorCode::ActionFailed, crate::pasteboard::PASSWORD_PASTE));
    }
    let before = field(pid);
    let pasted = text::expected(s, format);
    let mut check = || {
        use crate::pasteboard::Check;
        match (&before, field(pid)) {
            (Some(b), Some(now))
                if now.element == b.element && pasted.iter().any(|p| text::inserted(&b.value, b.selection, &now.value, p)) =>
            {
                Check::Landed
            }
            (Some(_), Some(_)) => Check::NotYet,
            _ => Check::Unreadable,
        }
    };
    let board = clipboard::Board::new()?;
    crate::pasteboard::paste(&board, s, format, input::ctrl_v, &mut check, &active)
}

#[derive(Default)]
pub struct Desk {
    cache: HashMap<i32, Snapshot>,
    touched: HashMap<i32, Instant>,
    activity: Arc<Registry>,
    events: Option<Events>,
    ready: HashSet<i32>,
}

impl Desk {
    pub fn handle(&mut self, cmd: Command, pace: &mut dyn FnMut(u32, Point) -> Result<(), Failure>) -> Reply {
        AWARE.call_once(|| {
            let _ = unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        });
        uia::refresh();
        if matches!(cmd, Command::Observe { .. } | Command::Act { .. } | Command::PressMenu { .. }) && self.events.is_none() {
            match Events::begin(Arc::clone(&self.activity)) {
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
                apps::resolve(&app, |a| apps::window(a, selected).map(drop))
                    .and_then(|a| self.observe(&a, screenshot, diff, tree, selected))
                    .map(Reply::Observation)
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

    fn wait_for_user(&self, app: &App, observing: bool) -> Result<(), Failure> {
        self.activity.wait_for_user(app.pid, &app.name, observing, || self.events.as_ref().map_or(Ok(()), Events::check))
    }

    fn enable(&mut self, app: &App, w: &El) -> Result<(), Failure> {
        if self.ready.contains(&app.pid) {
            return Ok(());
        }
        let required = apps::electron(app);
        let cancelled = || fail(ErrorCode::ActionFailed, "Accessibility enablement cancelled");
        for attempt in 0..=10 {
            if cancellation::cancelled() {
                return Err(cancelled());
            }
            let ready = uia::web_ready(w, required);
            if cancellation::cancelled() {
                return Err(cancelled());
            }
            if ready == Some(true) || (!required && ready.is_none()) {
                self.ready.insert(app.pid);
                return Ok(());
            }
            if attempt < 10 {
                cancellation::wait(Duration::from_millis(100));
            }
        }
        if required {
            return Err(fail(ErrorCode::ActionFailed, "Electron accessibility content is not ready; observe again"));
        }
        self.ready.insert(app.pid);
        Ok(())
    }

    fn observe(&mut self, app: &App, shot: bool, diff: bool, with_tree: bool, selected: Option<u32>) -> Result<Observation, Failure> {
        if !with_tree && !shot {
            return Err(fail(ErrorCode::BadRequest, "observe needs the tree, a screenshot or both"));
        }
        self.activity.session(app.pid, true);
        self.wait_for_user(app, true)?;
        let observed_at = Instant::now();
        if let Some(at) = self.touched.remove(&app.pid) {
            let w = El::window(apps::window(app, selected)?)?;
            walk::settle(at, Some(&self.notices(app.pid).last), pump, interrupted, || uia::busy(&w));
            uia::refresh();
        }
        let hwnd = apps::window(app, selected)?;
        let w = El::window(hwnd)?;
        let win = apps::id(hwnd);
        let f = apps::frame(hwnd).unwrap_or(NOWHERE);
        if !with_tree {
            return self.glance(app, hwnd, &w, selected, observed_at);
        }
        let others = apps::popups(app.pid, hwnd);
        let panels: Vec<Rect> = others.iter().filter_map(|p| apps::frame(*p)).collect();
        self.enable(app, &w)?;
        let _ = self.notices(app.pid);
        let mut prev = self.cache.remove(&app.pid).filter(|s| s.window == win);
        let mut walk = Walk::new(uia::Source, prev.as_mut().map(|p| std::mem::take(&mut p.ids)).unwrap_or_default(), f);
        let mut items = vec![];
        let extras: Vec<El> = others.iter().filter_map(|p| El::window(*p).ok()).collect();
        if !extras.is_empty() {
            items.push(Item::leaf(Key::Section(0), "Open menus and other windows of this app:".into()));
            for o in &extras {
                let n = uia::complete(o, uia::fetch(o));
                walk.ancestors = vec![];
                walk.visit(o, n, WalkAt { depth: 0, anchor: ROOT, clip: walk::EVERYWHERE, at: Locator::ROOT }, true, &mut items);
            }
            items.push(Item::leaf(Key::Section(1), format!("Window \"{}\":", tree::clip(&apps::title(hwnd), 80))));
        }
        let kids = w.children();
        walk.ancestors = vec![w.clone()];
        walk.children(
            &kids,
            None,
            WalkAt { depth: 0, anchor: ROOT, clip: if f.w > 0.0 && f.h > 0.0 { f } else { walk::EVERYWHERE }, at: Locator::ROOT },
            false,
            &mut items,
        );
        let moved = walk.finish(&mut items, El::dead);
        let (mut lines, cut) = tree::layout(&items, MAX_TREE_CHARS);
        if let Some(focus) = focused(app.pid) {
            walk::focus_lines(
                &mut lines,
                &walk.elements,
                &focus,
                || uia::complete(&focus, uia::fetch(&focus)).props.describe().0,
                || focus.selected_text(),
            );
        }
        let (screenshot, screenshot_error) = if shot {
            match capture::window(hwnd, f, &panels) {
                Ok(shot) => (Some(shot), None),
                Err(error) => (None, Some(error.message)),
            }
        } else {
            (None, None)
        };
        let rendered = tree::render(&lines, prev.as_ref().filter(|_| diff).map(|p| &p.lines), &moved);
        let obs = Observation {
            app: app.name.clone(),
            bundle_id: app.bundle.clone(),
            pid: app.pid,
            window: apps::title(hwnd),
            window_id: win,
            frame: f,
            elements: lines.iter().filter(|(k, _)| matches!(k, Key::Element(_))).count() as u32,
            truncated: walk.truncated || cut,
            diffed: rendered.diffed,
            tree: rendered.tree,
            removed: rendered.removed,
            screenshot,
            screenshot_error,
        };
        self.cache.insert(app.pid, walk.snapshot(win, w, f, lines.into_iter().collect(), selected));
        self.activity.clear(app.pid, observed_at);
        Ok(obs)
    }

    fn glance(&mut self, app: &App, hwnd: HWND, w: &El, selected: Option<u32>, observed_at: Instant) -> Result<Observation, Failure> {
        let win = apps::id(hwnd);
        let f = apps::frame(hwnd).unwrap_or(NOWHERE);
        let panels: Vec<Rect> = apps::popups(app.pid, hwnd).iter().filter_map(|p| apps::frame(*p)).collect();
        let screenshot = capture::window(hwnd, f, &panels)?;
        match self.cache.get_mut(&app.pid) {
            Some(snapshot) if snapshot.window == win && snapshot.selected == selected => {
                snapshot.window_element = w.clone();
                snapshot.frame = f;
            }
            _ => {
                self.cache.insert(app.pid, Snapshot::unseen(win, w.clone(), f, selected));
            }
        }
        self.activity.clear(app.pid, observed_at);
        Ok(Observation {
            app: app.name.clone(),
            bundle_id: app.bundle.clone(),
            pid: app.pid,
            window: apps::title(hwnd),
            window_id: win,
            frame: f,
            elements: 0,
            truncated: false,
            diffed: false,
            tree: String::new(),
            removed: vec![],
            screenshot: Some(screenshot),
            screenshot_error: None,
        })
    }

    fn act(
        &mut self,
        query: &str,
        actions: &[Action],
        observe: Option<(bool, bool)>,
        mut pace: Option<&mut dyn FnMut(u32, Point) -> Result<(), Failure>>,
        selected: Option<u32>,
        expect: Option<&Expect>,
    ) -> Result<Reply, Failure> {
        let app = apps::resolve(query, |a| apps::window(a, selected).map(drop))?;
        let Some(snapshot) = self.cache.get(&app.pid) else {
            return Err(fail(ErrorCode::BadIndex, "Observe this app before acting; its previous observation is no longer available"));
        };
        if snapshot.selected != selected {
            return Err(fail(ErrorCode::BadIndex, "The latest observation was of a different window; observe this window before acting"));
        }
        let hwnd = apps::window(&app, selected)?;
        self.validate_window(&app)?;
        let already = match expect {
            Some(expect) => outcome::before(self.condition(&app, &expect.condition)?),
            None => None,
        };
        let actions = if already.is_some() { &actions[..0] } else { actions };
        let notices = self.notices(app.pid);
        let mut foreground = actions.iter().any(|a| !matches!(a, Action::Wait { .. })).then(Foreground::begin);
        let mut completed = 0;
        let mut failure = None;
        let mut previous = Instant::now();
        for (i, a) in actions.iter().enumerate() {
            if i > 0 && !matches!(a, Action::Wait { .. }) && !matches!(actions[i - 1], Action::Wait { .. }) {
                walk::quiet(
                    previous,
                    &notices.last,
                    pump,
                    interrupted,
                    Duration::from_millis(60),
                    Duration::from_millis(120),
                    Duration::from_millis(800),
                );
            }
            uia::refresh();
            let paced = self
                .wait_for_user(&app, false)
                .and_then(|_| self.validate_window(&app))
                .and_then(|_| self.check_menu(app.pid, hwnd, a))
                .and_then(|_| self.front(app.pid, hwnd, foreground.as_ref(), a))
                .and_then(|_| match pace.as_mut() {
                    Some(p) => match self.aim(app.pid, hwnd, a) {
                        Ok(Some(at)) => p(i as u32, at),
                        Ok(None) => Ok(()),
                        Err(e) => Err(e),
                    },
                    None => Ok(()),
                });
            if let Err(mut e) = paced.and_then(|_| self.validate_window(&app)).and_then(|_| self.step(&app, hwnd, foreground.as_ref(), a)) {
                e.action = Some(i as u32);
                failure = Some(e);
                break;
            }
            completed += 1;
            previous = Instant::now();
        }
        if let Some(guard) = foreground.take() {
            guard.finish();
        }
        let outcome = match (already, expect) {
            (Some(already), _) => Some(already),
            (None, Some(expect)) if failure.is_none() => {
                match outcome::after(
                    || self.condition(&app, &expect.condition),
                    expect.timeout_ms.unwrap_or(outcome::DEFAULT_TIMEOUT_MS),
                    cancellation::wait,
                    cancellation::cancelled,
                ) {
                    Ok(outcome) => Some(outcome),
                    Err(mut error) => {
                        error.message = format!("The actions were sent, but checking the expected outcome failed: {}", error.message);
                        failure = Some(error);
                        None
                    }
                }
            }
            _ => None,
        };
        let attempted = (completed as usize + 1).min(actions.len());
        if actions[..attempted].iter().any(|a| !matches!(a, Action::Wait { .. })) {
            self.touched.insert(app.pid, Instant::now());
        }
        let (observation, observation_failure) = match observe {
            Some((shot, diff)) => match self.observe(&app, shot, diff, true, selected) {
                Ok(observation) => (Some(observation), None),
                Err(error) => (None, Some(error)),
            },
            None => (None, None),
        };
        Ok(Reply::Acted { completed, failure, observation, observation_failure, outcome })
    }

    fn condition(&self, app: &App, condition: &Condition) -> Result<outcome::Check, Failure> {
        let pid = app.pid;
        let live = |index: u32| -> Result<Option<El>, Failure> {
            let observed = self
                .cache
                .get(&pid)
                .and_then(|s| s.observed(index))
                .ok_or_else(|| fail(ErrorCode::BadIndex, format!("no element {index} in the latest observation; observe again")))?;
            match self.element(pid, index) {
                Ok(e) => Ok(Some(e)),
                Err(e) if e.code == ErrorCode::BadIndex && !cancellation::cancelled() && observed.dead() => Ok(None),
                Err(e) => Err(e),
            }
        };
        outcome::condition(condition, live, El::secure, El::held, || Ok(apps::titles(pid)))
    }

    fn validate_window(&self, app: &App) -> Result<(), Failure> {
        active()?;
        let snapshot = self.cache.get(&app.pid).ok_or_else(|| fail(ErrorCode::BadIndex, "Observe before acting"))?;
        let hwnd = apps::window(app, snapshot.selected)?;
        if !snapshot.matches_window(&El::window(hwnd)?, apps::id(hwnd), apps::frame(hwnd)) {
            return Err(fail(ErrorCode::BadIndex, "The window changed or moved; observe again before acting"));
        }
        Ok(())
    }

    fn element(&self, pid: i32, index: u32) -> Result<El, Failure> {
        let s = self.cache.get(&pid).ok_or_else(|| fail(ErrorCode::BadIndex, "observe first"))?;
        s.element(index, || (s.window_element.children(), popups(pid, apps::handle(s.window))), El::dead, |_| None, uia::fetch)
    }

    fn point(&self, pid: i32, t: Target) -> Result<Point, Failure> {
        let window = self.cache.get(&pid).map(|s| s.frame);
        match t {
            Target::Point(p) => {
                let o = window.unwrap_or(NOWHERE);
                Ok(Point { x: o.x + p.x, y: o.y + p.y })
            }
            Target::Index(i) => {
                let e = self.element(pid, i)?;
                let visible = || {
                    let f = e.frame().ok_or_else(|| fail(ErrorCode::BadIndex, format!("element {i} has no frame")))?;
                    Ok::<_, Failure>(window.map_or(Some(f), |w| visible_rect(&e, f, w)))
                };
                let r = match visible()? {
                    Some(r) => r,
                    None => {
                        let scrolled = e.perform("AXScrollToVisible");
                        cancellation::wait(Duration::from_millis(250));
                        visible()?.ok_or_else(|| {
                            let why = scrolled.err().map(|e| format!(" ({})", e.message)).unwrap_or_default();
                            fail(
                                ErrorCode::ActionFailed,
                                format!(
                                    "element {i} is offscreen and could not be scrolled into view{why}; scroll toward it and observe again"
                                ),
                            )
                        })?
                    }
                };
                walk::clickable_point(r, i, uia::at, |hit| within(hit, &e), describe)
            }
        }
    }

    fn check_menu(&self, pid: i32, hwnd: HWND, action: &Action) -> Result<(), Failure> {
        crate::menu::check_action(
            action,
            |index| {
                let element = self.element(pid, index)?;
                Ok(is_menu_item(&element) && element.actions().iter().any(|a| a == "AXPress"))
            },
            || {
                let snapshot = self.cache.get(&pid).ok_or_else(|| fail(ErrorCode::BadIndex, "Observe before acting"))?;
                Ok(menu_open(pid, hwnd, &snapshot.popups))
            },
        )
    }

    fn pressed(&self, pid: i32, index: u32) -> Result<Option<El>, Failure> {
        let e = self.element(pid, index)?;
        let can_press = e.actions().iter().any(|a| a == "AXPress");
        let menu_item = is_menu_item(&e);
        if menu_item && !can_press {
            return Err(fail(ErrorCode::ActionFailed, "Menu item no longer supports AXPress; observe again"));
        }
        Ok((can_press && (menu_item || !simulate(&e) || e.frame().is_none())).then_some(e))
    }

    fn front(&self, pid: i32, hwnd: HWND, foreground: Option<&Foreground>, a: &Action) -> Result<(), Failure> {
        let pointer = match a {
            Action::Click { target: Target::Index(i), button: Button::Left, count: 1, modifiers, hold_ms: 0 }
                if modifiers.is_empty() && self.pressed(pid, *i)?.is_some() =>
            {
                return Ok(());
            }
            Action::Click { .. } | Action::Scroll { .. } | Action::Drag { .. } => true,
            Action::TypeText { .. } | Action::Paste { .. } | Action::PressKey { .. } => false,
            _ => return Ok(()),
        };
        foreground.map_or(Ok(()), |f| f.bring(hwnd, pointer))
    }

    fn aim(&self, pid: i32, hwnd: HWND, a: &Action) -> Result<Option<Point>, Failure> {
        match a {
            Action::Click { target: Target::Index(i), button: Button::Left, count: 1, modifiers, hold_ms: 0 }
                if modifiers.is_empty() && self.pressed(pid, *i)?.is_some() =>
            {
                Ok(None)
            }
            Action::Click { target, .. } | Action::Scroll { target: Some(target), .. } => self.point(pid, *target).map(Some),
            Action::Scroll { target: None, .. } => Ok(Some(center(apps::frame(hwnd).unwrap_or(NOWHERE)))),
            Action::Drag { from, .. } => self.point(pid, Target::Point(*from)).map(Some),
            _ => Ok(None),
        }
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
        let texty = TEXT_ROLES.contains(&e.role().as_str());
        active()?;
        let want = e.write(value, index)?;
        outcome::confirm(index, value, &want, old.as_ref(), texty, || e.held())?;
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

    fn step(&self, app: &App, hwnd: HWND, foreground: Option<&Foreground>, a: &Action) -> Result<(), Failure> {
        let pid = app.pid;
        match a {
            Action::Click { target: Target::Index(i), button: Button::Left, count: 1, modifiers, hold_ms: 0 } if modifiers.is_empty() => {
                if let Some(e) = self.pressed(pid, *i)? {
                    return e.perform("AXPress");
                }
                let p = self.point(pid, Target::Index(*i))?;
                reach(pid, p)?;
                input::click(p, Button::Left, 1, &[], 0)
            }
            Action::Click { target, button, count, modifiers, hold_ms } => {
                let p = self.point(pid, *target)?;
                reach(pid, p)?;
                input::click(p, *button, *count, modifiers, *hold_ms)
            }
            Action::TypeText { text } => {
                keyboard(pid)?;
                input::type_text(text)
            }
            Action::Paste { text, format } => {
                keyboard(pid)?;
                paste(pid, text, *format)
            }
            Action::SelectText { index, text: wanted, prefix, suffix, selection } => {
                if self.cache.get(&pid).is_some_and(|snapshot| snapshot.markers.contains_key(index)) {
                    return Err(fail(ErrorCode::ActionFailed, walk::MARKER_SELECTION));
                }
                let e = self.element(pid, *index)?;
                if e.secure() {
                    return Err(fail(
                        ErrorCode::ActionFailed,
                        "The element is a password field; its text is never read, so selectText is unavailable",
                    ));
                }
                let value = e.value().ok_or_else(|| fail(ErrorCode::ActionFailed, "The element's text value could not be read"))?;
                let observed = self.cache.get(&pid).and_then(|s| s.text.get(index));
                let range = text::observed_selection_range(&value, observed, wanted, prefix, suffix, *selection)
                    .map_err(|message| fail(ErrorCode::ActionFailed, message))?;
                active()?;
                e.select_range(range[0], range[1])
            }
            Action::PressKey { key, hold_ms } => {
                keyboard(pid)?;
                input::press_key(key, *hold_ms)
            }
            Action::Scroll { target, direction, amount } => {
                let window = apps::frame(hwnd).unwrap_or(NOWHERE);
                let mut viewport = None;
                if let Amount::Pages(n) = amount {
                    let area = match target {
                        Some(Target::Index(i)) => self.element(pid, *i)?.scroller(),
                        Some(t) => uia::at(self.point(pid, *t)?).and_then(|e| e.scroller()),
                        None => uia::at(center(window)).and_then(|e| e.scroller()),
                    };
                    if let Some(area) = area {
                        viewport = area.frame();
                        if area.scroll_pages(*direction, *n)? {
                            return Ok(());
                        }
                    }
                }
                let p = match target {
                    Some(t) => self.point(pid, *t)?,
                    None => center(window),
                };
                let view = match target {
                    Some(Target::Index(i)) => self.element(pid, *i)?.frame(),
                    _ => apps::frame(hwnd),
                }
                .unwrap_or(Rect { x: 0.0, y: 0.0, w: 600.0, h: 600.0 });
                reach(pid, p)?;
                input::scroll(p, *direction, walk::scroll_pixels(*amount, *direction, viewport, view))
            }
            Action::Drag { from, to } => {
                let (a, b) = (self.point(pid, Target::Point(*from))?, self.point(pid, Target::Point(*to))?);
                reach(pid, a)?;
                input::drag(a, b)
            }
            Action::SetValue { index, value, submit } => self.set_value(pid, hwnd, foreground, *index, value, *submit),
            Action::Perform { index, action } => {
                let name = if action.starts_with("AX") { action.clone() } else { format!("AX{action}") };
                let element = self.element(pid, *index)?;
                let listed = element.actions();
                if !listed.contains(&name) {
                    return Err(fail(
                        ErrorCode::ActionFailed,
                        format!("action {name} is not listed for element {index}; listed actions: {}", listed.join(", ")),
                    ));
                }
                element.perform(&name)
            }
            Action::Raise => match foreground {
                Some(f) => {
                    f.raise();
                    f.bring(hwnd, false)
                }
                None => Ok(()),
            },
            Action::Wait { ms } => {
                cancellation::wait(Duration::from_millis((*ms).min(10_000) as u64));
                Ok(())
            }
        }
    }
}
