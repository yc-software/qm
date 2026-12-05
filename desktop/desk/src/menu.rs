use crate::protocol::{Action, Button, ErrorCode, Failure, MenuItem, Reply, Target};

#[cfg(any(target_os = "macos", test))]
pub fn shortcut(key: Option<&str>, glyph: Option<i64>, modifiers: Option<i64>) -> Option<String> {
    let key = key.and_then(key_name).or_else(|| glyph.and_then(glyph_name))?;
    let m = modifiers.unwrap_or(0);
    let held = [(m & 16 != 0, "fn"), (m & 4 != 0, "ctrl"), (m & 2 != 0, "opt"), (m & 1 != 0, "shift"), (m & 8 == 0, "cmd")];
    let mut parts: Vec<String> = held.iter().filter(|(on, _)| *on).map(|(_, name)| name.to_string()).collect();
    parts.push(key);
    Some(parts.join("+"))
}

#[cfg(any(target_os = "macos", test))]
fn key_name(s: &str) -> Option<String> {
    let mut chars = s.chars();
    let c = chars.next()?;
    if chars.next().is_some() {
        return None;
    }
    let name = match c {
        '\r' | '\u{3}' => "return",
        '\t' => "tab",
        ' ' => "space",
        '\u{8}' | '\u{7f}' => "delete",
        '\u{1b}' => "escape",
        '\u{f700}' => "up",
        '\u{f701}' => "down",
        '\u{f702}' => "left",
        '\u{f703}' => "right",
        '\u{f704}'..='\u{f717}' => return Some(format!("f{}", c as u32 - 0xf703)),
        '\u{f728}' => "forwarddelete",
        '\u{f729}' => "home",
        '\u{f72b}' => "end",
        '\u{f72c}' => "pageup",
        '\u{f72d}' => "pagedown",
        c if c.is_control() || ('\u{f700}'..='\u{f8ff}').contains(&c) => return None,
        c => return Some(c.to_lowercase().collect()),
    };
    Some(name.into())
}

#[cfg(any(target_os = "macos", test))]
fn glyph_name(glyph: i64) -> Option<String> {
    let name = match glyph {
        2 => "tab",
        4 | 11 => "return",
        9 => "space",
        10 => "forwarddelete",
        23 => "delete",
        27 => "escape",
        98 => "pageup",
        100 => "left",
        101 => "right",
        102 => "home",
        104 => "up",
        105 => "end",
        106 => "down",
        107 => "pagedown",
        111..=122 => return Some(format!("f{}", glyph - 110)),
        135..=137 => return Some(format!("f{}", glyph - 122)),
        _ => return None,
    };
    Some(name.into())
}

pub fn same(title: &str, wanted: &str) -> bool {
    let norm = |s: &str| s.trim().replace("...", "…").to_lowercase();
    norm(title) == norm(wanted)
}

pub fn walk<E>(elements: &[E], read: &mut impl FnMut(&E) -> Result<(MenuItem, Vec<E>), Failure>) -> Result<Vec<MenuItem>, Failure> {
    let mut out = vec![];
    for e in elements {
        let (mut item, submenu) = read(e)?;
        if !item.title.is_empty() {
            item.items = walk(&submenu, read)?;
            out.push(item);
        }
    }
    Ok(out)
}

type Picked<E> = (E, MenuItem, Vec<E>);

fn pick<E: Clone>(
    level: &[E],
    wanted: &str,
    found: &[String],
    read: &mut impl FnMut(&E) -> Result<(MenuItem, Vec<E>), Failure>,
) -> Result<Picked<E>, Failure> {
    let mut items = vec![];
    for e in level {
        let (item, submenu) = read(e)?;
        if !item.title.is_empty() {
            items.push((e.clone(), item, submenu));
        }
    }
    let titles = items.iter().map(|(_, item, _)| format!("\"{}\"", item.title)).collect::<Vec<_>>().join(", ");
    let picked = items.into_iter().find(|(_, item, _)| same(&item.title, wanted));
    let place = if found.is_empty() { "The menu bar".to_string() } else { found.join(" → ") };
    let (e, item, submenu) =
        picked.ok_or_else(|| Failure::new(ErrorCode::ActionFailed, format!("{place} has no item \"{wanted}\"; it has: {titles}")))?;
    if !item.enabled {
        let path = [found, std::slice::from_ref(&item.title)].concat().join(" → ");
        return Err(Failure::new(ErrorCode::ActionFailed, format!("{path} is disabled")));
    }
    Ok((e, item, submenu))
}

pub fn press<E: Clone, H>(
    path: &[String],
    bar: impl FnOnce() -> Result<(H, Vec<E>), Failure>,
    mut read: impl FnMut(&E) -> Result<(MenuItem, Vec<E>), Failure>,
    mut open: impl FnMut(&E, Vec<E>) -> Result<Vec<E>, Failure>,
    perform: impl FnOnce(&H, &E) -> Result<(), Failure>,
) -> Result<Reply, Failure> {
    let Some((last, menus)) = path.split_last().filter(|(_, menus)| !menus.is_empty()) else {
        return Err(Failure::new(ErrorCode::BadRequest, "path names a menu and an item in it, e.g. [\"File\", \"Save\"]"));
    };
    let (host, mut level) = bar()?;
    let mut found = vec![];
    for wanted in menus {
        let (menu, item, submenu) = pick(&level, wanted, &found, &mut read)?;
        found.push(item.title);
        level = open(&menu, submenu)?;
    }
    let (target, item, submenu) = pick(&level, last, &found, &mut read)?;
    found.push(item.title);
    if !submenu.is_empty() {
        return Err(Failure::new(ErrorCode::ActionFailed, format!("{} opens a submenu; add the item to press", found.join(" → "))));
    }
    perform(&host, &target)?;
    Ok(Reply::MenuPressed { path: found })
}

pub const MENU_OPEN: &str =
    "A menu is open, and pointer input inside or around it is unreliable. Click a menu item by its id, or press Escape to close the menu, then observe again.";

pub fn check_action(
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
        return Err(Failure::new(ErrorCode::ActionFailed, MENU_OPEN));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{Amount, Direction, Point};

    #[test]
    fn shortcuts_read_as_press_key_chords() {
        assert_eq!(shortcut(Some("R"), None, Some(1)).as_deref(), Some("shift+cmd+r"));
        assert_eq!(shortcut(Some("N"), None, Some(0)).as_deref(), Some("cmd+n"));
        assert_eq!(shortcut(Some("F"), None, Some(6)).as_deref(), Some("ctrl+opt+cmd+f"));
        assert_eq!(shortcut(Some("\u{f705}"), None, Some(8)).as_deref(), Some("f2"));
        assert_eq!(shortcut(None, Some(112), Some(4)).as_deref(), Some("ctrl+cmd+f2"));
        assert_eq!(shortcut(None, Some(23), None).as_deref(), Some("cmd+delete"));
        assert_eq!(shortcut(Some(","), None, None).as_deref(), Some("cmd+,"));
        assert_eq!(shortcut(Some("F"), None, Some(24)).as_deref(), Some("fn+f"));
        assert_eq!(shortcut(None, None, Some(1)), None);
        assert_eq!(shortcut(Some(""), Some(0), None), None);
    }

    #[test]
    fn titles_match_case_and_ellipsis_insensitively() {
        assert!(same("Start Recording", "start recording"));
        assert!(same("Save As…", "Save As..."));
        assert!(!same("Start Recording", "Start"));
    }

    #[test]
    fn menu_preflight_covers_press_aliases_and_pointer_variants() {
        let click = Action::Click { target: Target::Index(3), button: Button::Left, count: 1, modifiers: vec![], hold_ms: 0 };
        assert!(check_action(&click, |_| Ok(true), || panic!("safe menu press")).is_ok());
        assert!(check_action(&click, |_| Ok(false), || Ok(true)).is_err());
        for name in ["Press", "AXPress"] {
            let action = Action::Perform { index: 3, action: name.into() };
            assert!(check_action(&action, |_| Ok(false), || Ok(true)).is_err());
            assert!(check_action(&action, |_| Ok(true), || panic!("safe menu press")).is_ok());
        }
        for action in [
            Action::Click { button: Button::Right, target: Target::Index(3), count: 1, modifiers: vec![], hold_ms: 0 },
            Action::Click { button: Button::Left, target: Target::Index(3), count: 2, modifiers: vec![], hold_ms: 0 },
            Action::Scroll { target: Some(Target::Index(3)), direction: Direction::Down, amount: Amount::Pixels(10) },
            Action::Drag { from: Point { x: 1.0, y: 1.0 }, to: Point { x: 2.0, y: 2.0 } },
        ] {
            assert!(check_action(&action, |_| panic!("pointer route"), || Ok(true)).is_err());
            assert!(check_action(&action, |_| panic!("pointer route"), || Ok(false)).is_ok());
        }
        for action in [Action::Perform { index: 3, action: "AXCancel".into() }, Action::PressKey { key: "ESC".into(), hold_ms: 0 }] {
            assert!(check_action(&action, |_| panic!("nonpointer action"), || panic!("nonpointer action")).is_ok());
        }
        assert!(check_action(&click, |_| Ok(false), || Err(Failure::new(ErrorCode::ActionFailed, "unknown"))).is_err());
    }
}
