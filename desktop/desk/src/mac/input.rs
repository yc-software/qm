use super::*;
use crate::tree::clip;
use core_graphics::window::{create_description_from_array, kCGWindowBounds, kCGWindowOwnerPID};

const MENU_ITEMS: &[&str] = &["AXMenuItem", "AXMenuBarItem"];
const SELECTS: &[&str] = &["AXRow", "AXCell", "AXOutlineRow", "AXListItem"];
const TEXT_ROLES: &[&str] = &["AXTextField", "AXTextArea", "AXComboBox"];

fn element_at(root: &El, p: CGPoint) -> Option<El> {
    let mut v: CFTypeRef = std::ptr::null();
    let status = unsafe { AXUIElementCopyElementAtPosition(root.as_CFTypeRef(), p.x as f32, p.y as f32, &mut v) };
    ax_result(status, v)
}

pub(super) fn within(e: &El, ancestor: &El) -> bool {
    let mut cur = Some(e.clone());
    for _ in 0..MAX_DEPTH {
        match cur {
            Some(c) if c == *ancestor => return true,
            Some(c) => cur = attr(&c, "AXParent"),
            None => return false,
        }
    }
    false
}

fn has_role(e: &El, roles: &[&str]) -> bool {
    str_attr(e, "AXRole").is_some_and(|r| roles.contains(&r.as_str()))
}

fn describe(e: &El) -> String {
    let role = str_attr(e, "AXRole").unwrap_or_default();
    let name = str_attr(e, "AXTitle")
        .or_else(|| str_attr(e, "AXDescription"))
        .or_else(|| (!secure_element(e)).then(|| str_attr(e, "AXValue")).flatten());
    match name {
        Some(n) => format!("{} \"{}\"", role.trim_start_matches("AX"), clip(&n, 40)),
        None => role.trim_start_matches("AX").to_string(),
    }
}

fn clickable_point<T>(
    visible: Rect,
    mut hit: impl FnMut(CGPoint) -> Option<T>,
    mut is_target: impl FnMut(&T) -> bool,
) -> Result<CGPoint, Option<T>> {
    let mut obstruction = None;
    for (fx, fy) in [(0.5, 0.5), (0.25, 0.5), (0.75, 0.5), (0.5, 0.25), (0.5, 0.75)] {
        let p = pt(visible.x + visible.w * fx, visible.y + visible.h * fy);
        if let Some(element) = hit(p) {
            if is_target(&element) {
                return Ok(p);
            }
            obstruction.get_or_insert(element);
        }
    }
    Err(obstruction)
}

pub(super) fn clickable(ax: &El, e: &El, index: u32, visible: Rect) -> Result<CGPoint, Failure> {
    clickable_point(visible, |p| element_at(ax, p), |hit| within(hit, e)).map_err(|hit| {
        let detail = hit.map(|element| format!("; hit testing found {} instead", describe(&element))).unwrap_or_default();
        fail(ErrorCode::ActionFailed, format!("Cannot verify a clickable point for element {index}{detail}; reveal it and observe again"))
    })
}

pub(super) fn window_geometry(id: u32) -> Option<(i32, Rect)> {
    if id == 0 {
        return None;
    }
    let windows = create_description_from_array(CFArray::from_copyable(&[id]))?;
    let window = windows.get(0)?;
    let owner = window.find(unsafe { CFString::wrap_under_get_rule(kCGWindowOwnerPID) })?.downcast::<CFNumber>()?.to_i64()?;
    let owner = i32::try_from(owner).ok().filter(|pid| *pid > 0)?;
    let bounds = window.find(unsafe { CFString::wrap_under_get_rule(kCGWindowBounds) })?.downcast::<CFDictionary>()?;
    let bounds = core_graphics::geometry::CGRect::from_dict_representation(&bounds)?;
    Some((owner, Rect { x: bounds.origin.x, y: bounds.origin.y, w: bounds.size.width, h: bounds.size.height }))
}

fn ancestor_window<T: Clone + PartialEq>(
    host: &T,
    element: &T,
    mut parent: impl FnMut(&T) -> Option<T>,
    mut native_window: impl FnMut(&T) -> u32,
) -> Option<u32> {
    let mut seen = Vec::new();
    let mut current = element.clone();
    let mut id = 0;
    for _ in 0..MAX_DEPTH {
        if seen.contains(&current) {
            return None;
        }
        if id == 0 {
            id = native_window(&current);
        }
        if current == *host {
            return Some(id);
        }
        let next = parent(&current)?;
        seen.push(current);
        current = next;
    }
    None
}

pub(super) fn resolved_window(host: &El, element: &El) -> Result<(i32, u32, Rect), Failure> {
    let id = ancestor_window(host, element, |element| attr(element, "AXParent"), window_id)
        .ok_or_else(|| fail(ErrorCode::ActionFailed, "The input target is no longer linked to this app; observe again"))?;
    let (owner, bounds) =
        window_geometry(id).ok_or_else(|| fail(ErrorCode::NoWindow, "Input window ownership is unavailable; observe again"))?;
    Ok((owner, id, bounds))
}

pub(super) fn register_target(host: &El, element: &El) -> Result<i32, Failure> {
    let (owner, _, _) = resolved_window(host, element)?;
    crate::intervention::include_target(owner);
    active()?;
    Ok(owner)
}

pub(super) fn register_action_target(host: &El, element: &El) -> Result<(), Failure> {
    if window_id(element) == 0 && is_menu_item(element) && within(element, host) {
        if let Some(owner) = pid_of(host).filter(|owner| pid_of(element) == Some(*owner)) {
            crate::intervention::include_target(owner);
            return active();
        }
    }
    register_target(host, element).map(|_| ())
}

fn inside(inner: Rect, outer: Rect) -> bool {
    const SLACK: f64 = 4.0;
    inner.x >= outer.x - SLACK
        && inner.y >= outer.y - SLACK
        && inner.x + inner.w <= outer.x + outer.w + SLACK
        && inner.y + inner.h <= outer.y + outer.h + SLACK
}

pub(super) fn service_at(ax: &El, p: CGPoint) -> Result<(i32, El, u32, Rect), Failure> {
    let element = element_at(ax, p).ok_or_else(|| fail(ErrorCode::ActionFailed, "Cannot identify the input target; observe again"))?;
    let (owner, id, bounds) = resolved_window(ax, &element)?;
    Ok((owner, element, id, bounds))
}

pub(super) fn related_windows(pid: i32, window: &El, outer: Rect, extras: &[El]) -> Vec<u32> {
    let own = window_id(window);
    let mut found = vec![];
    let mut visited = 0;
    for (root, contained) in extras.iter().map(|root| (root, false)).chain(std::iter::once((window, true))) {
        let mut checked = HashSet::from([own]);
        let mut queue = std::collections::VecDeque::from([(root.clone(), 0)]);
        while let Some((element, depth)) = queue.pop_front() {
            visited += 1;
            if visited > 400 || cancellation::cancelled() {
                return found;
            }
            let id = window_id(&element);
            if !found.contains(&id) && checked.insert(id) {
                if let Ok((owner, id, bounds)) = resolved_window(root, &element) {
                    if !contained || (owner != pid && inside(bounds, outer)) {
                        found.push(id);
                    }
                }
            }
            if depth < MAX_DEPTH {
                queue.extend(attr(&element, "AXChildren").map(list).unwrap_or_default().into_iter().map(|child| (child, depth + 1)));
            }
        }
    }
    found
}

fn prepare_destination<T: PartialEq>(
    mut resolve: impl FnMut() -> Result<T, Failure>,
    activate: impl FnOnce(&T) -> Result<(), Failure>,
) -> Result<T, Failure> {
    let destination = resolve()?;
    activate(&destination)?;
    if resolve()? != destination {
        return Err(fail(ErrorCode::ActionFailed, "The keyboard destination changed while preparing input; observe again"));
    }
    Ok(destination)
}

fn keyboard_activation_window(host: &El, element: &El) -> Result<(i32, u32, Rect), Failure> {
    let pid =
        pid_of(host).filter(|pid| *pid > 0).ok_or_else(|| fail(ErrorCode::NoWindow, "The keyboard host is unavailable; observe again"))?;
    let id = ancestor_window(
        host,
        element,
        |element| attr(element, "AXParent"),
        |ancestor| {
            if !has_role(ancestor, &["AXWindow"]) {
                return 0;
            }
            let id = window_id(ancestor);
            if window_geometry(id).is_some_and(|(owner, _)| owner == pid) {
                id
            } else {
                0
            }
        },
    )
    .ok_or_else(|| fail(ErrorCode::ActionFailed, "The keyboard target is no longer linked to its host; observe again"))?;
    let (owner, bounds) = window_geometry(id)
        .filter(|(owner, _)| *owner == pid)
        .ok_or_else(|| fail(ErrorCode::NoWindow, "The keyboard host window is unavailable; observe again"))?;
    Ok((owner, id, bounds))
}

fn prepare_keyboard_host(host: &El, element: &El) -> Result<(), Failure> {
    register_target(host, element)?;
    prepare_destination(|| keyboard_activation_window(host, element), |(owner, window, _)| crate::focus::activate_target(*owner, *window))
        .map(|_| ())
}

fn keyboard_destination(host: &El, element: &El) -> Result<i32, Failure> {
    let (owner, _, _) = prepare_destination(
        || resolved_window(host, element),
        |(owner, _, _)| {
            crate::intervention::include_target(*owner);
            active()
        },
    )?;
    Ok(owner)
}

fn prepare_keyboard(host: &El, element: &El) -> Result<i32, Failure> {
    prepare_keyboard_host(host, element)?;
    keyboard_destination(host, element)
}

pub(super) fn keyboard_target(ax: &El) -> Result<(i32, El), Failure> {
    let activation_anchor = attr(ax, "AXFocusedUIElement")
        .or_else(|| window_of(ax))
        .ok_or_else(|| fail(ErrorCode::NoWindow, "Cannot identify the keyboard host window; observe again"))?;
    prepare_keyboard_host(ax, &activation_anchor)?;
    let focused = attr(ax, "AXFocusedUIElement");
    let element = focused
        .clone()
        .or_else(|| window_of(ax))
        .ok_or_else(|| fail(ErrorCode::NoWindow, "Cannot identify the keyboard target; observe again"))?;
    let owner = keyboard_destination(ax, &element)?;
    if attr(ax, "AXFocusedUIElement") != focused {
        return Err(fail(ErrorCode::ActionFailed, "The focused element changed while preparing keyboard input; observe again"));
    }
    Ok((owner, ax.clone()))
}

pub(super) fn check_menu_action(
    action: &Action,
    mut menu_press: impl FnMut(u32) -> Result<bool, Failure>,
    menu_open: impl FnOnce() -> Result<bool, Failure>,
) -> Result<(), Failure> {
    let guarded = match action {
        Action::Click { target: Target::Index(index), button: Button::Left, count: 1, modifiers, hold_ms: 0 } if modifiers.is_empty() => {
            !menu_press(*index)?
        }
        Action::Perform { index, action } if matches!(action.as_str(), "AXPress" | "Press") => !menu_press(*index)?,
        Action::Click { .. } | Action::Scroll { .. } | Action::Drag { .. } => true,
        _ => false,
    };
    if guarded && menu_open()? {
        return Err(fail(ErrorCode::ActionFailed, MENU_OPEN));
    }
    Ok(())
}

const MAX_MENU_CHECKS: usize = 128;

fn popup_menu_open<T>(
    popups: &[T],
    mut children: impl FnMut(&T) -> Result<Vec<T>, Failure>,
    mut visible_menu: impl FnMut(&T) -> Result<bool, Failure>,
) -> Result<bool, Failure> {
    let mut checked = 0;
    for popup in popups {
        active()?;
        checked += 1;
        if checked > MAX_MENU_CHECKS {
            return Err(menu_unavailable());
        }
        for child in children(popup)? {
            active()?;
            checked += 1;
            if checked > MAX_MENU_CHECKS {
                return Err(menu_unavailable());
            }
            if visible_menu(&child)? {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

fn menu_unavailable() -> Failure {
    fail(ErrorCode::ActionFailed, "Popup menu inspection exceeded the 128-check limit; pointer input cannot be verified")
}

fn menu_attribute(element: &El, name: &str) -> Result<CFType, Failure> {
    attr_status(element, name).map_err(|status| {
        fail(ErrorCode::ActionFailed, format!("Cannot read popup {name} (AXError {status}); pointer input cannot be verified"))
    })
}

fn menu_attribute_type(name: &str, expected: &str) -> Failure {
    fail(ErrorCode::ActionFailed, format!("Popup {name} is not {expected}; pointer input cannot be verified"))
}

pub(super) fn menu_open(ax: &El, popups: &[El]) -> Result<bool, Failure> {
    active()?;
    let kids = |e: &El| attr(e, "AXChildren").map(list).unwrap_or_default();
    let size = |e: &El| frame(e).map(|f| (f.w, f.h));
    if kids(ax).iter().any(|c| has_role(c, &["AXMenu"]) && menu_shown(bool_attr(c, "AXHidden"), bool_attr(c, "AXExpanded"), size(c)))
        || attr(ax, "AXMenuBar").is_some_and(|bar| kids(&bar).iter().any(|item| bool_attr(item, "AXSelected") == Some(true)))
    {
        return Ok(true);
    }
    popup_menu_open(
        popups,
        |popup| {
            if bool_attr(popup, "AXExpanded") == Some(false) {
                return Ok(vec![]);
            }
            let value = menu_attribute(popup, "AXChildren")?;
            if value.downcast::<CFArray>().is_none() {
                return Err(menu_attribute_type("AXChildren", "an array"));
            }
            Ok(list(value))
        },
        |child| {
            let role = menu_attribute(child, "AXRole")?.downcast::<CFString>().ok_or_else(|| menu_attribute_type("AXRole", "a string"))?;
            if role != "AXMenu" {
                return Ok(false);
            }
            let hidden =
                menu_attribute(child, "AXHidden")?.downcast::<CFBoolean>().ok_or_else(|| menu_attribute_type("AXHidden", "a boolean"))?;
            Ok(menu_shown(Some(bool::from(hidden)), None, size(child)))
        },
    )
}

fn menu_shown(hidden: Option<bool>, expanded: Option<bool>, size: Option<(f64, f64)>) -> bool {
    hidden != Some(true) && expanded != Some(false) && size.is_none_or(|(w, h)| w > 0.0 && h > 0.0)
}

pub(super) const MENU_OPEN: &str =
    "A menu is open, and pointer input inside or around it is unreliable. Click a menu item by its id, or press Escape to close the menu, then observe again.";

pub(super) fn is_menu_item(e: &El) -> bool {
    has_role(e, MENU_ITEMS)
}

fn in_web(e: &El) -> bool {
    let mut cur = Some(e.clone());
    for _ in 0..MAX_DEPTH {
        let Some(c) = cur else { return false };
        match str_attr(&c, "AXRole").as_deref() {
            Some("AXWebArea") => return true,
            Some("AXWindow") | Some("AXApplication") => return false,
            _ => cur = attr(&c, "AXParent"),
        }
    }
    false
}

pub(super) fn simulate(e: &El) -> bool {
    if is_menu_item(e) {
        return false;
    }
    if !actions(e).iter().any(|a| a == "AXPress") {
        return true;
    }
    has_role(e, SELECTS) || in_web(e)
}

pub(super) fn scroll_area(e: &El) -> Option<El> {
    let mut cur = Some(e.clone());
    for _ in 0..MAX_DEPTH {
        let c = cur?;
        if has_role(&c, &["AXScrollArea"]) {
            return Some(c);
        }
        if has_role(&c, &["AXWindow", "AXApplication"]) {
            return None;
        }
        cur = attr(&c, "AXParent");
    }
    None
}

pub(super) fn area_at(ax: &El, p: CGPoint) -> Option<El> {
    scroll_area(&element_at(ax, p)?)
}

fn number(e: &El, name: &str) -> Option<f64> {
    attr(e, name)?.downcast::<CFNumber>()?.to_f64()
}

pub(super) fn scroll_pixels(amount: Amount, direction: Direction, viewport: Option<Rect>, fallback: Rect) -> i32 {
    let view = viewport.unwrap_or(fallback);
    match amount {
        Amount::Pixels(n) => n as i32,
        Amount::Pages(n) => {
            let extent = if matches!(direction, Direction::Up | Direction::Down) { view.h } else { view.w };
            (n.clamp(0.0, 20.0) * 0.85 * extent) as i32
        }
    }
}

pub(super) fn scroll_pages(host: &El, area: &El, direction: Direction, pages: f64) -> Result<bool, Failure> {
    if pages.is_nan() || pages <= 0.0 {
        return Ok(false);
    }
    let (action, bar, sign) = match direction {
        Direction::Up => ("AXScrollUpByPage", "AXVerticalScrollBar", -1.0),
        Direction::Down => ("AXScrollDownByPage", "AXVerticalScrollBar", 1.0),
        Direction::Left => ("AXScrollLeftByPage", "AXHorizontalScrollBar", -1.0),
        Direction::Right => ("AXScrollRightByPage", "AXHorizontalScrollBar", 1.0),
    };
    let whole = pages.fract() == 0.0 && pages <= 20.0;
    if whole && actions(area).iter().any(|a| a == action) {
        for page in 0..pages as u32 {
            let status = perform_status(host, area, action)?;
            if page == 0 && matches!(status, ATTRIBUTE_UNSUPPORTED | ACTION_UNSUPPORTED) {
                return Ok(false);
            }
            action_result(action, status)?;
        }
        return Ok(true);
    }
    let Some(bar) = attr(area, bar).filter(|b| settable(b, "AXValue")) else { return Ok(false) };
    let (Some(value), Some(track)) = (number(&bar, "AXValue"), frame(&bar)) else { return Ok(false) };
    let knob = attr(&bar, "AXChildren").map(list).unwrap_or_default().into_iter().find(|c| has_role(c, &["AXValueIndicator"]));
    let Some(knob) = knob.and_then(|k| frame(&k)) else { return Ok(false) };
    let vertical = matches!(direction, Direction::Up | Direction::Down);
    let shown = if vertical { knob.h / track.h } else { knob.w / track.w };
    if !(shown > 0.0 && shown < 1.0) {
        return Ok(false);
    }
    let target = (value + sign * pages.min(20.0) * 0.85 * shown / (1.0 - shown)).clamp(0.0, 1.0);
    if (target - value).abs() < 1e-6 {
        return Ok(true);
    }
    register_target(host, &bar)?;
    let status = set_attr(&bar, "AXValue", &CFNumber::from(target).as_CFType());
    if status == 0 {
        Ok(true)
    } else {
        Err(fail(ErrorCode::ActionFailed, format!("setting the scroll position failed (AXError {status})")))
    }
}

fn date_value(before: &core_foundation::date::CFDate, value: &str, mask: u64, calendar: &objc2_foundation::NSCalendar) -> Option<CFType> {
    use objc2_foundation::{NSCalendarUnit as Unit, NSDate, NSDateFormatter, NSDateFormatterStyle as Style};
    if mask == 0 || mask & !0xee != 0 {
        return None;
    }
    let formatter = NSDateFormatter::new();
    formatter.setLenient(false);
    formatter.setCalendar(Some(calendar));
    let time_style = if mask & 2 != 0 { Style::MediumStyle } else { Style::ShortStyle };
    match mask {
        0xe0 => formatter.setDateStyle(Style::ShortStyle),
        0xc | 0xe => formatter.setTimeStyle(time_style),
        0xc0 => formatter.setDateFormat(Some(&NSString::from_str("MMMM yyyy"))),
        _ => {
            formatter.setDateStyle(Style::ShortStyle);
            formatter.setTimeStyle(time_style);
        }
    }
    let parsed = formatter.dateFromString(&NSString::from_str(value))?;
    let units = [
        (0x80, Unit::Era),
        (0x80, Unit::Year),
        (0x40, Unit::Month),
        (0x20, Unit::Day),
        (8, Unit::Hour),
        (4, Unit::Minute),
        (2, Unit::Second),
    ];
    let all = units.iter().fold(Unit::Era | Unit::Nanosecond, |all, (_, unit)| all | *unit);
    let original = NSDate::dateWithTimeIntervalSinceReferenceDate(before.abs_time());
    let components = calendar.components_fromDate(all, &original);
    for (bit, unit) in units {
        if mask & bit != 0 {
            components.setValue_forComponent(calendar.component_fromDate(unit, &parsed), unit);
        }
    }
    let date = calendar.dateFromComponents(&components)?;
    if units.iter().any(|(_, unit)| calendar.component_fromDate(*unit, &date) != components.valueForComponent(*unit)) {
        return None;
    }
    Some(core_foundation::date::CFDate::new(date.timeIntervalSinceReferenceDate()).as_CFType())
}

fn has_focus(host: &El, element: &El) -> bool {
    bool_attr(element, "AXFocused") == Some(true) || attr(host, "AXFocusedUIElement").as_ref() == Some(element)
}

pub(super) fn focus_field(host: &El, element: &El, click: impl FnOnce() -> Result<(), Failure>) -> Result<(), Failure> {
    register_target(host, element)?;
    if has_focus(host, element) {
        return Ok(());
    }
    if settable(element, "AXFocused") {
        let status = set_attr(element, "AXFocused", &CFBoolean::true_value().as_CFType());
        if status != 0 {
            return Err(fail(ErrorCode::ActionFailed, format!("Focusing the element failed (AXError {status})")));
        }
        return register_target(host, element).map(|_| ());
    }
    click()?;
    if !has_focus(host, element) {
        return Err(fail(ErrorCode::ActionFailed, "The element did not acquire keyboard focus; observe again"));
    }
    register_target(host, element)?;
    Ok(())
}

pub(super) fn set_value(
    pid: i32,
    e: &El,
    index: u32,
    value: &str,
    submit: Option<bool>,
    focus: impl FnOnce() -> Result<(), Failure>,
) -> Result<(), Failure> {
    if secure_element(e) {
        return Err(fail(
            ErrorCode::ActionFailed,
            format!("element {index} is a password field; setValue never reads password fields, so it cannot verify them. Click it and use typeText"),
        ));
    }
    if !settable(e, "AXValue") {
        return Err(fail(
            ErrorCode::ActionFailed,
            format!("element {index}'s value cannot be set; click it and use typeText or paste, or use its controls"),
        ));
    }
    let before = attr(e, "AXValue");
    let bad = |kind: &str| fail(ErrorCode::ActionFailed, format!("element {index} holds a {kind}, and {value:?} is not one"));
    let new = match &before {
        Some(v) if v.downcast::<CFBoolean>().is_some() => {
            CFBoolean::from(text::flag(value).ok_or_else(|| bad("true/false value"))?).as_CFType()
        }
        Some(v) if v.downcast::<CFNumber>().is_some() => {
            let n = text::number(value).ok_or_else(|| bad("number"))?;
            if n.fract() == 0.0 && n.abs() < 9e15 {
                CFNumber::from(n as i64).as_CFType()
            } else {
                CFNumber::from(n).as_CFType()
            }
        }
        Some(v) if v.downcast::<core_foundation::date::CFDate>().is_some() => {
            let mask = attr(e, "AXDateTimeComponents").and_then(|v| v.downcast::<CFNumber>()).and_then(|v| v.to_i64()).unwrap_or(0xee);
            date_value(
                &v.downcast::<core_foundation::date::CFDate>().unwrap(),
                value,
                mask as u64,
                &objc2_foundation::NSCalendar::currentCalendar(),
            )
            .ok_or_else(|| bad("valid date/time in the system's format"))?
        }
        _ => cfs(value).as_CFType(),
    };
    let host = app_element(pid);
    let texty = has_role(e, TEXT_ROLES);
    let require_focus = || {
        if has_focus(&host, e) {
            Ok(())
        } else {
            Err(fail(ErrorCode::ActionFailed, format!("element {index} does not have keyboard focus; observe it before continuing")))
        }
    };
    if texty {
        focus()?;
    } else {
        register_target(&host, e)?;
    }
    active()?;
    match set_attr(e, "AXValue", &new) {
        0 => {}
        n => return Err(fail(ErrorCode::ActionFailed, format!("setting element {index}'s value failed (AXError {n})"))),
    }
    let want = held(&new).ok_or_else(|| fail(ErrorCode::ActionFailed, format!("element {index}'s new value could not be prepared")))?;
    let old = before.as_ref().and_then(held);
    let mut now = None;
    crate::outcome::after(
        || {
            now = attr(e, "AXValue").as_ref().and_then(held);
            Ok(crate::outcome::Check::new(now.as_ref().is_some_and(|now| text::holds(&want, now)), ""))
        },
        SETTLE_MAX.as_millis() as u32,
        cancellation::wait,
        cancellation::cancelled,
    )?;
    match now {
        Some(now) if text::holds(&want, &now) => {}
        Some(now) if texty && Some(&now) == old.as_ref() => {
            return Err(fail(
                ErrorCode::ActionFailed,
                format!(
                    "element {index} did not take the value (it still reads {:?}); click it and use typeText or paste",
                    clip(&now.shown(), 80)
                ),
            ))
        }
        Some(now) => {
            return Err(fail(
                ErrorCode::ActionFailed,
                format!("element {index} reads {:?} after the write, not {value:?}; observe it before retrying", clip(&now.shown(), 80)),
            ))
        }
        None => {
            return Err(fail(
                ErrorCode::ActionFailed,
                format!("element {index}'s value could not be read back after the write, so it is unconfirmed; observe it before retrying"),
            ))
        }
    }
    if submit == Some(true) {
        if actions(e).iter().any(|a| a == "AXConfirm") {
            perform(&host, e, "AXConfirm")?;
        } else {
            let target = prepare_keyboard(&host, e)?;
            require_focus()?;
            key(target, chord("return")?.code, CGEventFlags::empty(), None, 0)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn keyboard_preparation_preserves_destination_and_propagates_detachment() {
        let mut resolutions = [Ok((7, 81)), Ok((7, 81))].into_iter();
        let mut activated = None;
        assert_eq!(
            prepare_destination(
                || resolutions.next().unwrap(),
                |destination| {
                    activated = Some(*destination);
                    Ok(())
                }
            )
            .unwrap(),
            (7, 81)
        );
        assert_eq!(activated, Some((7, 81)));
        let mut resolutions = [Ok((7, 81)), Ok((9, 92))].into_iter();
        assert!(prepare_destination(|| resolutions.next().unwrap(), |_| Ok(())).is_err());
        let mut resolutions = [Ok((7, 81)), Err(fail(ErrorCode::NoWindow, "detached"))].into_iter();
        assert!(prepare_destination(|| resolutions.next().unwrap(), |_| Ok(())).is_err());
        assert!(prepare_destination::<(i32, u32)>(|| Err(fail(ErrorCode::NoWindow, "detached")), |_| panic!("unresolved target")).is_err());
    }

    #[test]
    fn input_window_uses_nearest_ancestor_only_after_proving_host_link() {
        let parent = |node: &u32| (*node > 0).then(|| node - 1);
        assert_eq!(ancestor_window(&0, &3, parent, |node| if *node == 1 { 81 } else { 0 }), Some(81));
        assert_eq!(ancestor_window(&0, &3, parent, |node| if *node == 3 { 92 } else { 81 }), Some(92));
        assert_eq!(ancestor_window(&0, &3, parent, |_| 0), Some(0));
        assert_eq!(ancestor_window(&0, &3, |_| None, |_| 92), None);
        assert_eq!(ancestor_window(&0, &3, |_| Some(3), |_| 92), None);
        assert_eq!(ancestor_window(&0, &(MAX_DEPTH as u32), parent, |_| 92), None);
        let mut window_reads = Vec::new();
        assert_eq!(
            ancestor_window(&0, &3, parent, |node| {
                window_reads.push(*node);
                92
            }),
            Some(92)
        );
        assert_eq!(window_reads, vec![3]);
    }

    #[test]
    fn input_window_revalidation_tracks_original_anchor_reparenting() {
        let resolve = |ancestor| {
            ancestor_window(
                &0,
                &3,
                |node| match *node {
                    3 => ancestor,
                    1 | 2 => Some(0),
                    _ => None,
                },
                |node| match *node {
                    1 => 81,
                    2 => 92,
                    _ => 0,
                },
            )
        };
        assert_eq!(resolve(Some(1)), Some(81));
        assert_eq!(resolve(Some(2)), Some(92));
        assert_eq!(resolve(None), None);
    }

    #[test]
    fn menu_preflight_covers_press_aliases_and_pointer_variants() {
        let click = Action::Click { target: Target::Index(3), button: Button::Left, count: 1, modifiers: vec![], hold_ms: 0 };
        assert!(check_menu_action(&click, |_| Ok(true), || panic!("safe menu press")).is_ok());
        assert!(check_menu_action(&click, |_| Ok(false), || Ok(true)).is_err());
        for name in ["Press", "AXPress"] {
            let action = Action::Perform { index: 3, action: name.into() };
            assert!(check_menu_action(&action, |_| Ok(false), || Ok(true)).is_err());
            assert!(check_menu_action(&action, |_| Ok(true), || panic!("safe menu press")).is_ok());
        }
        for action in [
            Action::Click { button: Button::Right, target: Target::Index(3), count: 1, modifiers: vec![], hold_ms: 0 },
            Action::Click { button: Button::Left, target: Target::Index(3), count: 2, modifiers: vec![], hold_ms: 0 },
            Action::Scroll { target: Some(Target::Index(3)), direction: Direction::Down, amount: Amount::Pixels(10) },
            Action::Drag { from: Point { x: 1.0, y: 1.0 }, to: Point { x: 2.0, y: 2.0 } },
        ] {
            assert!(check_menu_action(&action, |_| panic!("pointer route"), || Ok(true)).is_err());
            assert!(check_menu_action(&action, |_| panic!("pointer route"), || Ok(false)).is_ok());
        }
        for action in [Action::Perform { index: 3, action: "AXCancel".into() }, Action::PressKey { key: "ESC".into(), hold_ms: 0 }] {
            assert!(check_menu_action(&action, |_| panic!("nonpointer action"), || panic!("nonpointer action")).is_ok());
        }
        assert!(check_menu_action(&click, |_| Ok(false), || Err(menu_unavailable())).is_err());
    }

    #[test]
    fn only_menus_that_are_actually_shown_block_pointer_input() {
        assert!(super::menu_shown(Some(false), None, Some((180.0, 240.0))));
        assert!(super::menu_shown(None, None, None));
        assert!(super::menu_shown(Some(false), Some(true), Some((180.0, 240.0))));
        assert!(!super::menu_shown(Some(true), None, Some((180.0, 240.0))));
        assert!(!super::menu_shown(Some(false), Some(false), Some((180.0, 240.0))));
        assert!(!super::menu_shown(Some(false), None, Some((0.0, 0.0))));
        assert!(!super::menu_shown(Some(false), None, Some((180.0, 0.0))));
    }

    #[test]
    fn popup_candidates_use_current_children_and_refuse_unknown_state() {
        assert!(super::popup_menu_open(&[1], |_| Ok(vec![2]), |child| Ok(*child == 2)).unwrap());
        assert!(!super::popup_menu_open(&[1], |_| Ok(vec![]), |_| panic!("no children")).unwrap());
        assert!(!super::popup_menu_open(&[1], |_| Ok(vec![2]), |_| Ok(false)).unwrap());
        assert!(super::popup_menu_open(&[1], |_| Err(super::menu_unavailable()), |_| Ok(false)).is_err());
        assert!(super::popup_menu_open(&[1], |_| Ok(vec![2]), |_| Err(super::menu_unavailable())).is_err());
        assert!(super::popup_menu_open(&[1], |_| Ok(vec![2; super::MAX_MENU_CHECKS]), |_| Ok(false)).is_err());
    }

    use super::*;

    #[test]
    fn date_values_preserve_components_outside_the_control() {
        use core_foundation::date::CFDate;
        use objc2_foundation::{NSCalendar, NSCalendarUnit as Unit, NSDate, NSDateFormatter, NSDateFormatterStyle as Style};
        let calendar = NSCalendar::currentCalendar();
        let original = NSDate::dateWithTimeIntervalSinceReferenceDate(737_985_757.0);
        let target = NSDate::dateWithTimeIntervalSinceReferenceDate(738_165_123.0);
        let before = CFDate::new(original.timeIntervalSinceReferenceDate());
        for (mask, changed, preserved) in [
            (0xe0, vec![Unit::Year, Unit::Month, Unit::Day], vec![Unit::Hour, Unit::Minute, Unit::Second]),
            (0xc, vec![Unit::Hour, Unit::Minute], vec![Unit::Year, Unit::Month, Unit::Day, Unit::Second]),
            (0xe, vec![Unit::Hour, Unit::Minute, Unit::Second], vec![Unit::Year, Unit::Month, Unit::Day]),
            (0xee, vec![Unit::Year, Unit::Month, Unit::Day, Unit::Hour, Unit::Minute, Unit::Second], vec![]),
        ] {
            let formatter = NSDateFormatter::new();
            if mask & 0xe0 != 0 {
                formatter.setDateStyle(Style::ShortStyle);
            }
            if mask & 0xe != 0 {
                formatter.setTimeStyle(if mask & 2 != 0 { Style::MediumStyle } else { Style::ShortStyle });
            }
            let value = formatter.stringFromDate(&target).to_string();
            let result = date_value(&before, &value, mask, &calendar).unwrap().downcast::<CFDate>().unwrap();
            let result = NSDate::dateWithTimeIntervalSinceReferenceDate(result.abs_time());
            for unit in changed {
                assert_eq!(calendar.component_fromDate(unit, &result), calendar.component_fromDate(unit, &target));
            }
            for unit in preserved {
                assert_eq!(calendar.component_fromDate(unit, &result), calendar.component_fromDate(unit, &original));
            }
        }
        assert!(date_value(&before, "not a date", 0xe0, &calendar).is_none());
        assert!(date_value(&before, "not a time", 0xc, &calendar).is_none());
    }

    #[test]
    fn date_values_update_era_with_year() {
        use core_foundation::date::CFDate;
        use objc2_foundation::{
            NSCalendar, NSCalendarIdentifierJapanese, NSCalendarUnit as Unit, NSDate, NSDateFormatter, NSDateFormatterStyle,
        };
        let calendar = NSCalendar::calendarWithIdentifier(unsafe { NSCalendarIdentifierJapanese }).unwrap();
        let original = NSDate::dateWithTimeIntervalSinceReferenceDate(550_000_000.0);
        let target = NSDate::dateWithTimeIntervalSinceReferenceDate(738_165_123.0);
        assert_ne!(calendar.component_fromDate(Unit::Era, &original), calendar.component_fromDate(Unit::Era, &target));
        let formatter = NSDateFormatter::new();
        formatter.setCalendar(Some(&calendar));
        formatter.setDateStyle(NSDateFormatterStyle::ShortStyle);
        let value = formatter.stringFromDate(&target).to_string();
        let result = date_value(&CFDate::new(original.timeIntervalSinceReferenceDate()), &value, 0xe0, &calendar)
            .unwrap()
            .downcast::<CFDate>()
            .unwrap();
        let result = NSDate::dateWithTimeIntervalSinceReferenceDate(result.abs_time());
        for unit in [Unit::Era, Unit::Year, Unit::Month, Unit::Day] {
            assert_eq!(calendar.component_fromDate(unit, &result), calendar.component_fromDate(unit, &target));
        }
    }

    #[test]
    fn date_values_reject_normalization_of_hidden_day() {
        use core_foundation::date::CFDate;
        use objc2_foundation::{NSCalendar, NSCalendarUnit as Unit, NSDate, NSDateFormatter};
        let calendar = NSCalendar::currentCalendar();
        let components =
            calendar.components_fromDate(Unit::Year | Unit::Month | Unit::Day, &NSDate::dateWithTimeIntervalSinceReferenceDate(0.0));
        components.setValue_forComponent(2024, Unit::Year);
        components.setValue_forComponent(1, Unit::Month);
        components.setValue_forComponent(31, Unit::Day);
        let original = calendar.dateFromComponents(&components).unwrap();
        components.setValue_forComponent(2, Unit::Month);
        components.setValue_forComponent(1, Unit::Day);
        let target = calendar.dateFromComponents(&components).unwrap();
        let formatter = NSDateFormatter::new();
        formatter.setDateFormat(Some(&NSString::from_str("MMMM yyyy")));
        let value = formatter.stringFromDate(&target).to_string();
        assert!(date_value(&CFDate::new(original.timeIntervalSinceReferenceDate()), &value, 0xc0, &calendar).is_none());
    }

    #[test]
    fn index_click_requires_a_positive_target_hit() {
        let rect = Rect { x: 10.0, y: 20.0, w: 100.0, h: 80.0 };
        for hits in [vec![None; 5], vec![Some("ancestor"); 5], vec![None, Some("cover"), Some("ancestor"), None, Some("cover")]] {
            let mut hits = hits.into_iter();
            assert!(clickable_point(rect, |_| hits.next().flatten(), |hit| *hit == "target" || *hit == "descendant").is_err());
        }
        let mut hits = [Some("cover"), None, Some("descendant")].into_iter();
        let descendant = clickable_point(rect, |_| hits.next().flatten(), |hit| *hit == "target" || *hit == "descendant").unwrap();
        assert_eq!((descendant.x, descendant.y), (85.0, 60.0));
        let target = clickable_point(rect, |_| Some("target"), |hit| *hit == "target").unwrap();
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
