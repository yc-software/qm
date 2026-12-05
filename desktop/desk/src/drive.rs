use crate::activity::Registry;
use crate::cancellation;
use crate::geometry;
use crate::outcome;
use crate::protocol::*;
use crate::text;
use crate::tree::{self, Item, Key, Locator, ROOT};
use crate::walk::{self, Snapshot, Walk, WalkAt, MAX_DEPTH, MAX_TREE_CHARS};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

const MENU_ITEMS: &[&str] = &["AXMenuItem", "AXMenuBarItem"];
pub const TEXT_ROLES: &[&str] = &["AXTextField", "AXTextArea", "AXComboBox"];
const NOWHERE: Rect = Rect { x: 0.0, y: 0.0, w: 0.0, h: 0.0 };

type Pace<'a> = Option<&'a mut dyn FnMut(u32, Point) -> Result<(), Failure>>;

fn fail(code: ErrorCode, m: impl Into<String>) -> Failure {
    Failure::new(code, m)
}

pub trait Element: Clone + PartialEq {
    const SELECTS: &'static [&'static str];
    fn role(&self) -> String;
    fn parent(&self) -> Option<Self>;
    fn children(&self) -> Vec<Self>;
    fn actions(&self) -> Vec<String>;
    fn frame(&self) -> Option<Rect>;
    fn label(&self) -> Option<String>;
    fn dead(&self) -> bool;
    fn secure(&self) -> bool;
    fn held(&self) -> Option<text::Held>;
    fn selected_text(&self) -> Option<String>;
    fn current(self) -> Self {
        self
    }
}

pub fn ancestors<E: Element>(e: &E, mut visit: impl FnMut(&E) -> Option<bool>) -> bool {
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

pub fn within<E: Element>(hit: &E, target: &E) -> bool {
    ancestors(hit, |c| (c == target).then_some(true))
}

fn in_web<E: Element>(e: &E) -> bool {
    ancestors(e, |c| match c.role().as_str() {
        "AXWebArea" => Some(true),
        "AXWindow" | "AXApplication" => Some(false),
        _ => None,
    })
}

pub fn is_menu_item<E: Element>(e: &E) -> bool {
    MENU_ITEMS.contains(&e.role().as_str())
}

pub fn simulate<E: Element>(e: &E) -> bool {
    if is_menu_item(e) {
        return false;
    }
    if !e.actions().iter().any(|a| a == "AXPress") {
        return true;
    }
    E::SELECTS.contains(&e.role().as_str()) || in_web(e)
}

pub fn describe<E: Element>(e: &E) -> String {
    let role = e.role();
    let role = role.trim_start_matches("AX");
    match e.label() {
        Some(n) => format!("{role} \"{}\"", tree::clip(&n, 40)),
        None => role.to_string(),
    }
}

pub fn visible_rect<E: Element>(e: &E, f: Rect, window: Rect) -> Option<Rect> {
    let mut clips = vec![];
    let mut base = window;
    let mut parent = e.parent();
    for _ in 0..MAX_DEPTH {
        let Some(p) = parent else { break };
        let role = p.role();
        match role.as_str() {
            "AXWindow" => {
                base = p.frame().unwrap_or(window);
                break;
            }
            "AXApplication" => {
                base = walk::EVERYWHERE;
                break;
            }
            _ if walk::CLIPS.contains(&role.as_str()) => clips.push((role, p.frame())),
            _ => {}
        }
        parent = p.parent();
    }
    let clip = clips.iter().rev().fold(base, |c, (role, f)| walk::narrow(c, role, *f));
    tree::visible(f, clip)
}

fn center(f: Option<Rect>) -> Point {
    let f = f.unwrap_or(NOWHERE);
    Point { x: f.x + f.w / 2.0, y: f.y + f.h / 2.0 }
}

pub struct App {
    pub name: String,
    pub bundle: Option<String>,
    pub pid: i32,
    pub active: bool,
    pub launched: Option<f64>,
    pub path: Option<PathBuf>,
}

impl App {
    pub fn info(self) -> AppInfo {
        AppInfo { name: self.name, bundle_id: self.bundle, pid: self.pid, active: self.active }
    }
}

pub fn select(apps: Vec<App>, query: &str, matches: impl Fn(&App) -> bool, missing: &str, unique: &str) -> Result<Option<App>, Failure> {
    let mut matches: Vec<_> = apps.into_iter().filter(|app| matches(app)).collect();
    if matches.len() > 1 {
        matches.sort_by_key(|app| app.pid);
        let candidates = matches
            .iter()
            .map(|app| {
                format!(
                    "{} (PID {}, {}, {})",
                    app.name,
                    app.pid,
                    app.bundle.as_deref().unwrap_or(missing),
                    app.path.as_ref().map(|path| path.display().to_string()).unwrap_or_else(|| "unknown path".into())
                )
            })
            .collect::<Vec<_>>()
            .join("; ");
        return Err(fail(
            ErrorCode::BadRequest,
            format!("Ambiguous app {query:?}: {candidates}. Use a unique {unique} or full application path, or close duplicate instances."),
        ));
    }
    Ok(matches.pop())
}

pub struct Lookup<Find, Open, Ready, Active, Pause> {
    pub find: Find,
    pub open: Open,
    pub ready: Ready,
    pub active: Active,
    pub pause: Pause,
}

pub fn resolve<Find, Open, Ready, Active, Pause>(query: &str, lookup: Lookup<Find, Open, Ready, Active, Pause>) -> Result<App, Failure>
where
    Find: Fn(Option<&Path>) -> Result<Option<App>, Failure>,
    Open: FnOnce(Option<&Path>) -> bool,
    Ready: Fn(&App) -> Result<(), Failure>,
    Active: Fn() -> Result<(), Failure>,
    Pause: Fn(),
{
    let path = if Path::new(query).is_absolute() {
        let path = std::fs::canonicalize(query)
            .map_err(|error| fail(ErrorCode::AppNotFound, format!("Cannot resolve app path {query}: {error}")))?;
        Some(match path.to_str().and_then(|text| text.strip_prefix("\\\\?\\")) {
            Some(text) => PathBuf::from(text),
            None => path,
        })
    } else {
        None
    };
    let mut found = (lookup.find)(path.as_deref())?;
    if found.is_none() && !(lookup.open)(path.as_deref()) {
        return Err(fail(ErrorCode::AppNotFound, format!("could not open {query}")));
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        (lookup.active)()?;
        let pending = match found.take() {
            Some(app) => match (lookup.ready)(&app) {
                Ok(()) => return Ok(app),
                Err(error) => error,
            },
            None => fail(ErrorCode::AppNotFound, format!("{query} did not start or exited before becoming ready")),
        };
        if Instant::now() >= deadline {
            return Err(pending);
        }
        (lookup.pause)();
        found = (lookup.find)(path.as_deref())?;
    }
}

pub struct Core<E> {
    pub cache: HashMap<i32, Snapshot<E>>,
    pub touched: HashMap<i32, Instant>,
    pub activity: Arc<Registry>,
    pub launches: HashMap<i32, Option<f64>>,
}

impl<E> Default for Core<E> {
    fn default() -> Self {
        Core { cache: HashMap::new(), touched: HashMap::new(), activity: Arc::default(), launches: HashMap::new() }
    }
}

pub struct Shown<E> {
    pub element: E,
    pub id: u32,
    pub frame: Option<Rect>,
}

pub trait Platform {
    type El: Element;
    type Window;
    type Guard;
    type Source: walk::Source<El = Self::El>;

    fn core(&self) -> &Core<Self::El>;
    fn core_mut(&mut self) -> &mut Core<Self::El>;
    fn active(&self) -> Result<(), Failure>;
    fn hooks(&self) -> Result<(), Failure>;
    fn forget(&mut self, pid: i32);

    fn resolve(&self, query: &str, selected: Option<u32>) -> Result<App, Failure>;
    fn window(&self, app: &App, selected: Option<u32>) -> Result<Self::Window, Failure>;
    fn shown(&self, w: &Self::Window) -> Result<Shown<Self::El>, Failure>;
    fn bounds(&self, w: &Self::Window) -> Option<Rect>;
    fn title(&self, w: &Self::Window) -> String;
    fn visible(&self, _id: u32) -> Result<(), Failure> {
        Ok(())
    }
    fn extras(&self, pid: i32, window: u32, element: &Self::El) -> Vec<Self::El>;
    fn titles(&self, pid: i32) -> Result<Vec<String>, Failure>;
    fn capture(&self, pid: i32, w: &Self::Window, frame: Rect, extras: &[Self::El]) -> Result<Screenshot, Failure>;

    fn settle(&self, pid: i32, w: &Self::Window, since: Instant);
    fn prepare(&mut self, app: &App, w: &Self::Window) -> Result<(), Failure>;
    fn source(&mut self, pid: i32) -> Self::Source;
    fn keep(&mut self, _pid: i32, _source: &mut Self::Source) {}
    fn fetch(&self, e: &Self::El) -> walk::Node<Self::El>;
    fn focused(&self, pid: i32, w: &Self::Window) -> Option<Self::El>;
    fn hit(&self, w: &Self::Window, p: Point) -> Option<Self::El>;
    fn perform(&self, w: &Self::Window, e: &Self::El, action: &str) -> Result<(), Failure>;
    fn menu_open(&self, pid: i32, w: &Self::Window, popups: &[Self::El]) -> Result<bool, Failure>;
    fn scroller(&self, e: &Self::El) -> Option<Self::El>;
    fn scroll_pages(&self, w: &Self::Window, area: &Self::El, direction: Direction, pages: f64) -> Result<bool, Failure>;
    fn wheel(&self, pid: i32, w: &Self::Window, p: Point, direction: Direction, pixels: i32) -> Result<(), Failure>;

    fn begin(&self, app: &App, window: u32, actions: &[Action]) -> Result<Option<Self::Guard>, Failure>;
    fn pause(&self, pid: i32, previous: Instant);
    fn before(&self, _pid: i32, _guard: &mut Option<Self::Guard>, _a: &Action) -> Result<(), Failure> {
        Ok(())
    }
    fn check(&self, _guard: Option<&Self::Guard>) -> Result<(), Failure> {
        Ok(())
    }
    fn front(&self, _w: &Self::Window, _guard: Option<&Self::Guard>, _a: &Action, _pressed: bool) -> Result<(), Failure> {
        Ok(())
    }
    fn step(&self, app: &App, w: &Self::Window, guard: Option<&Self::Guard>, a: &Action) -> Result<(), Failure>;
    fn finish(&self, guard: Self::Guard, failure: &mut Option<Failure>);
    fn cleanup(&self, _failure: &mut Option<Failure>) {}

    fn sync(&mut self, app: &App) {
        if self.core().launches.get(&app.pid) == Some(&app.launched) {
            return;
        }
        self.forget(app.pid);
        let core = self.core_mut();
        core.cache.remove(&app.pid);
        core.activity.session(app.pid, false);
        core.touched.remove(&app.pid);
        core.launches.insert(app.pid, app.launched);
    }

    fn wait_for_user(&self, app: &App, observing: bool) -> Result<(), Failure> {
        self.core().activity.wait_for_user(app.pid, &app.name, observing, || self.hooks())
    }

    fn observe(&mut self, app: &App, shot: bool, diff: bool, with_tree: bool, selected: Option<u32>) -> Result<Observation, Failure> {
        if !with_tree && !shot {
            return Err(fail(ErrorCode::BadRequest, "observe needs the tree, a screenshot or both"));
        }
        self.sync(app);
        self.core().activity.session(app.pid, true);
        self.wait_for_user(app, true)?;
        let observed_at = Instant::now();
        if let Some(at) = self.core_mut().touched.remove(&app.pid) {
            let w = self.window(app, selected)?;
            self.settle(app.pid, &w, at);
        }
        let w = self.window(app, selected)?;
        if !with_tree {
            return self.glance(app, &w, selected, observed_at);
        }
        self.prepare(app, &w)?;
        let shown = self.shown(&w)?;
        let f = shown.frame.unwrap_or(NOWHERE);
        let mut prev = self.core_mut().cache.remove(&app.pid).filter(|s| s.window == shown.id);
        let ids = prev.as_mut().map(|p| std::mem::take(&mut p.ids)).unwrap_or_default();
        let mut walk = Walk::new(self.source(app.pid), ids, f);
        let mut items = vec![];
        let extras = self.extras(app.pid, shown.id, &shown.element);
        let title = self.title(&w);
        if !extras.is_empty() {
            items.push(Item::leaf(Key::Section(0), "Open menus and other windows of this app:".into()));
            for o in &extras {
                let fetched = walk::Source::fetch(&mut walk.source, o);
                let n = walk::Source::complete(&mut walk.source, o, fetched);
                walk.ancestors = o.parent().into_iter().collect();
                walk.visit(o, n, WalkAt { depth: 0, anchor: ROOT, clip: walk::EVERYWHERE, at: Locator::ROOT }, true, &mut items);
            }
            items.push(Item::leaf(Key::Section(1), format!("Window \"{}\":", tree::clip(&title, 80))));
        }
        let kids = shown.element.children();
        walk.ancestors = vec![shown.element.clone()];
        walk.children(
            &kids,
            None,
            WalkAt { depth: 0, anchor: ROOT, clip: if f.w > 0.0 && f.h > 0.0 { f } else { walk::EVERYWHERE }, at: Locator::ROOT },
            false,
            &mut items,
        );
        self.keep(app.pid, &mut walk.source);
        let moved = walk.finish(&mut items, Self::El::dead);
        let (mut lines, cut) = tree::layout(&items, MAX_TREE_CHARS);
        if let Some(focus) = self.focused(app.pid, &w) {
            let source = &mut walk.source;
            walk::focus_lines(
                &mut lines,
                &walk.elements,
                &focus,
                || {
                    let fetched = walk::Source::fetch(source, &focus);
                    walk::Source::complete(source, &focus, fetched).props.describe().0
                },
                || focus.selected_text(),
            );
        }
        let (screenshot, screenshot_error) = if shot {
            match self.capture(app.pid, &w, f, &extras) {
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
            window: title,
            window_id: shown.id,
            frame: f,
            elements: lines.iter().filter(|(k, _)| matches!(k, Key::Element(_))).count() as u32,
            truncated: walk.truncated || cut,
            diffed: rendered.diffed,
            tree: rendered.tree,
            removed: rendered.removed,
            screenshot,
            screenshot_error,
        };
        let snapshot = walk.snapshot(shown.id, shown.element, f, lines.into_iter().collect(), selected);
        self.core_mut().cache.insert(app.pid, snapshot);
        self.core().activity.clear(app.pid, observed_at);
        Ok(obs)
    }

    fn glance(&mut self, app: &App, w: &Self::Window, selected: Option<u32>, observed_at: Instant) -> Result<Observation, Failure> {
        let shown = self.shown(w)?;
        let f = shown.frame.unwrap_or(NOWHERE);
        let extras = self.extras(app.pid, shown.id, &shown.element);
        let screenshot = self.capture(app.pid, w, f, &extras)?;
        let window = self.title(w);
        match self.core_mut().cache.get_mut(&app.pid) {
            Some(snapshot) if snapshot.window == shown.id && snapshot.selected == selected => {
                snapshot.window_element = shown.element;
                snapshot.frame = f;
            }
            _ => {
                self.core_mut().cache.insert(app.pid, Snapshot::unseen(shown.id, shown.element, f, selected));
            }
        }
        self.core().activity.clear(app.pid, observed_at);
        Ok(Observation {
            app: app.name.clone(),
            bundle_id: app.bundle.clone(),
            pid: app.pid,
            window,
            window_id: shown.id,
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
        mut pace: Pace,
        selected: Option<u32>,
        expect: Option<&Expect>,
    ) -> Result<Reply, Failure> {
        let app = self.resolve(query, selected)?;
        self.sync(&app);
        let Some(snapshot) = self.core().cache.get(&app.pid) else {
            return Err(fail(ErrorCode::BadIndex, "Observe this app before acting; its previous observation is no longer available"));
        };
        if snapshot.selected != selected {
            return Err(fail(ErrorCode::BadIndex, "The latest observation was of a different window; observe this window before acting"));
        }
        let w = self.window(&app, selected)?;
        let window = self.shown(&w)?.id;
        self.visible(window)?;
        self.validate_window(&app)?;
        let already = match expect {
            Some(expect) => outcome::before(self.condition(&app, &expect.condition)?),
            None => None,
        };
        let actions = if already.is_some() { &actions[..0] } else { actions };
        let mut guard = self.begin(&app, window, actions)?;
        let mut completed = 0;
        let mut failure = None;
        let mut previous = Instant::now();
        for (i, a) in actions.iter().enumerate() {
            if i > 0 && !matches!(a, Action::Wait { .. }) && !matches!(actions[i - 1], Action::Wait { .. }) {
                self.pause(app.pid, previous);
            }
            let result = self
                .before(app.pid, &mut guard, a)
                .and_then(|_| self.wait_for_user(&app, false))
                .and_then(|_| self.check(guard.as_ref()))
                .and_then(|_| self.validate_window(&app))
                .and_then(|_| self.check_menu(app.pid, &w, a))
                .and_then(|_| self.press_target(app.pid, a))
                .and_then(|pressed| {
                    self.front(&w, guard.as_ref(), a, pressed.is_some())?;
                    if let Some(p) = pace.as_mut() {
                        if let Some(at) = self.aim(app.pid, &w, a, pressed.is_some())? {
                            p(i as u32, at)?;
                        }
                    }
                    self.validate_window(&app)?;
                    self.dispatch(&app, &w, guard.as_ref(), a, pressed)
                });
            if let Err(mut e) = result {
                e.action = Some(i as u32);
                failure = Some(e);
                break;
            }
            completed += 1;
            if let Err(mut error) = self.check(guard.as_ref()) {
                error.action = Some(completed);
                failure = Some(error);
                break;
            }
            previous = Instant::now();
        }
        if let Some(guard) = guard.take() {
            self.finish(guard, &mut failure);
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
            self.core_mut().touched.insert(app.pid, Instant::now());
        }
        if failure.is_some() || cancellation::cancelled() {
            self.cleanup(&mut failure);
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
        let live = |index: u32| -> Result<Option<Self::El>, Failure> {
            let observed = self
                .core()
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
        outcome::condition(condition, live, Self::El::secure, Self::El::held, || self.titles(pid))
    }

    fn validate_window(&self, app: &App) -> Result<(), Failure> {
        self.active()?;
        let snapshot = self.core().cache.get(&app.pid).ok_or_else(|| fail(ErrorCode::BadIndex, "Observe before acting"))?;
        let current = self.shown(&self.window(app, snapshot.selected)?)?;
        if !snapshot.matches_window(&current.element, current.id, current.frame) || self.visible(current.id).is_err() {
            return Err(fail(ErrorCode::BadIndex, "The window changed or moved; observe again before acting"));
        }
        Ok(())
    }

    fn element(&self, pid: i32, index: u32) -> Result<Self::El, Failure> {
        let s = self.core().cache.get(&pid).ok_or_else(|| fail(ErrorCode::BadIndex, "observe first"))?;
        s.element(
            index,
            || (s.window_element.children(), self.extras(pid, s.window, &s.window_element)),
            Self::El::dead,
            Self::El::parent,
            |e| self.fetch(e),
        )
        .map(Element::current)
    }

    fn point(&self, pid: i32, w: &Self::Window, t: Target) -> Result<Point, Failure> {
        match t {
            Target::Point(p) => {
                let o = self.core().cache.get(&pid).map(|s| (s.frame.x, s.frame.y)).unwrap_or((0.0, 0.0));
                Ok(Point { x: o.0 + p.x, y: o.1 + p.y })
            }
            Target::Index(i) => {
                let e = self.element(pid, i)?;
                let window = self.core().cache.get(&pid).and_then(|s| s.window_element.frame());
                let visible = || {
                    let f = e.frame().ok_or_else(|| fail(ErrorCode::BadIndex, format!("element {i} has no frame")))?;
                    Ok::<_, Failure>(window.map_or(Some(f), |w| visible_rect(&e, f, w)))
                };
                let r = match visible()? {
                    Some(r) => r,
                    None => {
                        let scrolled = self.perform(w, &e, "AXScrollToVisible");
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
                geometry::clickable_point(r, i, |p| self.hit(w, p), |hit| within(hit, &e), describe)
            }
        }
    }

    fn check_menu(&self, pid: i32, w: &Self::Window, action: &Action) -> Result<(), Failure> {
        crate::menu::check_action(
            action,
            |index| {
                let element = self.element(pid, index)?;
                Ok(is_menu_item(&element) && element.actions().iter().any(|a| a == "AXPress"))
            },
            || {
                let snapshot = self.core().cache.get(&pid).ok_or_else(|| fail(ErrorCode::BadIndex, "Observe before acting"))?;
                self.menu_open(pid, w, &snapshot.popups)
            },
        )
    }

    fn pressed(&self, pid: i32, index: u32) -> Result<Option<Self::El>, Failure> {
        let e = self.element(pid, index)?;
        let can_press = e.actions().iter().any(|a| a == "AXPress");
        let menu_item = is_menu_item(&e);
        if menu_item && !can_press {
            return Err(fail(ErrorCode::ActionFailed, "Menu item no longer supports AXPress; observe again"));
        }
        Ok((can_press && (menu_item || !simulate(&e) || e.frame().is_none())).then_some(e))
    }

    fn press_target(&self, pid: i32, a: &Action) -> Result<Option<Self::El>, Failure> {
        match a {
            Action::Click { target: Target::Index(i), button: Button::Left, count: 1, modifiers, hold_ms: 0 } if modifiers.is_empty() => {
                self.pressed(pid, *i)
            }
            _ => Ok(None),
        }
    }

    fn aim(&self, pid: i32, w: &Self::Window, a: &Action, pressed: bool) -> Result<Option<Point>, Failure> {
        match a {
            Action::Click { .. } if pressed => Ok(None),
            Action::Click { target, .. } | Action::Scroll { target: Some(target), .. } => self.point(pid, w, *target).map(Some),
            Action::Scroll { target: None, .. } => Ok(Some(center(self.bounds(w)))),
            Action::Drag { from, .. } => self.point(pid, w, Target::Point(*from)).map(Some),
            _ => Ok(None),
        }
    }

    fn dispatch(
        &self,
        app: &App,
        w: &Self::Window,
        guard: Option<&Self::Guard>,
        a: &Action,
        pressed: Option<Self::El>,
    ) -> Result<(), Failure> {
        let pid = app.pid;
        if let Some(e) = pressed {
            return self.perform(w, &e, "AXPress");
        }
        match a {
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
                self.perform(w, &element, &name)
            }
            Action::SelectText { index, .. } if self.core().cache.get(&pid).is_some_and(|s| s.markers.contains_key(index)) => {
                Err(fail(ErrorCode::ActionFailed, walk::MARKER_SELECTION))
            }
            Action::Scroll { target, direction, amount } => self.scroll(pid, w, *target, *direction, *amount),
            Action::Wait { ms } => {
                cancellation::wait(Duration::from_millis((*ms).min(10_000) as u64));
                Ok(())
            }
            _ => self.step(app, w, guard, a),
        }
    }

    fn scroll(&self, pid: i32, w: &Self::Window, target: Option<Target>, direction: Direction, amount: Amount) -> Result<(), Failure> {
        let window = self.bounds(w);
        let mut viewport = None;
        if let Amount::Pages(n) = amount {
            let area = match target {
                Some(Target::Index(i)) => self.scroller(&self.element(pid, i)?),
                Some(t) => self.hit(w, self.point(pid, w, t)?).and_then(|e| self.scroller(&e)),
                None => self.hit(w, center(window)).and_then(|e| self.scroller(&e)),
            };
            if let Some(area) = area {
                viewport = area.frame();
                if self.scroll_pages(w, &area, direction, n)? {
                    return Ok(());
                }
            }
        }
        let p = match target {
            Some(t) => self.point(pid, w, t)?,
            None => center(window),
        };
        let view = match target {
            Some(Target::Index(i)) => self.element(pid, i)?.frame(),
            _ => window,
        }
        .unwrap_or(Rect { x: 0.0, y: 0.0, w: 600.0, h: 600.0 });
        self.wheel(pid, w, p, direction, geometry::scroll_pixels(amount, direction, viewport, view))
    }
}
