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

fn menu_bar(query: &str) -> Result<(El, Vec<El>), Failure> {
    let app = resolve(query, |_| Ok(()))?;
    let ax = app_element(app.pid);
    let bar = read_attr(&ax, "AXMenuBar")?.ok_or_else(|| fail(ErrorCode::ActionFailed, format!("{} has no menu bar", app.name)))?;
    let mut menus = vec![];
    for menu in children(&bar)? {
        if read_attr(&menu, "AXTitle")?.and_then(|t| text_of(&t)).as_deref() != Some("Apple") {
            menus.push(menu);
        }
    }
    Ok((ax, menus))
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

pub(super) fn reply(query: &str) -> Result<Reply, Failure> {
    let (_, menus) = menu_bar(query)?;
    Ok(Reply::MenuBar { menus: crate::menu::walk(&menus, &mut read)? })
}

pub(super) fn press(query: &str, path: &[String]) -> Result<Reply, Failure> {
    crate::menu::press(path, || menu_bar(query), read, |_, submenu| Ok(submenu), |ax, target| perform(ax, target, "AXPress"))
}
