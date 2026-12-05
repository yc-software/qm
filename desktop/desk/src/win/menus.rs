use super::*;
use crate::activity::SETTLE;
use windows::Win32::Foundation::{LPARAM, WPARAM};
use windows::Win32::UI::Accessibility::{UIA_AcceleratorKeyPropertyId, UIA_IsEnabledPropertyId, UIA_ToggleToggleStatePropertyId};
use windows::Win32::UI::WindowsAndMessaging::*;

#[derive(Clone)]
enum Entry {
    Win32 { menu: HMENU, position: u32 },
    Uia(El),
}

fn shortcut(accelerator: &str) -> Option<String> {
    let chord = accelerator.trim().to_lowercase().replace(' ', "");
    (!chord.is_empty() && crate::keys::parse(&chord).is_some()).then_some(chord)
}

fn entries(menu: HMENU) -> Vec<Entry> {
    let count = unsafe { GetMenuItemCount(Some(menu)) }.max(0) as u32;
    (0..count).map(|position| Entry::Win32 { menu, position }).collect()
}

fn read_win32(menu: HMENU, position: u32) -> Result<(MenuItem, Vec<Entry>, u32), Failure> {
    let failed = |e: windows::core::Error| fail(ErrorCode::ActionFailed, format!("reading a menu item failed ({})", e.message()));
    let mut info = MENUITEMINFOW {
        cbSize: std::mem::size_of::<MENUITEMINFOW>() as u32,
        fMask: MIIM_STRING | MIIM_STATE | MIIM_SUBMENU | MIIM_FTYPE | MIIM_ID,
        ..Default::default()
    };
    unsafe { GetMenuItemInfoW(menu, position, true, &mut info) }.map_err(failed)?;
    let mut buffer = vec![0u16; info.cch as usize + 1];
    info.dwTypeData = windows::core::PWSTR(buffer.as_mut_ptr());
    info.cch = buffer.len() as u32;
    unsafe { GetMenuItemInfoW(menu, position, true, &mut info) }.map_err(failed)?;
    let label = String::from_utf16_lossy(&buffer[..info.cch as usize]);
    let (label, accelerator) = label.split_once('\t').unwrap_or((&label, ""));
    let title = if info.fType.0 & MFT_SEPARATOR.0 != 0 {
        String::new()
    } else {
        label.replace("&&", "\u{0}").replace('&', "").replace('\u{0}', "&").trim().to_string()
    };
    let item = MenuItem {
        title,
        enabled: info.fState.0 & (MFS_DISABLED.0 | MFS_GRAYED.0) == 0,
        checked: info.fState.0 & MFS_CHECKED.0 != 0,
        shortcut: shortcut(accelerator),
        items: vec![],
    };
    let submenu = if info.hSubMenu.is_invalid() { vec![] } else { entries(info.hSubMenu) };
    Ok((item, submenu, info.wID))
}

fn expanded_children(e: &El, pid: i32, main: HWND) -> Result<Vec<El>, Failure> {
    active()?;
    let _ = e.perform("AXExpand");
    let start = Instant::now();
    let mut last = listed(e, pid, main);
    loop {
        active()?;
        cancellation::wait(Duration::from_millis(50));
        let now = listed(e, pid, main);
        if !now.is_empty() && (now == last || start.elapsed() >= SETTLE) {
            return Ok(now);
        }
        if start.elapsed() >= SETTLE {
            return Err(fail(
                ErrorCode::ActionFailed,
                format!("the menu {:?} showed no items within {} ms of being opened", e.label().unwrap_or_default(), SETTLE.as_millis()),
            ));
        }
        last = now;
    }
}

fn listed(e: &El, pid: i32, main: HWND) -> Vec<El> {
    let mut kids: Vec<El> = vec![];
    for child in e.children() {
        if child.role() == "AXMenu" {
            kids.extend(child.children());
        } else if child.role() == "AXMenuItem" {
            kids.push(child);
        }
    }
    if kids.is_empty() {
        for popup in apps::popups(pid, main) {
            if let Ok(menu) = El::window(popup) {
                kids.extend(menu.children().into_iter().filter(|c| c.role() == "AXMenuItem"));
            }
        }
    }
    kids
}

fn read_uia(e: &El, pending: bool) -> (MenuItem, Vec<Entry>) {
    let item = MenuItem {
        title: e.label().unwrap_or_default(),
        enabled: e.property(UIA_IsEnabledPropertyId).and_then(|v| v.flag()).unwrap_or(true),
        checked: e.property(UIA_ToggleToggleStatePropertyId).and_then(|v| v.int()) == Some(1),
        shortcut: e.property(UIA_AcceleratorKeyPropertyId).and_then(|v| v.string()).and_then(|s| shortcut(&s)),
        items: vec![],
    };
    let opens = pending && e.actions().iter().any(|a| a == "AXExpand" || a == "AXCollapse");
    (item, if opens { vec![Entry::Uia(e.clone())] } else { vec![] })
}

fn bar(query: &str) -> Result<(App, HWND, Vec<Entry>), Failure> {
    let app = apps::resolve(query, |a| apps::window(a, None).map(drop))?;
    let hwnd = apps::window(&app, None)?;
    let main = apps::root(hwnd);
    let menu = unsafe { GetMenu(main) };
    if !menu.is_invalid() && unsafe { GetMenuItemCount(Some(menu)) } > 0 {
        return Ok((app, main, entries(menu)));
    }
    let children = El::window(main)?.children();
    let found = children
        .iter()
        .find(|c| c.role() == "AXMenuBar")
        .cloned()
        .or_else(|| children.iter().flat_map(|c| c.children()).find(|c| c.role() == "AXMenuBar"));
    let items = found.map(|b| b.children()).unwrap_or_default();
    if items.is_empty() {
        return Err(fail(ErrorCode::ActionFailed, format!("{} has no menu bar", app.name)));
    }
    Ok((app, main, items.into_iter().map(Entry::Uia).collect()))
}

pub(super) fn reply(query: &str) -> Result<Reply, Failure> {
    let (_, _, top) = bar(query)?;
    let menus = crate::menu::walk(&top, &mut |e: &Entry| match e {
        Entry::Win32 { menu, position } => read_win32(*menu, *position).map(|(item, submenu, _)| (item, submenu)),
        Entry::Uia(e) => Ok(read_uia(e, false)),
    })?;
    Ok(Reply::MenuBar { menus })
}

pub(super) fn press(query: &str, path: &[String]) -> Result<Reply, Failure> {
    let context = std::cell::Cell::new(None);
    crate::menu::press(
        path,
        || {
            let (app, main, top) = bar(query)?;
            context.set(Some((app.pid, main)));
            Ok((main, top))
        },
        |e: &Entry| match e {
            Entry::Win32 { menu, position } => read_win32(*menu, *position).map(|(item, submenu, _)| (item, submenu)),
            Entry::Uia(e) => Ok(read_uia(e, true)),
        },
        |menu, submenu| match (menu, context.get()) {
            (Entry::Uia(e), Some((pid, main))) => Ok(expanded_children(e, pid, main)?.into_iter().map(Entry::Uia).collect()),
            _ => Ok(submenu),
        },
        |main, target| match target {
            Entry::Win32 { menu, position } => {
                let (_, _, command) = read_win32(*menu, *position)?;
                active()?;
                unsafe { PostMessageW(Some(*main), WM_COMMAND, WPARAM(command as usize & 0xffff), LPARAM(0)) }
                    .map_err(|e| fail(ErrorCode::ActionFailed, format!("pressing the menu item failed ({})", e.message())))
            }
            Entry::Uia(e) => {
                active()?;
                e.perform("AXPress")
            }
        },
    )
}
