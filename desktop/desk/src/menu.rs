pub fn shortcut(key: Option<&str>, glyph: Option<i64>, modifiers: Option<i64>) -> Option<String> {
    let key = key.and_then(key_name).or_else(|| glyph.and_then(glyph_name))?;
    let m = modifiers.unwrap_or(0);
    let held = [(m & 16 != 0, "fn"), (m & 4 != 0, "ctrl"), (m & 2 != 0, "opt"), (m & 1 != 0, "shift"), (m & 8 == 0, "cmd")];
    let mut parts: Vec<String> = held.iter().filter(|(on, _)| *on).map(|(_, name)| name.to_string()).collect();
    parts.push(key);
    Some(parts.join("+"))
}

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

pub fn commands(key: &str) -> bool {
    crate::keys::parse(key).is_some_and(|chord| chord.flags & crate::keys::COMMAND != 0)
}

pub fn same_chord(shortcut: &str, key: &str) -> bool {
    match (crate::keys::parse(shortcut), crate::keys::parse(key)) {
        (Some(item), Some(wanted)) => item.code == wanted.code && item.flags == wanted.flags,
        _ => false,
    }
}

pub fn same(title: &str, wanted: &str) -> bool {
    let norm = |s: &str| s.trim().replace("...", "…").to_lowercase();
    norm(title) == norm(wanted)
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn menu_shortcuts_match_pressed_chords() {
        let item = |key, modifiers| shortcut(Some(key), None, Some(modifiers)).unwrap();
        assert!(same_chord(&item("C", 0), "cmd+c"));
        assert!(same_chord(&item("T", 1), "Command+Shift+T"));
        assert!(same_chord(&item("?", 0), "cmd+shift+/"));
        assert!(!same_chord(&item("T", 1), "cmd+t"));
        assert!(!same_chord(&item("Z", 0), "cmd+shift+z"));
        assert!(!same_chord(&item("W", 2), "cmd+w"));
        assert!(commands("cmd+v") && commands("super+a"));
        assert!(!commands("ctrl+c") && !commands("return") && !commands("cmd+nokey"));
    }

    #[test]
    fn titles_match_case_and_ellipsis_insensitively() {
        assert!(same("Start Recording", "start recording"));
        assert!(same("Save As…", "Save As..."));
        assert!(!same("Start Recording", "Start"));
    }
}
