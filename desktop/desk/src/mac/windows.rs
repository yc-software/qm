use super::*;
use core_graphics::window::{kCGWindowIsOnscreen, kCGWindowLayer, kCGWindowListOptionAll, kCGWindowOwnerPID};

const REMOTE_ELEMENTS: u64 = 1000;
const CANNOT_COMPLETE: i32 = -25204;

thread_local! {
    static FOUND: std::cell::RefCell<HashMap<(i32, u32), El>> = std::cell::RefCell::new(HashMap::new());
}

fn assigned_to_space(id: u32) -> bool {
    crate::skylight::on_a_space(id).unwrap_or_else(|why| {
        eprintln!("{why}");
        false
    })
}

fn off_space(pid: i32) -> Vec<u32> {
    let [owner, layer, onscreen, number] = unsafe { [kCGWindowOwnerPID, kCGWindowLayer, kCGWindowIsOnscreen, kCGWindowNumber] }
        .map(|name| unsafe { CFString::wrap_under_get_rule(name) });
    let Some(windows) = copy_window_info(kCGWindowListOptionAll, 0) else {
        eprintln!("Listing all windows for off-Space discovery failed");
        return vec![];
    };
    windows
        .iter()
        .filter_map(|item| {
            let info = unsafe { CFDictionary::<CFString, CFType>::wrap_under_get_rule(*item as _) };
            let read = |name: &CFString| info.find(name).and_then(|v| v.downcast::<CFNumber>()).and_then(|n| n.to_i64());
            let shown = info.find(&onscreen).and_then(|v| v.downcast::<CFBoolean>()).map(bool::from);
            (read(&owner) == Some(i64::from(pid)) && read(&layer) == Some(0) && shown != Some(true))
                .then(|| read(&number).and_then(|id| u32::try_from(id).ok()))
                .flatten()
        })
        .filter(|id| assigned_to_space(*id))
        .collect()
}

pub(super) fn remote(pid: i32, wanted: impl Fn(u32) -> bool) -> Vec<(El, u32)> {
    let off = off_space(pid);
    let mut found: Vec<(El, u32)> = FOUND.with(|cache| {
        let mut cache = cache.borrow_mut();
        cache.retain(|(owner, id), w| *owner != pid || (off.contains(id) && window_id(w) == *id));
        cache.iter().filter(|((owner, id), _)| *owner == pid && wanted(*id)).map(|((_, id), w)| (w.clone(), *id)).collect()
    });
    let mut missing: Vec<u32> = off.into_iter().filter(|id| wanted(*id) && !found.iter().any(|(_, seen)| seen == id)).collect();
    if missing.is_empty() {
        return found;
    }
    let Some(remote) = crate::skylight::Remote::new() else {
        eprintln!("Remote accessibility elements are unavailable; off-Space windows {missing:?} of process {pid} stay unlisted");
        return found;
    };
    let mut errors = std::collections::BTreeSet::new();
    for element in 0..REMOTE_ELEMENTS {
        let Some(w) = remote.element(pid, element) else { continue };
        unsafe { AXUIElementSetMessagingTimeout(w.as_CFTypeRef(), 1.5) };
        let mut id = 0;
        match unsafe { _AXUIElementGetWindow(w.as_CFTypeRef(), &mut id) } {
            CANNOT_COMPLETE => {
                errors.insert(CANNOT_COMPLETE);
                break;
            }
            0 => {
                let window = |_: &usize| str_attr(&w, "AXRole").as_deref() == Some("AXWindow");
                let Some(at) = missing.iter().position(|seen| *seen == id).filter(window) else { continue };
                missing.swap_remove(at);
                FOUND.with(|cache| cache.borrow_mut().insert((pid, id), w.clone()));
                found.push((w, id));
                if missing.is_empty() {
                    break;
                }
            }
            status => {
                errors.insert(status);
            }
        }
    }
    if !missing.is_empty() {
        eprintln!(
            "Off-Space windows {missing:?} of process {pid} were not found within {REMOTE_ELEMENTS} remote accessibility elements (AX errors seen: {errors:?})"
        );
    }
    found
}

pub(super) fn all(ax: &El) -> Vec<(El, u32, Option<u32>)> {
    let mut out: Vec<(El, u32, Option<u32>)> = vec![];
    let tops =
        attr(ax, "AXWindows").map(list).unwrap_or_default().into_iter().chain(attr(ax, "AXFocusedWindow")).chain(attr(ax, "AXMainWindow"));
    for w in tops {
        let id = window_id(&w);
        if id == 0 || out.iter().any(|(_, seen, _)| *seen == id) {
            continue;
        }
        let sheets = attr(&w, "AXSheets").map(list).unwrap_or_default();
        out.push((w, id, None));
        for sheet in sheets {
            let sheet_id = window_id(&sheet);
            if sheet_id != 0 && !out.iter().any(|(_, seen, _)| *seen == sheet_id) {
                out.push((sheet, sheet_id, Some(id)));
            }
        }
    }
    out
}

pub(super) fn titles(ax: &El) -> Result<Vec<String>, Failure> {
    let unreadable = |what: &str, status: i32| fail(ErrorCode::ActionFailed, format!("reading the app's {what} failed (AXError {status})"));
    let windows = match attr_status(ax, "AXWindows") {
        Ok(windows) => list(windows),
        Err(NO_VALUE) => vec![],
        Err(status) => return Err(unreadable("windows", status)),
    };
    let mut out = vec![];
    for w in windows {
        let sheets = match attr_status(&w, "AXSheets") {
            Ok(sheets) => list(sheets),
            Err(NO_VALUE | ATTRIBUTE_UNSUPPORTED | INVALID_ELEMENT) => vec![],
            Err(status) => return Err(unreadable("sheets", status)),
        };
        for e in std::iter::once(w).chain(sheets) {
            if bool_attr(&e, "AXMinimized") == Some(true) {
                continue;
            }
            match attr_status(&e, "AXTitle") {
                Ok(title) => out.extend(text_of(&title)),
                Err(NO_VALUE | ATTRIBUTE_UNSUPPORTED | INVALID_ELEMENT) => {}
                Err(status) => return Err(unreadable("window titles", status)),
            }
        }
    }
    Ok(out)
}

pub(super) fn reply(query: &str) -> Result<Reply, Failure> {
    let app = resolve(query, |a| {
        if all(&app_element(a.pid)).is_empty() && remote(a.pid, |_| true).is_empty() {
            Err(fail(ErrorCode::NoWindow, format!("{} has no open window", a.name)))
        } else {
            Ok(())
        }
    })?;
    let ax = app_element(app.pid);
    unsafe { AXUIElementSetMessagingTimeout(ax.as_CFTypeRef(), 1.5) };
    let focused = attr(&ax, "AXFocusedWindow").map(|w| window_id(&w));
    let main = attr(&ax, "AXMainWindow").map(|w| window_id(&w));
    let mut windows = all(&ax);
    let listed: Vec<u32> = windows.iter().map(|(_, id, _)| *id).collect();
    windows.extend(remote(app.pid, |id| !listed.contains(&id)).into_iter().map(|(w, id)| (w, id, None)));
    let windows = windows
        .into_iter()
        .map(|(w, id, parent)| WindowInfo {
            id,
            title: str_attr(&w, "AXTitle").unwrap_or_default(),
            role: str_attr(&w, "AXRole").unwrap_or_default(),
            subrole: str_attr(&w, "AXSubrole"),
            frame: frame(&w),
            focused: focused == Some(id),
            main: main == Some(id),
            minimized: bool_attr(&w, "AXMinimized") == Some(true),
            parent,
        })
        .collect();
    Ok(Reply::Windows { windows })
}
