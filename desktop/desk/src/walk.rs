use crate::cancellation;
use crate::protocol::{Amount, Direction, ErrorCode, Failure, Point, Rect};
use crate::text;
use crate::tree::{self, Item, Key, Locator, Props};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::{Duration, Instant};

pub const MAX_TREE_CHARS: usize = 60_000;
pub const MAX_VISITS: usize = 6_000;
pub const MAX_BUSY_VISITS: usize = 800;
pub const MAX_DEPTH: usize = 200;
pub const CLIPS: &[&str] = &["AXScrollArea", "AXWebArea"];
const SPARSE: &[&str] = &["AXWebArea", "AXGroup", "AXScrollArea", "AXLayoutArea", "AXUnknown"];
const BUSY: &[&str] = &["AXBusyIndicator", "AXProgressIndicator"];
pub const SETTLE: Duration = Duration::from_millis(1000);
pub const SETTLE_MIN: Duration = Duration::from_millis(200);
pub const SETTLE_QUIET: Duration = Duration::from_millis(300);
pub const SETTLE_MAX: Duration = Duration::from_millis(2000);
pub const MARKER_SELECTION: &str = "This element exposes text markers without a numeric text value; selection by text is unavailable";
pub const EVERYWHERE: Rect = Rect { x: -1e9, y: -1e9, w: 2e9, h: 2e9 };
static EPOCH: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();

pub fn now_ms() -> i64 {
    EPOCH.get_or_init(Instant::now).elapsed().as_millis() as i64
}

pub struct Node<E> {
    pub props: Props,
    pub has_value: bool,
    pub raw: Option<String>,
    pub rendered: Option<text::RenderedText>,
    pub frame: Option<Rect>,
    pub children: Vec<E>,
}

impl<E> Node<E> {
    pub fn marker_candidate(&self, clip: Rect) -> bool {
        !self.has_value
            && !self.props.secure
            && self.children.is_empty()
            && matches!(self.props.role.as_str(), "AXStaticText" | "AXTextArea" | "AXTextField")
            && self.frame.is_some_and(|frame| frame.w > 0.0 && frame.h > 0.0 && tree::intersect(frame, clip) == Some(frame))
    }

    pub fn limit_text(&mut self, budget: &mut usize) {
        if let Some(rendered) = &self.rendered {
            if let Some(remaining) = budget.checked_sub(rendered.retained_bytes()) {
                *budget = remaining;
            } else {
                self.rendered = None;
                self.props.rich_text = None;
            }
        }
    }
}

pub enum Marker<E> {
    Text { range: E, raw: String, rendered: Option<text::RenderedText> },
    Omitted(usize),
}

pub trait Source {
    type El: Clone + PartialEq;
    fn fetch(&mut self, e: &Self::El) -> Node<Self::El>;
    fn complete(&mut self, e: &Self::El, n: Node<Self::El>) -> Node<Self::El>;
    fn hash(&self, e: &Self::El) -> usize;
    fn marker(&mut self, _: &Self::El) -> Option<Marker<Self::El>> {
        None
    }
}

#[derive(Clone, Copy)]
pub struct WalkAt {
    pub depth: usize,
    pub anchor: u32,
    pub clip: Rect,
    pub at: Locator,
}

pub struct Walk<S: Source> {
    pub source: S,
    pub ids: tree::Ids<S::El>,
    pub elements: Vec<(u32, S::El)>,
    pub popups: Vec<S::El>,
    pub text: HashMap<u32, text::ObservedText>,
    pub markers: HashMap<u32, (S::El, String)>,
    pub ancestry: HashMap<u32, Vec<S::El>>,
    pub text_budget: usize,
    pub notes: HashMap<u32, u32>,
    pub truncated: bool,
    pub visited: usize,
    pub ancestors: Vec<S::El>,
    pub window: Rect,
}

impl<S: Source> Walk<S> {
    pub fn new(source: S, ids: tree::Ids<S::El>, window: Rect) -> Self {
        Walk {
            source,
            ids,
            elements: vec![],
            popups: vec![],
            text: HashMap::new(),
            markers: HashMap::new(),
            ancestry: HashMap::new(),
            text_budget: 1024 * 1024,
            notes: HashMap::new(),
            truncated: false,
            visited: 0,
            ancestors: vec![],
            window,
        }
    }

    fn id(&mut self, e: &S::El, locator: Locator) -> u32 {
        let id = self.ids.assign(e, self.source.hash(e), locator);
        self.elements.push((id, e.clone()));
        let mut path = self.ancestors.clone();
        path.push(e.clone());
        self.ancestry.insert(id, path);
        id
    }

    fn full(&self) -> bool {
        self.visited >= MAX_VISITS || cancellation::cancelled()
    }

    fn note(&mut self, anchor: u32, s: String) -> Item {
        let seq = self.notes.entry(anchor).or_default();
        let key = Key::Note(anchor, *seq);
        *seq += 1;
        Item::leaf(key, s)
    }

    fn fold(&mut self, n: &mut Node<S::El>) -> Option<Vec<Node<S::El>>> {
        if !n.props.folds_text() || n.children.is_empty() || n.children.len() > 20 || self.visited + n.children.len() > MAX_VISITS {
            return None;
        }
        self.visited += n.children.len();
        let kids: Vec<Node<S::El>> = n
            .children
            .iter()
            .map(|c| {
                let fetched = self.source.fetch(c);
                self.source.complete(c, fetched)
            })
            .collect();
        if kids.iter().all(|k| k.has_value && k.props.plain_text() && k.children.is_empty()) {
            let parts: Vec<(String, Option<Rect>)> = kids.iter().filter_map(|k| Some((k.raw.clone()?, k.frame))).collect();
            n.props.title = Some(tree::joined_text(&parts)).filter(|t| !t.is_empty());
            n.children.clear();
            None
        } else {
            Some(kids)
        }
    }

    pub fn visit(&mut self, e: &S::El, mut n: Node<S::El>, context: WalkAt, force: bool, out: &mut Vec<Item>) {
        let WalkAt { depth, anchor, clip, at } = context;
        if depth > MAX_DEPTH {
            self.truncated = true;
            return;
        }
        if self.ids.seen(e, self.source.hash(e)) {
            return;
        }
        if n.props.role == "AXPopUpButton" {
            self.popups.push(e.clone());
        }
        let locator = at.child(&n.props);
        let mut marker_source = None;
        let mut marker_note = None;
        if n.marker_candidate(clip) {
            match self.source.marker(e) {
                Some(Marker::Text { range, raw, rendered }) => {
                    let retained = raw.capacity() * 3 + std::mem::size_of::<(S::El, String)>();
                    if let Some(remaining) = self.text_budget.checked_sub(retained) {
                        self.text_budget = remaining;
                        n.rendered = rendered;
                        n.props.rich_text = n.rendered.as_ref().map(|rendered| rendered.markdown.clone());
                        n.props.value = Some(raw.clone());
                        n.raw = Some(raw.clone());
                        marker_note = Some(format!(
                            "Text from element marker range: {} UTF-16 units; text selection unavailable",
                            raw.encode_utf16().count()
                        ));
                        marker_source = Some((range, raw));
                    } else {
                        self.truncated = true;
                        marker_note = Some("… marker text omitted; observation text budget reached".into());
                    }
                }
                Some(Marker::Omitted(length)) => {
                    self.truncated = true;
                    marker_note = Some(format!(
                        "… element marker range length is {length}; text not read because it exceeds the {}-unit limit",
                        tree::MAX_TEXT
                    ));
                }
                None => {}
            }
        }
        let prefetched = self.fold(&mut n);
        n.limit_text(&mut self.text_budget);
        let (s, keep) = n.props.describe();
        let keep = keep || force || marker_note.is_some();
        let clip = narrow(clip, &n.props.role, n.frame);
        let drawn = n.props.role == "AXWebArea" || n.children.is_empty();
        let (anchor, mut kids) = if keep { (self.id(e, locator), vec![]) } else { (anchor, vec![]) };
        self.ancestors.push(e.clone());
        self.children(&n.children, prefetched, WalkAt { depth: depth + 1, anchor, clip, at: locator }, n.props.content_list(), &mut kids);
        self.ancestors.pop();
        if kids.is_empty()
            && drawn
            && !self.truncated
            && SPARSE.contains(&n.props.role.as_str())
            && n.frame.is_some_and(|f| tree::sparse(f, self.window, 0))
        {
            let note =
                "… nothing readable inside; the app may draw this area itself (for example a canvas). Use the screenshot and point targets";
            kids.push(self.note(anchor, note.into()));
        }
        if keep {
            if let Some(note) = marker_note {
                kids.push(self.note(anchor, note));
            }
            if let Some(source) = marker_source {
                self.markers.insert(anchor, source);
            } else if let (Some(value), Some(rendered)) = (n.raw, n.rendered) {
                self.text.insert(anchor, text::ObservedText::new(&value, rendered));
            }
            out.push(Item { key: Key::Element(anchor), text: s, kids });
        } else {
            out.extend(kids);
        }
    }

    fn text_run(&mut self, run: &mut Vec<(S::El, Node<S::El>)>, context: WalkAt, out: &mut Vec<Item>) {
        match run.len() {
            0 => {}
            1 => {
                let (e, n) = run.pop().unwrap();
                self.visit(&e, n, context, false, out);
            }
            _ => {
                let texts: Vec<(String, Option<Rect>)> = run.iter().filter_map(|(_, n)| Some((n.raw.clone()?, n.frame))).collect();
                let (first, n) = &run[0];
                let id = self.id(first, context.at.child(&n.props));
                out.push(Item::leaf(Key::Element(id), tree::merged_text(&texts)));
            }
        }
        run.clear();
    }

    pub fn children(&mut self, kids: &[S::El], prefetched: Option<Vec<Node<S::El>>>, context: WalkAt, list: bool, out: &mut Vec<Item>) {
        let WalkAt { anchor, clip, .. } = context;
        let mut prefetched = prefetched.unwrap_or_default().into_iter();
        let mut hidden = 0;
        let mut run: Vec<(S::El, Node<S::El>)> = vec![];
        for (i, c) in kids.iter().enumerate() {
            let prefetched_node = prefetched.next();
            if cancellation::cancelled() || (prefetched_node.is_none() && self.full()) {
                self.truncated = true;
                self.text_run(&mut run, context, out);
                let note = format!("… {} more not shown; the observation size limit was reached", kids.len() - i);
                out.push(self.note(anchor, note));
                break;
            }
            let loaded = prefetched_node.is_some();
            let n = prefetched_node.unwrap_or_else(|| {
                self.visited += 1;
                self.source.fetch(c)
            });
            if n.frame.is_some_and(|f| tree::visible(f, clip).is_none()) {
                hidden += 1;
                continue;
            }
            let mut n = if loaded { n } else { self.source.complete(c, n) };
            n.props.list_item = list;
            if n.props.plain_text() && n.has_value && n.children.is_empty() {
                run.push((c.clone(), n));
                continue;
            }
            self.text_run(&mut run, context, out);
            self.visit(c, n, context, false, out);
        }
        self.text_run(&mut run, context, out);
        if hidden > 0 {
            out.push(self.note(anchor, format!("… {hidden} more offscreen; scroll to reveal")));
        }
    }

    pub fn finish(&mut self, items: &mut [Item], dead: impl Fn(&S::El) -> bool) -> HashSet<u32> {
        let moved = self.ids.rebind(dead);
        items.iter_mut().for_each(|i| i.renumber(&moved));
        self.text = rebind_text(std::mem::take(&mut self.text), &moved);
        self.ancestry = std::mem::take(&mut self.ancestry).into_iter().map(|(id, path)| (*moved.get(&id).unwrap_or(&id), path)).collect();
        self.markers = std::mem::take(&mut self.markers).into_iter().map(|(id, source)| (*moved.get(&id).unwrap_or(&id), source)).collect();
        for (id, _) in self.elements.iter_mut() {
            *id = *moved.get(id).unwrap_or(id);
        }
        moved.into_values().collect()
    }

    pub fn snapshot(
        self,
        window: u32,
        window_element: S::El,
        frame: Rect,
        lines: HashMap<Key, String>,
        selected: Option<u32>,
    ) -> Snapshot<S::El> {
        let shown = |id: &u32| lines.contains_key(&Key::Element(*id));
        Snapshot {
            window,
            window_element,
            frame,
            elements: self.elements,
            popups: self.popups,
            text: self.text.into_iter().filter(|(id, _)| shown(id)).collect(),
            markers: self.markers.into_iter().filter(|(id, _)| shown(id)).collect(),
            ancestry: self.ancestry.into_iter().filter(|(id, _)| shown(id)).collect(),
            ids: self.ids.carry(),
            lines,
            selected,
        }
    }
}

pub fn rebind_text(text: HashMap<u32, text::ObservedText>, moved: &HashMap<u32, u32>) -> HashMap<u32, text::ObservedText> {
    text.into_iter().map(|(id, text)| (*moved.get(&id).unwrap_or(&id), text)).collect()
}

pub fn focus_lines<E: PartialEq>(
    lines: &mut Vec<(Key, String)>,
    elements: &[(u32, E)],
    focus: &E,
    describe: impl FnOnce() -> String,
    selected: impl FnOnce() -> Option<String>,
) {
    let what = match elements.iter().find(|(_, e)| e == focus) {
        Some((id, _)) if lines.iter().any(|(k, _)| *k == Key::Element(*id)) => format!("[{id}]"),
        _ => format!("{} (not in the tree above)", describe()),
    };
    lines.push((Key::Info(0), format!("Focus: {what}")));
    if let Some(sel) = selected() {
        lines.push((Key::Info(1), format!("Selected text: \"{}\"", tree::clip(&sel, tree::MAX_TEXT))));
    }
}

pub struct Snapshot<E> {
    pub window: u32,
    pub window_element: E,
    pub frame: Rect,
    pub elements: Vec<(u32, E)>,
    pub popups: Vec<E>,
    pub text: HashMap<u32, text::ObservedText>,
    pub markers: HashMap<u32, (E, String)>,
    pub ancestry: HashMap<u32, Vec<E>>,
    pub lines: HashMap<Key, String>,
    pub ids: tree::Ids<E>,
    pub selected: Option<u32>,
}

impl<E: Clone + PartialEq> Snapshot<E> {
    pub fn unseen(window: u32, window_element: E, frame: Rect, selected: Option<u32>) -> Snapshot<E> {
        Snapshot {
            window,
            window_element,
            frame,
            elements: vec![],
            popups: vec![],
            text: HashMap::new(),
            markers: HashMap::new(),
            ancestry: HashMap::new(),
            lines: HashMap::new(),
            ids: tree::Ids::default(),
            selected,
        }
    }

    pub fn matches_window(&self, element: &E, id: u32, frame: Option<Rect>) -> bool {
        self.window == id && &self.window_element == element && frame == Some(self.frame)
    }

    pub fn observed(&self, index: u32) -> Option<E> {
        self.elements.iter().find(|(id, _)| *id == index).map(|(_, e)| e.clone())
    }

    pub fn element(
        &self,
        index: u32,
        roots: impl FnOnce() -> (Vec<E>, Vec<E>),
        dead: impl Fn(&E) -> bool,
        parent: impl Fn(&E) -> Option<E>,
        mut fetch: impl FnMut(&E) -> Node<E>,
    ) -> Result<E, Failure> {
        let e = self.observed(index).ok_or_else(|| Failure::new(ErrorCode::BadIndex, format!("no element {index}; observe again")))?;
        let gone = || Failure::new(ErrorCode::BadIndex, format!("element {index} changed or is gone; observe again before acting"));
        let target = self.ids.locator(index).ok_or_else(gone)?;
        let (children, extra_roots) = roots();
        let mut roots: Vec<(E, Locator)> = children.into_iter().map(|c| (c, Locator::ROOT)).collect();
        roots.extend(extra_roots.iter().cloned().map(|o| (o, Locator::ROOT)));
        if !dead(&e) {
            let mut ancestry = self.ancestry.get(&index).ok_or_else(gone)?.as_slice();
            if let Some(at) = ancestry.iter().take(2).position(|element| extra_roots.contains(element)) {
                if parent(&ancestry[at]).as_ref() != at.checked_sub(1).map(|parent| &ancestry[parent]) {
                    return Err(gone());
                }
                ancestry = &ancestry[at..];
            }
            let current = tree::path_locator(&e, &roots, MAX_DEPTH, ancestry, |element| {
                if cancellation::cancelled() {
                    return None;
                }
                let node = fetch(element);
                Some((node.props, node.children))
            });
            return if current == Some(target) { Ok(e) } else { Err(gone()) };
        }
        self.ids.relocate(index, |locator| relocate(&roots, locator, fetch)).ok_or_else(gone)
    }
}

pub fn relocate<E: Clone>(roots: &[(E, Locator)], target: Locator, mut fetch: impl FnMut(&E) -> Node<E>) -> Option<E> {
    let mut queue: std::collections::VecDeque<(E, Locator)> = roots.iter().cloned().collect();
    let (mut found, mut seen) = (None, 0);
    while let Some((e, at)) = queue.pop_front() {
        seen += 1;
        if seen > MAX_VISITS || cancellation::cancelled() {
            return None;
        }
        let n = fetch(&e);
        let here = at.child(&n.props);
        if here == target {
            if found.is_some() {
                return None;
            }
            found = Some(e);
        }
        queue.extend(n.children.into_iter().map(|c| (c, here)));
    }
    found
}

pub fn web_ready<T>(root: T, required: bool, mut read: impl FnMut(&T) -> Option<(bool, Vec<T>)>) -> Option<bool> {
    let mut stack = vec![(root, 0)];
    let mut seen = 0;
    let mut found = false;
    while let Some((element, depth)) = stack.pop() {
        seen += 1;
        if seen > MAX_BUSY_VISITS || depth > MAX_DEPTH {
            return None;
        }
        let (web, children) = read(&element)?;
        if web {
            found = true;
            if children.is_empty() {
                return Some(false);
            }
        } else {
            stack.extend(children.into_iter().map(|child| (child, depth + 1)));
        }
    }
    Some(found || !required)
}

pub fn narrow(clip: Rect, role: &str, f: Option<Rect>) -> Rect {
    match f {
        Some(f) if CLIPS.contains(&role) => tree::intersect(f, clip).unwrap_or(Rect { w: 0.0, h: 0.0, ..clip }),
        _ => clip,
    }
}

pub fn busy<E>(e: &E, depth: usize, seen: &mut usize, read: &mut impl FnMut(&E) -> (Option<String>, Vec<E>)) -> bool {
    *seen += 1;
    if *seen > MAX_BUSY_VISITS || depth > MAX_DEPTH {
        return false;
    }
    let (role, children) = read(e);
    if role.is_some_and(|role| BUSY.contains(&role.as_str())) {
        return true;
    }
    children.iter().any(|c| busy(c, depth + 1, seen, read))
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

pub fn clickable_point<T>(
    visible: Rect,
    index: u32,
    mut hit: impl FnMut(Point) -> Option<T>,
    mut is_target: impl FnMut(&T) -> bool,
    describe: impl FnOnce(&T) -> String,
) -> Result<Point, Failure> {
    let mut obstruction = None;
    for (fx, fy) in [(0.5, 0.5), (0.25, 0.5), (0.75, 0.5), (0.5, 0.25), (0.5, 0.75)] {
        let p = Point { x: visible.x + visible.w * fx, y: visible.y + visible.h * fy };
        if let Some(element) = hit(p) {
            if is_target(&element) {
                return Ok(p);
            }
            obstruction.get_or_insert(element);
        }
    }
    let detail = obstruction.map(|element| format!("; hit testing found {} instead", describe(&element))).unwrap_or_default();
    Err(Failure::new(
        ErrorCode::ActionFailed,
        format!("Cannot verify a clickable point for element {index}{detail}; reveal it and observe again"),
    ))
}

pub fn scroll_pixels(amount: Amount, direction: Direction, viewport: Option<Rect>, fallback: Rect) -> i32 {
    let view = viewport.unwrap_or(fallback);
    match amount {
        Amount::Pixels(n) => n as i32,
        Amount::Pages(n) => {
            let extent = if matches!(direction, Direction::Up | Direction::Down) { view.h } else { view.w };
            (n.clamp(0.0, 20.0) * 0.85 * extent) as i32
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::Selection;
    use crate::tree::ROOT;

    #[derive(Clone, PartialEq)]
    struct Fixed(u32);

    struct Prefetched;

    impl Source for Prefetched {
        type El = Fixed;
        fn fetch(&mut self, _: &Fixed) -> Node<Fixed> {
            panic!("prefetched children are not fetched again")
        }
        fn complete(&mut self, _: &Fixed, n: Node<Fixed>) -> Node<Fixed> {
            n
        }
        fn hash(&self, e: &Fixed) -> usize {
            e.0 as usize
        }
    }

    #[test]
    fn web_readiness_waits_for_missing_electron_content_and_stops_at_limits() {
        let mut nodes = HashMap::from([(0, (false, vec![1])), (1, (false, vec![]))]);
        assert_eq!(web_ready(0, false, |id| nodes.get(id).cloned()), Some(true));
        assert_eq!(web_ready(0, true, |id| nodes.get(id).cloned()), Some(false));
        nodes.insert(1, (true, vec![]));
        assert_eq!(web_ready(0, true, |id| nodes.get(id).cloned()), Some(false));
        nodes.insert(1, (true, vec![2]));
        assert_eq!(web_ready(0, true, |id| nodes.get(id).cloned()), Some(true));
        assert_eq!(web_ready(0, true, |_| None::<(bool, Vec<i32>)>), None);
        assert_eq!(web_ready(0, true, |id| Some((false, vec![id + 1]))), None);
    }

    #[test]
    fn prefetched_children_keep_content_clipping_and_visit_budget() {
        let window = Rect { x: 0.0, y: 0.0, w: 100.0, h: 100.0 };
        let mut walk = Walk::new(Prefetched, tree::Ids::default(), window);
        walk.visited = MAX_VISITS;
        let node = |title: &str, x| Node {
            has_value: false,
            props: Props { role: "AXButton".into(), title: Some(title.into()), ..Default::default() },
            raw: None,
            rendered: None,
            frame: Some(Rect { x, y: 10.0, w: 20.0, h: 20.0 }),
            children: vec![],
        };
        let elements = [Fixed(1), Fixed(2)];
        let mut items = vec![];
        walk.children(
            &elements,
            Some(vec![node("Apply", 10.0), node("Offscreen", 200.0)]),
            WalkAt { depth: 0, anchor: ROOT, clip: window, at: Locator::ROOT },
            false,
            &mut items,
        );
        let (lines, cut) = tree::layout(&items, MAX_TREE_CHARS);
        assert_eq!(walk.visited, MAX_VISITS);
        assert!(!walk.truncated && !cut);
        assert_eq!(walk.elements.len(), 1);
        assert!(lines.iter().any(|(_, line)| line.contains("Apply")));
        assert!(lines.iter().any(|(_, line)| line.contains("1 more offscreen")));
        assert!(!lines.iter().any(|(_, line)| line.contains("Offscreen")));
        let mut unprefetched = vec![];
        walk.children(&elements[..1], None, WalkAt { depth: 0, anchor: ROOT, clip: window, at: Locator::ROOT }, false, &mut unprefetched);
        assert!(walk.truncated);
        assert_eq!(walk.visited, MAX_VISITS);
    }

    #[test]
    fn marker_candidates_require_absent_native_value() {
        let clip = Rect { x: 0.0, y: 0.0, w: 100.0, h: 100.0 };
        for value in [None, Some(""), Some("   "), Some("text")] {
            let node = Node::<Fixed> {
                has_value: value.is_some(),
                props: Props {
                    role: "AXTextField".into(),
                    value: value.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string),
                    ..Default::default()
                },
                raw: value.map(str::to_string),
                rendered: None,
                frame: Some(clip),
                children: vec![],
            };
            assert_eq!(node.marker_candidate(clip), value.is_none());
        }
    }

    #[test]
    fn observed_selection_follows_rebound_element_ids() {
        let locator = Locator::ROOT.child(&Props { role: "AXTextArea".into(), identifier: Some("editor".into()), ..Default::default() });
        let mut ids = tree::Ids::default();
        let old = ids.assign(&"old", 1, locator);
        let mut ids = ids.carry();
        let new = ids.assign(&"new", 2, locator);
        let rendered = text::attributed_text(&[("hello".into(), text::TextStyle { bold: true, ..Default::default() })], true).unwrap();
        let mapping = rebind_text(HashMap::from([(new, text::ObservedText::new("hello", rendered))]), &ids.rebind(|e| *e == "old"));
        assert!(!mapping.contains_key(&new));
        assert_eq!(text::observed_selection_range("hello", mapping.get(&old), "**hello**", "", "", Selection::Text).unwrap(), [0, 5]);
    }

    #[test]
    fn observed_selection_budget_falls_back_to_plain_text() {
        let rendered = text::attributed_text(&[("hello".into(), text::TextStyle { bold: true, ..Default::default() })], true).unwrap();
        let mut budget = rendered.retained_bytes();
        let mut node = Node::<Fixed> {
            has_value: true,
            props: Props {
                role: "AXTextArea".into(),
                value: Some("hello".into()),
                rich_text: Some(rendered.markdown.clone()),
                ..Default::default()
            },
            raw: Some("hello".into()),
            rendered: Some(rendered),
            frame: None,
            children: vec![],
        };
        node.limit_text(&mut budget);
        assert_eq!(budget, 0);
        assert!(node.props.describe().0.contains("markdown:"));
        node.limit_text(&mut budget);
        assert!(node.rendered.is_none());
        assert_eq!(node.props.describe().0, "TextArea = \"hello\"");
    }

    #[test]
    fn disjoint_scroll_clips_do_not_reveal_descendants() {
        let window = Rect { x: 0.0, y: 0.0, w: 100.0, h: 100.0 };
        let outer = narrow(window, "AXScrollArea", Some(Rect { x: 0.0, y: 0.0, w: 30.0, h: 30.0 }));
        let inner = narrow(outer, "AXWebArea", Some(Rect { x: 50.0, y: 50.0, w: 40.0, h: 40.0 }));
        let child = Rect { x: 5.0, y: 5.0, w: 10.0, h: 10.0 };
        assert!(tree::visible(child, inner).is_none());
        assert!(tree::visible(child, narrow(inner, "AXScrollArea", Some(window))).is_none());
    }

    #[test]
    fn index_click_requires_a_positive_target_hit() {
        let rect = Rect { x: 10.0, y: 20.0, w: 100.0, h: 80.0 };
        for hits in [vec![None; 5], vec![Some("ancestor"); 5], vec![None, Some("cover"), Some("ancestor"), None, Some("cover")]] {
            let mut hits = hits.into_iter();
            assert!(clickable_point(
                rect,
                1,
                |_| hits.next().flatten(),
                |hit| *hit == "target" || *hit == "descendant",
                |hit| hit.to_string()
            )
            .is_err());
        }
        let mut hits = [Some("cover"), None, Some("descendant")].into_iter();
        let descendant =
            clickable_point(rect, 1, |_| hits.next().flatten(), |hit| *hit == "target" || *hit == "descendant", |hit| hit.to_string())
                .unwrap();
        assert_eq!((descendant.x, descendant.y), (85.0, 60.0));
        let target = clickable_point(rect, 1, |_| Some("target"), |hit| *hit == "target", |hit| hit.to_string()).unwrap();
        assert_eq!((target.x, target.y), (60.0, 60.0));
    }

    #[test]
    fn page_wheel_fallback_uses_the_scroll_pane_viewport() {
        let pane = Rect { x: 0.0, y: 0.0, w: 200.0, h: 400.0 };
        let row = Rect { x: 0.0, y: 0.0, w: 150.0, h: 20.0 };
        let window = Rect { x: 0.0, y: 0.0, w: 800.0, h: 1000.0 };
        assert_eq!(scroll_pixels(Amount::Pages(1.0), Direction::Down, Some(pane), row), 340);
        assert_eq!(scroll_pixels(Amount::Pages(0.5), Direction::Right, Some(pane), window), 85);
        assert_eq!(scroll_pixels(Amount::Pages(0.5), Direction::Up, None, window), 425);
        assert_eq!(scroll_pixels(Amount::Pixels(17), Direction::Down, Some(pane), row), 17);
    }
}
