use super::*;

const ITEM: [&str; 7] =
    ["AXTitle", "AXEnabled", "AXMenuItemMarkChar", "AXMenuItemCmdChar", "AXMenuItemCmdGlyph", "AXMenuItemCmdModifiers", "AXChildren"];

thread_local! {
    static ITEM_NAMES: CFArray<CFString> = CFArray::from_CFTypes(&ITEM.map(cfs));
}

fn checked(name: &str, read: Result<CFType, i32>) -> Result<Option<CFType>, Failure> {
    match read {
        Ok(value) => Ok(Some(value)),
        Err(NO_VALUE | ATTRIBUTE_UNSUPPORTED) => Ok(None),
        Err(status) => Err(fail(ErrorCode::ActionFailed, format!("reading the menu's {name} failed (AXError {status})"))),
    }
}

fn read_attr(e: &El, name: &str) -> Result<Option<CFType>, Failure> {
    checked(name, attr_status(e, name))
}

fn ax_error(value: &CFType) -> Option<i32> {
    let mut status = 0i32;
    let is_error = unsafe { CFGetTypeID(value.as_CFTypeRef()) == AXValueGetTypeID() && AXValueGetType(value.as_CFTypeRef()) == 5 };
    (is_error && unsafe { AXValueGetValue(value.as_CFTypeRef(), 5, &mut status as *mut i32 as *mut c_void) }).then_some(status)
}

fn children(e: &El) -> Result<Vec<El>, Failure> {
    Ok(read_attr(e, "AXChildren")?.map(list).unwrap_or_default())
}

fn app_menus(ax: &El) -> Result<Option<Vec<El>>, Failure> {
    let Some(bar) = read_attr(ax, "AXMenuBar")? else { return Ok(None) };
    let mut menus = vec![];
    for menu in children(&bar)? {
        if read_attr(&menu, "AXTitle")?.and_then(|t| text_of(&t)).as_deref() != Some("Apple") {
            menus.push(menu);
        }
    }
    Ok(Some(menus))
}

fn menu_bar(query: &str) -> Result<(El, Vec<El>), Failure> {
    let app = resolve(query, |_| Ok(()))?;
    let ax = app_element(app.pid);
    let menus = app_menus(&ax)?.ok_or_else(|| fail(ErrorCode::ActionFailed, format!("{} has no menu bar", app.name)))?;
    Ok((ax, menus))
}

fn find(level: &[El], key: &str) -> Result<Option<El>, Failure> {
    for e in level {
        let (item, submenu) = read(e)?;
        if !submenu.is_empty() {
            if let Some(found) = find(&submenu, key)? {
                return Ok(Some(found));
            }
        } else if item.enabled && item.shortcut.as_deref().is_some_and(|shortcut| crate::menu::same_chord(shortcut, key)) {
            return Ok(Some(e.clone()));
        }
    }
    Ok(None)
}

pub(super) fn shortcut(ax: &El, key: &str) -> Result<Option<El>, Failure> {
    match app_menus(ax)? {
        Some(menus) => find(&menus, key),
        None => Ok(None),
    }
}

fn read(e: &El) -> Result<(MenuItem, Vec<El>), Failure> {
    let mut values: CFTypeRef = std::ptr::null();
    let status =
        ITEM_NAMES.with(|names| unsafe { AXUIElementCopyMultipleAttributeValues(e.as_CFTypeRef(), names.as_CFTypeRef(), 0, &mut values) });
    let values = ax_result(status, values)
        .map(list)
        .ok_or_else(|| fail(ErrorCode::ActionFailed, format!("reading a menu item failed (AXError {status})")))?;
    let mut v = vec![];
    for (i, name) in ITEM.iter().enumerate() {
        let value = values.get(i).cloned().ok_or(NO_VALUE);
        v.push(checked(name, value.and_then(|value| ax_error(&value).map_or(Ok(value), Err)))?);
    }
    let text = |i: usize| v[i].as_ref().and_then(text_of);
    let number = |i: usize| v[i].as_ref().and_then(|x| x.downcast::<CFNumber>()).and_then(|n| n.to_i64());
    let mut submenu = vec![];
    for menu in v[6].clone().map(list).unwrap_or_default() {
        submenu.extend(children(&menu)?);
    }
    let item = MenuItem {
        title: text(0).map(|t| t.trim().to_string()).unwrap_or_default(),
        enabled: v[1].as_ref().and_then(|x| x.downcast::<CFBoolean>()).map(bool::from).unwrap_or(true),
        checked: text(2).is_some_and(|mark| !mark.trim().is_empty()),
        shortcut: crate::menu::shortcut(text(3).as_deref(), number(4), number(5)),
        items: vec![],
    };
    Ok((item, submenu))
}

fn walk(elements: &[El]) -> Result<Vec<MenuItem>, Failure> {
    let mut out = vec![];
    for e in elements {
        let (mut item, submenu) = read(e)?;
        if !item.title.is_empty() {
            item.items = walk(&submenu)?;
            out.push(item);
        }
    }
    Ok(out)
}

pub(super) fn reply(query: &str) -> Result<Reply, Failure> {
    let (_, menus) = menu_bar(query)?;
    Ok(Reply::MenuBar { menus: walk(&menus)? })
}

fn pick(level: &[El], wanted: &str, found: &[String]) -> Result<(El, MenuItem, Vec<El>), Failure> {
    let mut items = vec![];
    for e in level {
        let (item, submenu) = read(e)?;
        if !item.title.is_empty() {
            items.push((e.clone(), item, submenu));
        }
    }
    let titles = items.iter().map(|(_, item, _)| format!("\"{}\"", item.title)).collect::<Vec<_>>().join(", ");
    let picked = items.into_iter().find(|(_, item, _)| crate::menu::same(&item.title, wanted));
    let place = if found.is_empty() { "The menu bar".to_string() } else { found.join(" → ") };
    let (e, item, submenu) =
        picked.ok_or_else(|| fail(ErrorCode::ActionFailed, format!("{place} has no item \"{wanted}\"; it has: {titles}")))?;
    if !item.enabled {
        let path = [found, std::slice::from_ref(&item.title)].concat().join(" → ");
        return Err(fail(ErrorCode::ActionFailed, format!("{path} is disabled")));
    }
    Ok((e, item, submenu))
}

pub(super) fn press(query: &str, path: &[String]) -> Result<Reply, Failure> {
    let Some((last, menus)) = path.split_last().filter(|(_, menus)| !menus.is_empty()) else {
        return Err(fail(ErrorCode::BadRequest, "path names a menu and an item in it, e.g. [\"File\", \"Save\"]"));
    };
    let (ax, mut level) = menu_bar(query)?;
    let mut found = vec![];
    for wanted in menus {
        let (_, item, submenu) = pick(&level, wanted, &found)?;
        found.push(item.title);
        level = submenu;
    }
    let (target, item, submenu) = pick(&level, last, &found)?;
    found.push(item.title);
    if !submenu.is_empty() {
        return Err(fail(ErrorCode::ActionFailed, format!("{} opens a submenu; add the item to press", found.join(" → "))));
    }
    perform(&ax, &target, "AXPress")?;
    Ok(Reply::MenuPressed { path: found })
}
