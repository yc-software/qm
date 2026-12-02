use super::*;

const ITEM_LIMIT: usize = 2_000;
const DEPTH_LIMIT: usize = 4;

thread_local! {
    static ITEM_NAMES: CFArray<CFString> = CFArray::from_CFTypes(
        &["AXTitle", "AXEnabled", "AXMenuItemMarkChar", "AXMenuItemCmdChar", "AXMenuItemCmdGlyph", "AXMenuItemCmdModifiers", "AXChildren"]
            .map(cfs),
    );
}

fn menu_bar(query: &str) -> Result<(El, Vec<El>), Failure> {
    let app = resolve(query, |_| Ok(()))?;
    let ax = app_element(app.pid);
    unsafe { AXUIElementSetMessagingTimeout(ax.as_CFTypeRef(), 1.5) };
    let bar = attr(&ax, "AXMenuBar").ok_or_else(|| fail(ErrorCode::ActionFailed, format!("{} has no menu bar", app.name)))?;
    let menus = attr(&bar, "AXChildren")
        .map(list)
        .unwrap_or_default()
        .into_iter()
        .filter(|m| str_attr(m, "AXTitle").as_deref() != Some("Apple"))
        .collect();
    Ok((ax, menus))
}

fn read(e: &El) -> (MenuItem, Vec<El>) {
    let v = ITEM_NAMES.with(|names| fetch_attributes(e, names));
    let text = |i: usize| v[i].as_ref().and_then(text_of);
    let number = |i: usize| v[i].as_ref().and_then(|x| x.downcast::<CFNumber>()).and_then(|n| n.to_i64());
    let submenu =
        v[6].clone().map(list).unwrap_or_default().iter().flat_map(|menu| attr(menu, "AXChildren").map(list).unwrap_or_default()).collect();
    let item = MenuItem {
        title: text(0).map(|t| t.trim().to_string()).unwrap_or_default(),
        enabled: v[1].as_ref().and_then(|x| x.downcast::<CFBoolean>()).map(bool::from).unwrap_or(true),
        checked: text(2).is_some_and(|mark| !mark.trim().is_empty()),
        shortcut: crate::menu::shortcut(text(3).as_deref(), number(4), number(5)),
        items: vec![],
    };
    (item, submenu)
}

fn walk(elements: &[El], depth: usize, budget: &mut usize, truncated: &mut bool) -> Vec<MenuItem> {
    let mut out = vec![];
    for e in elements {
        if *budget == 0 {
            *truncated = true;
            break;
        }
        let (mut item, submenu) = read(e);
        if item.title.is_empty() {
            continue;
        }
        *budget -= 1;
        if !submenu.is_empty() {
            if depth < DEPTH_LIMIT {
                item.items = walk(&submenu, depth + 1, budget, truncated);
            } else {
                *truncated = true;
            }
        }
        out.push(item);
    }
    out
}

pub(super) fn reply(query: &str) -> Result<Reply, Failure> {
    let (_, menus) = menu_bar(query)?;
    let (mut budget, mut truncated) = (ITEM_LIMIT, false);
    let menus = walk(&menus, 0, &mut budget, &mut truncated);
    Ok(Reply::MenuBar { menus, truncated })
}

fn pick(level: &[El], wanted: &str, found: &[String]) -> Result<(El, MenuItem, Vec<El>), Failure> {
    let items: Vec<(El, MenuItem, Vec<El>)> = level
        .iter()
        .map(|e| {
            let (item, submenu) = read(e);
            (e.clone(), item, submenu)
        })
        .filter(|(_, item, _)| !item.title.is_empty())
        .collect();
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
