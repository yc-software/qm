use crate::cancellation;

mod clipboard;
mod input;
mod markers;
mod menus;
mod windows;
use crate::activity::now_ms;
use crate::drive::{self, App, Platform, Shown};
use crate::protocol::*;
use crate::text::{self, Key as TextKey, Stroke};
use crate::tree::{self, Props};
use crate::walk::{self, MAX_DEPTH};
use core_foundation::array::CFArray;
use core_foundation::attributed_string::{CFAttributedString, CFAttributedStringGetAttributes, CFAttributedStringGetString};
use core_foundation::base::{CFGetTypeID, CFHash, CFRange, CFType, CFTypeRef, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::data::CFData;
use core_foundation::dictionary::CFDictionary;
use core_foundation::number::CFNumber;
use core_foundation::runloop::{kCFRunLoopDefaultMode, CFRunLoop, CFRunLoopRunResult, CFRunLoopSource};
use core_foundation::string::{CFString, CFStringRef};
use core_foundation::url::CFURL;
use core_graphics::event::{CGEvent, CGEventFlags, CGEventType, CGMouseButton, EventField, ScrollEventUnit};
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
use core_graphics::geometry::{CGPoint, CGSize};
use core_graphics::window::{copy_window_info, kCGWindowListOptionOnScreenOnly, kCGWindowNumber};
use foreign_types::ForeignType;
use objc2_app_kit::{NSApplicationActivationPolicy, NSFont, NSFontDescriptorSymbolicTraits, NSRunningApplication, NSWorkspace};
use objc2_core_graphics::{
    CGPreflightListenEventAccess, CGPreflightScreenCaptureAccess, CGRequestListenEventAccess, CGRequestScreenCaptureAccess,
};
use objc2_foundation::{NSBundle, NSString};
use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::time::{Duration, Instant};

type El = CFType;

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXUIElementCreateApplication(pid: i32) -> CFTypeRef;
    fn AXUIElementCreateSystemWide() -> CFTypeRef;
    fn AXUIElementGetPid(element: CFTypeRef, pid: *mut i32) -> i32;
    fn AXUIElementCopyAttributeValue(e: CFTypeRef, a: CFStringRef, v: *mut CFTypeRef) -> i32;
    fn AXUIElementCopyMultipleAttributeValues(e: CFTypeRef, names: CFTypeRef, options: u32, v: *mut CFTypeRef) -> i32;
    fn AXUIElementCopyParameterizedAttributeNames(e: CFTypeRef, names: *mut CFTypeRef) -> i32;
    fn AXUIElementCopyParameterizedAttributeValue(e: CFTypeRef, name: CFStringRef, parameter: CFTypeRef, value: *mut CFTypeRef) -> i32;
    fn AXUIElementGetTypeID() -> usize;
    fn AXValueGetTypeID() -> usize;
    fn AXObserverCreate(pid: i32, cb: extern "C" fn(CFTypeRef, CFTypeRef, CFStringRef, *mut c_void), out: *mut CFTypeRef) -> i32;
    fn AXObserverAddNotification(o: CFTypeRef, e: CFTypeRef, name: CFStringRef, refcon: *mut c_void) -> i32;
    fn AXObserverGetRunLoopSource(o: CFTypeRef) -> core_foundation::runloop::CFRunLoopSourceRef;
    fn AXValueGetType(v: CFTypeRef) -> u32;
    fn AXUIElementSetAttributeValue(e: CFTypeRef, a: CFStringRef, v: CFTypeRef) -> i32;
    fn AXUIElementIsAttributeSettable(e: CFTypeRef, a: CFStringRef, v: *mut bool) -> i32;
    fn AXUIElementCopyActionNames(e: CFTypeRef, v: *mut CFTypeRef) -> i32;
    fn AXUIElementPerformAction(e: CFTypeRef, a: CFStringRef) -> i32;
    fn AXUIElementCopyElementAtPosition(app: CFTypeRef, x: f32, y: f32, e: *mut CFTypeRef) -> i32;
    fn AXUIElementSetMessagingTimeout(e: CFTypeRef, t: f32) -> i32;
    fn AXValueGetValue(v: CFTypeRef, kind: u32, out: *mut c_void) -> bool;
    fn AXValueCreate(kind: u32, value: *const c_void) -> CFTypeRef;
    fn AXIsProcessTrusted() -> bool;
    fn AXIsProcessTrustedWithOptions(o: CFTypeRef) -> bool;
    fn _AXUIElementGetWindow(e: CFTypeRef, id: *mut u32) -> i32;
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGEventSetLocation(e: *mut c_void, p: CGPoint);
}

#[link(name = "Carbon", kind = "framework")]
extern "C" {
    fn TISCopyCurrentKeyboardLayoutInputSource() -> CFTypeRef;
    fn TISCopyCurrentASCIICapableKeyboardLayoutInputSource() -> CFTypeRef;
    fn TISGetInputSourceProperty(source: CFTypeRef, key: CFStringRef) -> CFTypeRef;
    static kTISPropertyUnicodeKeyLayoutData: CFStringRef;
    fn LMGetKbdType() -> u8;
    fn UCKeyTranslate(
        layout: *const u8,
        code: u16,
        action: u16,
        modifiers: u32,
        keyboard: u32,
        options: u32,
        dead: *mut u32,
        max: usize,
        len: *mut usize,
        out: *mut u16,
    ) -> i32;
}

const BORING: &[&str] = &["AXShowMenu", "AXScrollToVisible", "AXShowDefaultUI", "AXShowAlternateUI"];
const TRANSIENT: &[&str] = &["AXDialog", "AXSystemDialog", "AXFloatingWindow", "AXSystemFloatingWindow"];
const POPUPS: &[&str] = &["AXSheet", "AXPopover", "AXDrawer", "AXMenu"];
const INVALID_ELEMENT: i32 = -25202;
const NO_VALUE: i32 = -25212;
const ATTRIBUTE_UNSUPPORTED: i32 = -25205;
const FETCH: &[&str] = &[
    "AXRole",
    "AXSubrole",
    "AXTitle",
    "AXDescription",
    "AXHelp",
    "AXPlaceholderValue",
    "AXURL",
    "AXIdentifier",
    "AXExpanded",
    "AXFocused",
    "AXEnabled",
    "AXSelected",
    "AXTitleUIElement",
    "AXPosition",
    "AXSize",
    "AXChildren",
];
const PRESS_MS: u64 = 50;
const HOVER_MS: u64 = 30;
static EVENT_NUMBER: AtomicI64 = AtomicI64::new(1);
const NOTICES: &[&str] = &[
    "AXCreated",
    "AXUIElementDestroyed",
    "AXValueChanged",
    "AXTitleChanged",
    "AXLayoutChanged",
    "AXFocusedUIElementChanged",
    "AXFocusedWindowChanged",
    "AXMainWindowChanged",
    "AXSelectedRowsChanged",
    "AXRowCountChanged",
    "AXSelectedChildrenChanged",
    "AXSelectedTextChanged",
    "AXMenuOpened",
    "AXMenuClosed",
    "AXWindowCreated",
    "AXLoadComplete",
];
#[derive(Default)]
struct Notices {
    last: AtomicI64,
    generation: AtomicU64,
    menu: Option<std::sync::Arc<crate::intervention::RetainedState>>,
    pid: i32,
    menus: std::cell::RefCell<Vec<(El, i32)>>,
}

extern "C" fn noticed(_: CFTypeRef, element: CFTypeRef, notice: CFStringRef, refcon: *mut c_void) {
    let n = unsafe { &*(refcon as *const Notices) };
    n.last.store(now_ms(), Ordering::Relaxed);
    n.generation.fetch_add(1, Ordering::Relaxed);
    if let Some(state) = &n.menu {
        let notice = unsafe { CFString::wrap_under_get_rule(notice) }.to_string();
        if matches!(notice.as_str(), "AXMenuOpened" | "AXMenuClosed" | "AXUIElementDestroyed") {
            let element = unsafe { CFType::wrap_under_get_rule(element) };
            let mut menus = n.menus.borrow_mut();
            if notice == "AXMenuOpened" {
                let owner = pid_of(&element).filter(|pid| *pid > 0);
                if let Some(owner) = owner {
                    if !menus.iter().any(|(menu, _)| menu == &element) && menus.len() < 32 {
                        menus.push((element, owner));
                    }
                }
            } else if let Some(index) = menus.iter().position(|(menu, _)| menu == &element) {
                menus.truncate(index);
            }
            state.menu(menus.last().map(|(_, owner)| *owner));
        }
    }
}

#[derive(Clone)]
struct Metadata {
    actions: Vec<String>,
    settable: bool,
    attributed: bool,
}

#[derive(Default)]
struct Cache {
    generation: u64,
    entries: usize,
    map: HashMap<usize, Vec<(El, Metadata)>>,
}

const MAX_CACHED: usize = 20_000;

impl Cache {
    fn get(&self, e: &El, hash: usize) -> Option<Metadata> {
        self.map.get(&hash)?.iter().find(|(k, _)| k == e).map(|(_, metadata)| metadata.clone())
    }

    fn put(&mut self, e: &El, hash: usize, metadata: Metadata) {
        if self.entries >= MAX_CACHED {
            self.map.clear();
            self.entries = 0;
        }
        self.entries += 1;
        self.map.entry(hash).or_default().push((e.clone(), metadata));
    }
}

pub(crate) struct Observer {
    _observer: CFType,
    source: CFRunLoopSource,
    notices: Box<Notices>,
    cache: Cache,
}

impl Observer {
    fn new(pid: i32, ax: &El) -> Option<Observer> {
        Self::with_notices(pid, ax, NOTICES)
    }

    fn with_notices(pid: i32, ax: &El, names: &[&str]) -> Option<Observer> {
        let mut o: CFTypeRef = std::ptr::null();
        let status = unsafe { AXObserverCreate(pid, noticed, &mut o) };
        let observer = ax_result(status, o)?;
        let notices = Box::<Notices>::default();
        let refcon = &*notices as *const Notices as *mut c_void;
        let added = names
            .iter()
            .filter(|n| unsafe { AXObserverAddNotification(o, ax.as_CFTypeRef(), cfs(n).as_concrete_TypeRef(), refcon) } == 0)
            .count();
        if added == 0 {
            return None;
        }
        let source = unsafe { CFRunLoopSource::wrap_under_get_rule(AXObserverGetRunLoopSource(o)) };
        CFRunLoop::get_current().add_source(&source, unsafe { kCFRunLoopDefaultMode });
        Some(Observer { _observer: observer, source, notices, cache: Cache::default() })
    }

    fn drain() {
        for _ in 0..1000 {
            if !matches!(CFRunLoop::run_in_mode(unsafe { kCFRunLoopDefaultMode }, Duration::ZERO, true), CFRunLoopRunResult::HandledSource)
            {
                return;
            }
        }
    }

    fn take_cache(&mut self) -> Cache {
        Self::drain();
        let generation = self.notices.generation.load(Ordering::Relaxed);
        let cache = std::mem::take(&mut self.cache);
        if cache.generation == generation {
            cache
        } else {
            Cache { generation, ..Cache::default() }
        }
    }
}

impl Drop for Observer {
    fn drop(&mut self) {
        CFRunLoop::get_current().remove_source(&self.source, unsafe { kCFRunLoopDefaultMode });
    }
}

struct Enablement {
    prior: Vec<(&'static str, bool)>,
    ready: bool,
}

#[derive(Default)]
pub struct Desk {
    core: drive::Core<El>,
    watcher: Option<crate::intervention::ActivityWatcher>,
    enabled: HashMap<i32, Enablement>,
    observers: HashMap<i32, Observer>,
    enforcers: std::rc::Rc<crate::focus::Enforcers>,
}

impl Drop for Desk {
    fn drop(&mut self) {
        for (pid, launched) in &self.core.launches {
            let same = NSRunningApplication::runningApplicationWithProcessIdentifier(*pid)
                .filter(|app| !app.isTerminated())
                .is_some_and(|app| app.launchDate().map(|d| d.timeIntervalSinceReferenceDate()) == *launched);
            if let Err(error) = self.enforcers.remove(*pid, same) {
                eprintln!("App protection cleanup failed: {}", error.message);
            }
        }
        for (pid, enablement) in &self.enabled {
            let current = NSRunningApplication::runningApplicationWithProcessIdentifier(*pid)
                .filter(|a| !a.isTerminated())
                .map(|a| a.launchDate().map(|d| d.timeIntervalSinceReferenceDate()));
            if current.as_ref() != self.core.launches.get(pid) {
                continue;
            }
            let ax = app_element(*pid);
            for (name, was) in &enablement.prior {
                set_attr(&ax, name, &CFBoolean::from(*was).as_CFType());
            }
        }
    }
}

fn fail(code: ErrorCode, m: impl Into<String>) -> Failure {
    Failure::new(code, m)
}

fn cfs(s: &str) -> CFString {
    CFString::new(s)
}

fn ax_result(status: i32, value: CFTypeRef) -> Option<CFType> {
    if value.is_null() {
        return None;
    }
    let value = unsafe { CFType::wrap_under_create_rule(value) };
    (status == 0).then_some(value)
}

fn attr_status(e: &El, name: &str) -> Result<CFType, i32> {
    let mut v: CFTypeRef = std::ptr::null();
    let err = unsafe { AXUIElementCopyAttributeValue(e.as_CFTypeRef(), cfs(name).as_concrete_TypeRef(), &mut v) };
    ax_result(err, v).ok_or(err)
}

fn attr(e: &El, name: &str) -> Option<CFType> {
    attr_status(e, name).ok()
}

fn dead(e: &El) -> bool {
    let mut v: CFTypeRef = std::ptr::null();
    let err = unsafe { AXUIElementCopyAttributeValue(e.as_CFTypeRef(), cfs("AXRole").as_concrete_TypeRef(), &mut v) };
    if !v.is_null() {
        drop(unsafe { CFType::wrap_under_create_rule(v) });
    }
    err == INVALID_ELEMENT
}

fn app_element(pid: i32) -> El {
    unsafe { CFType::wrap_under_create_rule(AXUIElementCreateApplication(pid)) }
}

fn app_root(pid: i32) -> El {
    let ax = app_element(pid);
    unsafe { AXUIElementSetMessagingTimeout(ax.as_CFTypeRef(), 1.5) };
    ax
}

fn pid_of(element: &El) -> Option<i32> {
    let mut pid = 0;
    (unsafe { AXUIElementGetPid(element.as_CFTypeRef(), &mut pid) } == 0 && pid > 0).then_some(pid)
}

pub(crate) fn system_focused_pid() -> Result<Option<i32>, String> {
    let system = unsafe { AXUIElementCreateSystemWide() };
    if system.is_null() {
        return Err("the system-wide accessibility element is unavailable".into());
    }
    let system = unsafe { CFType::wrap_under_create_rule(system) };
    match attr_status(&system, "AXFocusedApplication") {
        Ok(focused) => pid_of(&focused).map(Some).ok_or_else(|| "accessibility's focused application has no process".into()),
        Err(NO_VALUE) => Ok(None),
        Err(status) => Err(format!("accessibility could not name the focused application (AXError {status})")),
    }
}

fn text_of(v: &CFType) -> Option<String> {
    if let Some(s) = v.downcast::<CFString>() {
        return Some(s.to_string());
    }
    if let Some(url) = v.downcast::<CFURL>() {
        return Some(url.get_string().to_string());
    }
    let n = v.downcast::<CFNumber>()?;
    n.to_i64().map(|i| i.to_string()).or_else(|| n.to_f64().map(|f| f.to_string()))
}

fn str_attr(e: &El, name: &str) -> Option<String> {
    attr(e, name).and_then(|v| text_of(&v)).map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn bool_attr(e: &El, name: &str) -> Option<bool> {
    attr(e, name).and_then(|v| v.downcast::<CFBoolean>()).map(bool::from)
}

fn settable(e: &El, name: &str) -> bool {
    let mut b = false;
    unsafe { AXUIElementIsAttributeSettable(e.as_CFTypeRef(), cfs(name).as_concrete_TypeRef(), &mut b) == 0 && b }
}

fn ax_value<T: Default>(e: &El, name: &str, kind: u32) -> Option<T> {
    let v = attr(e, name)?;
    let mut out = T::default();
    unsafe { AXValueGetValue(v.as_CFTypeRef(), kind, &mut out as *mut T as *mut c_void) }.then_some(out)
}

fn frame(e: &El) -> Option<Rect> {
    let p: CGPoint = ax_value(e, "AXPosition", 1)?;
    let s: CGSize = ax_value(e, "AXSize", 2)?;
    Some(Rect { x: p.x, y: p.y, w: s.width, h: s.height })
}

fn list(v: CFType) -> Vec<CFType> {
    v.downcast::<CFArray>().map(|a| a.iter().map(|p| unsafe { CFType::wrap_under_get_rule(*p) }).collect()).unwrap_or_default()
}

fn actions(e: &El) -> Vec<String> {
    let mut v: CFTypeRef = std::ptr::null();
    let status = unsafe { AXUIElementCopyActionNames(e.as_CFTypeRef(), &mut v) };
    ax_result(status, v).map(list).unwrap_or_default().iter().filter_map(text_of).collect()
}

fn set_attr(e: &El, name: &str, v: &CFType) -> i32 {
    unsafe { AXUIElementSetAttributeValue(e.as_CFTypeRef(), cfs(name).as_concrete_TypeRef(), v.as_CFTypeRef()) }
}

fn perform(host: &El, e: &El, action: &str) -> Result<(), Failure> {
    input::register_action_target(host, e)?;
    match unsafe { AXUIElementPerformAction(e.as_CFTypeRef(), cfs(action).as_concrete_TypeRef()) } {
        0 => Ok(()),
        n => Err(fail(ErrorCode::ActionFailed, format!("{action} failed (AXError {n})"))),
    }
}

fn app_policy_allowed(policy: NSApplicationActivationPolicy, include_accessory: bool) -> bool {
    policy == NSApplicationActivationPolicy::Regular || (include_accessory && policy == NSApplicationActivationPolicy::Accessory)
}

fn running(include_accessory: bool) -> Vec<App> {
    NSWorkspace::sharedWorkspace()
        .runningApplications()
        .iter()
        .filter(|a| app_policy_allowed(a.activationPolicy(), include_accessory))
        .map(|a| App {
            name: a.localizedName().map(|s| s.to_string()).unwrap_or_default(),
            bundle: a.bundleIdentifier().map(|s| s.to_string()),
            pid: a.processIdentifier(),
            active: a.isActive(),
            launched: a.launchDate().map(|d| d.timeIntervalSinceReferenceDate()),
            path: a.bundleURL().and_then(|url| url.path()).and_then(|path| std::fs::canonicalize(path.to_string()).ok()),
        })
        .collect()
}

fn pt(x: f64, y: f64) -> CGPoint {
    CGPoint::new(x, y)
}

fn source() -> Result<CGEventSource, Failure> {
    CGEventSource::new(CGEventSourceStateID::HIDSystemState).map_err(|_| fail(ErrorCode::ActionFailed, "no event source"))
}

fn post(e: CGEvent, pid: i32) {
    e.set_integer_value_field(EventField::EVENT_SOURCE_UNIX_PROCESS_ID, std::process::id() as i64);
    e.post_to_pid(pid);
    std::thread::sleep(Duration::from_millis(8));
}

const EVENT_WINDOW_ID: u32 = 51;

pub(crate) fn in_window(e: &CGEvent, window: u32, frame: &Rect, p: CGPoint) -> Result<(), Failure> {
    let pointer = unsafe { libc::dlsym(libc::RTLD_DEFAULT, c"CGEventSetWindowLocation".as_ptr()) };
    if pointer.is_null() {
        return Err(fail(ErrorCode::ActionFailed, "Window-relative event delivery is unavailable"));
    }
    let set_location: unsafe extern "C" fn(*mut c_void, CGPoint) = unsafe { std::mem::transmute(pointer) };
    e.set_integer_value_field(EVENT_WINDOW_ID, window as i64);
    e.set_integer_value_field(EventField::MOUSE_EVENT_WINDOW_UNDER_MOUSE_POINTER, window as i64);
    e.set_integer_value_field(EventField::MOUSE_EVENT_WINDOW_UNDER_MOUSE_POINTER_THAT_CAN_HANDLE_THIS_EVENT, window as i64);
    unsafe { set_location(e.as_ptr().cast(), pt(p.x - frame.x, p.y - frame.y)) };
    Ok(())
}

struct Press {
    host: El,
    owner: i32,
    window: El,
    win: u32,
    frame: Rect,
    number: i64,
    /// Whether pointer events take a key-focus lease on the window. Scrolling does not: wheel events
    /// reach a background window without it, and a lease is unsafe while Secure Input is on.
    lease: bool,
}

fn validate_input_window(at: &Press) -> Result<(), Failure> {
    if input::resolved_window(&at.host, &at.window).ok() != Some((at.owner, at.win, at.frame)) {
        return Err(fail(ErrorCode::ActionFailed, "The input window moved, resized or closed; observe again before sending input"));
    }
    Ok(())
}

fn mouse(pid: i32, at: &Press, ty: CGEventType, p: CGPoint, b: CGMouseButton, clicks: i64, flags: CGEventFlags) -> Result<(), Failure> {
    let release = matches!(ty, CGEventType::LeftMouseUp | CGEventType::RightMouseUp | CGEventType::OtherMouseUp);
    if !release {
        crate::intervention::include_target(pid);
        active()?;
        validate_input_window(at)?;
        if at.lease {
            crate::focus::activate_target(at.owner, at.win)?;
        }
    }
    let e = CGEvent::new_mouse_event(source()?, ty, p, b).map_err(|_| fail(ErrorCode::ActionFailed, "mouse event"))?;
    e.set_flags(flags);
    e.set_integer_value_field(EventField::MOUSE_EVENT_CLICK_STATE, clicks);
    e.set_integer_value_field(EventField::MOUSE_EVENT_NUMBER, at.number);
    in_window(&e, at.win, &at.frame, p)?;
    if !release {
        active()?;
    }
    post(e, pid);
    Ok(())
}

fn prepare_window(pid: i32, host: &El, window: El, win: u32, p: CGPoint, lease: bool) -> Result<Press, Failure> {
    let (owner, frame) = input::window_geometry(win)
        .filter(|(owner, _)| *owner == pid)
        .ok_or_else(|| fail(ErrorCode::NoWindow, "Input window ownership is unavailable; observe again"))?;
    let press = Press { host: host.clone(), owner, window, win, frame, number: EVENT_NUMBER.fetch_add(1, Ordering::Relaxed), lease };
    mouse(pid, &press, CGEventType::MouseMoved, p, CGMouseButton::Left, 0, CGEventFlags::empty())?;
    cancellation::wait(Duration::from_millis(HOVER_MS));
    Ok(press)
}

fn click_at(pid: i32, press: Press, p: CGPoint, button: Button, count: u8, mods: &[Modifier], hold: u32) -> Result<(), Failure> {
    with_modifiers(pid, flags(mods), || click_at_inner(pid, press, p, button, count, mods, hold))
}

fn click_at_inner(pid: i32, mut press: Press, p: CGPoint, button: Button, count: u8, mods: &[Modifier], hold: u32) -> Result<(), Failure> {
    let hold = if hold == 0 { PRESS_MS } else { hold.min(10_000) as u64 };
    let (down, up, b) = match button {
        Button::Left => (CGEventType::LeftMouseDown, CGEventType::LeftMouseUp, CGMouseButton::Left),
        Button::Right => (CGEventType::RightMouseDown, CGEventType::RightMouseUp, CGMouseButton::Right),
        Button::Middle => (CGEventType::OtherMouseDown, CGEventType::OtherMouseUp, CGMouseButton::Center),
    };
    for n in 1..=count.max(1) as i64 {
        active()?;
        if n > 1 {
            press.number = EVENT_NUMBER.fetch_add(1, Ordering::Relaxed);
        }
        mouse(pid, &press, down, p, b, n, flags(mods))?;
        cancellation::wait(Duration::from_millis(hold));
        mouse(pid, &press, up, p, b, n, flags(mods))?;
    }
    Ok(())
}

fn key(pid: i32, code: u16, flags: CGEventFlags, text: Option<&str>, hold: u32) -> Result<(), Failure> {
    send_key_events(pid, crate::keys::events(code, flags.bits()), text, hold)
}

fn send_key_events(pid: i32, steps: Vec<crate::keys::Event>, text: Option<&str>, hold: u32) -> Result<(), Failure> {
    crate::intervention::include_target(pid);
    active()?;
    let prepared = steps.into_iter().map(|step| key_event(step, text)).collect::<Result<Vec<_>, _>>()?;
    if prepared.iter().any(|(step, _)| !step.release) {
        crate::focus::activate_current()?;
    }
    let mut failure = None;
    let mut releasing = false;
    let mut pressed = crate::keys::Pressed::default();
    for (step, e) in prepared {
        if step.release && !releasing {
            cancellation::wait(Duration::from_millis(hold.min(10_000) as u64));
            releasing = true;
        }
        if step.release && failure.is_none() {
            failure = active().err();
        }
        if !step.release {
            if failure.is_none() {
                failure = active().err();
            }
            if failure.is_some() {
                continue;
            }
        }
        if pressed.record(step) {
            post(e, pid);
        }
    }
    failure.map_or(Ok(()), Err)
}

fn key_event(step: crate::keys::Event, text: Option<&str>) -> Result<(crate::keys::Event, CGEvent), Failure> {
    crate::intervention::check_secure_input()?;
    let e = CGEvent::new_keyboard_event(source()?, step.code, step.down).map_err(|_| fail(ErrorCode::ActionFailed, "key event"))?;
    if step.modifier {
        e.set_type(CGEventType::FlagsChanged);
    }
    e.set_flags(CGEventFlags::from_bits_truncate(step.flags));
    if !step.modifier {
        if let Some(t) = text {
            e.set_string(t);
        }
    }
    Ok((step, e))
}

fn with_modifiers(pid: i32, flags: CGEventFlags, action: impl FnOnce() -> Result<(), Failure>) -> Result<(), Failure> {
    crate::intervention::include_target(pid);
    active()?;
    let prepared = crate::keys::events(0, flags.bits())
        .into_iter()
        .filter(|e| e.modifier)
        .map(|step| key_event(step, None))
        .collect::<Result<Vec<_>, _>>()?;
    let (down, up): (Vec<_>, Vec<_>) = prepared.into_iter().partition(|(step, _)| !step.release);
    let mut pressed = crate::keys::Pressed::default();
    let result = (|| {
        for (step, event) in down {
            crate::focus::activate_current()?;
            active()?;
            pressed.record(step);
            post(event, pid);
        }
        action()
    })();
    for (step, event) in up {
        if pressed.record(step) {
            post(event, pid);
        }
    }
    result
}

fn layout_data(source: CFTypeRef) -> Option<CFData> {
    if source.is_null() {
        return None;
    }
    let source = unsafe { CFType::wrap_under_create_rule(source) };
    let data = unsafe { TISGetInputSourceProperty(source.as_CFTypeRef(), kTISPropertyUnicodeKeyLayoutData) };
    (!data.is_null()).then(|| unsafe { CFData::wrap_under_get_rule(data as _) })
}

fn keyboard() -> HashMap<char, Stroke> {
    keyboard_for_flags(CGEventFlags::empty())
}

fn keyboard_for_flags(flags: CGEventFlags) -> HashMap<char, Stroke> {
    let Some(data) = layout_data(unsafe { TISCopyCurrentKeyboardLayoutInputSource() })
        .or_else(|| layout_data(unsafe { TISCopyCurrentASCIICapableKeyboardLayoutInputSource() }))
    else {
        return HashMap::new();
    };
    let kind = unsafe { LMGetKbdType() } as u32;
    text::layout(|code, shift, option| {
        let modifiers =
            if shift { 2 } else { 0 } | if option { 8 } else { 0 } | if flags.contains(CGEventFlags::CGEventFlagCommand) { 1 } else { 0 };
        let (mut dead, mut len, mut out) = (0u32, 0usize, [0u16; 4]);
        let status =
            unsafe { UCKeyTranslate(data.bytes().as_ptr(), code, 0, modifiers, kind, 0, &mut dead, out.len(), &mut len, out.as_mut_ptr()) };
        if status != 0 || dead != 0 {
            return None;
        }
        let mut chars = char::decode_utf16(out[..len].iter().copied());
        match (chars.next(), chars.next()) {
            (Some(Ok(c)), None) => Some(c),
            _ => None,
        }
    })
}

fn type_text(pid: i32, s: &str) -> Result<(), Failure> {
    for k in text::plan(s, &keyboard()) {
        match k {
            TextKey::Return => key(pid, chord("return")?.0, CGEventFlags::empty(), None, 0)?,
            TextKey::Tab => key(pid, chord("tab")?.0, CGEventFlags::empty(), None, 0)?,
            TextKey::Mapped(c, stroke) => {
                let mut mods = vec![];
                if stroke.shift {
                    mods.push(Modifier::Shift);
                }
                if stroke.option {
                    mods.push(Modifier::Option);
                }
                key(pid, stroke.code, flags(&mods), Some(&c.to_string()), 0)?
            }
            TextKey::Unicode(c) => key(pid, 0, CGEventFlags::empty(), Some(&c.to_string()), 0)?,
        }
    }
    Ok(())
}

fn held(v: &CFType) -> Option<text::Held> {
    if let Some(b) = v.downcast::<CFBoolean>() {
        return Some(text::Held::Flag(bool::from(b)));
    }
    if let Some(n) = v.downcast::<CFNumber>() {
        return n.to_f64().map(text::Held::Number);
    }
    if let Some(d) = v.downcast::<core_foundation::date::CFDate>() {
        return Some(text::Held::Date(d.abs_time()));
    }
    text_of(v).map(text::Held::Text)
}

pub(crate) fn secure_element(e: &El) -> bool {
    let role = str_attr(e, "AXRole").unwrap_or_default();
    tree::secure(&role, str_attr(e, "AXSubrole").as_deref())
}

fn field(ax: &El) -> Option<crate::pasteboard::Field<El>> {
    let element = attr(ax, "AXFocusedUIElement")?;
    if secure_element(&element) {
        return None;
    }
    let value = attr(&element, "AXValue")?.downcast::<CFString>()?.to_string();
    let selection = ax_value::<[isize; 2]>(&element, "AXSelectedTextRange", 4)
        .filter(|[start, len]| *start >= 0 && *len >= 0)
        .map(|[start, len]| (start as usize, len as usize));
    Some(crate::pasteboard::Field { element, value, selection })
}

fn paste(pid: i32, ax: &El, s: &str, format: PasteFormat) -> Result<(), Failure> {
    let v = match keyboard_for_flags(CGEventFlags::CGEventFlagCommand).get(&'v') {
        Some(k) => k.code,
        None => chord("v")?.0,
    };
    if attr(ax, "AXFocusedUIElement").is_some_and(|focused| secure_element(&focused)) {
        return Err(fail(ErrorCode::ActionFailed, crate::pasteboard::PASSWORD_PASTE));
    }
    let cmd_v = || key(pid, v, CGEventFlags::CGEventFlagCommand, None, 0);
    let board = clipboard::Board(objc2_app_kit::NSPasteboard::generalPasteboard());
    crate::pasteboard::paste(&board, s, format, cmd_v, || field(ax), &active)
}

fn active() -> Result<(), Failure> {
    if cancellation::cancelled() {
        Err(fail(ErrorCode::ActionFailed, "Computer action cancelled"))
    } else {
        crate::focus::check_current()
    }
}

fn chord(k: &str) -> Result<(u16, Vec<Modifier>), Failure> {
    let parsed = crate::keys::parse(k).ok_or_else(|| fail(ErrorCode::UnknownKey, format!("unknown key {k}")))?;
    let mods = [
        (crate::keys::COMMAND, Modifier::Command),
        (crate::keys::SHIFT, Modifier::Shift),
        (crate::keys::OPTION, Modifier::Option),
        (crate::keys::CONTROL, Modifier::Control),
    ]
    .into_iter()
    .filter_map(|(bit, m)| (parsed.flags & bit != 0).then_some(m))
    .collect();
    Ok((parsed.code, mods))
}

fn flags(mods: &[Modifier]) -> CGEventFlags {
    mods.iter().fold(CGEventFlags::empty(), |f, m| {
        f | match m {
            Modifier::Command => CGEventFlags::CGEventFlagCommand,
            Modifier::Shift => CGEventFlags::CGEventFlagShift,
            Modifier::Option => CGEventFlags::CGEventFlagAlternate,
            Modifier::Control => CGEventFlags::CGEventFlagControl,
        }
    })
}

fn primary_window<T>(focused: Option<T>, main: impl FnOnce() -> Option<T>, windows: impl FnOnce() -> Vec<T>) -> Option<T> {
    focused.or_else(main).or_else(|| windows().pop())
}

fn window_of(app: &El) -> Option<El> {
    let window = primary_window(
        attr(app, "AXFocusedWindow"),
        || attr(app, "AXMainWindow"),
        || attr(app, "AXWindows").map(list).unwrap_or_default(),
    )?;
    if window_id(&window) == 0 {
        return None;
    }
    if bool_attr(&window, "AXMinimized") == Some(true) {
        return Some(window);
    }
    let sheet = attr(&window, "AXSheets").into_iter().flat_map(list).next();
    Some(sheet.filter(|sheet| window_id(sheet) != 0).unwrap_or(window))
}

fn window_id(w: &El) -> u32 {
    let mut id = 0;
    match unsafe { _AXUIElementGetWindow(w.as_CFTypeRef(), &mut id) } {
        0 => id,
        _ => 0,
    }
}

fn exact_window(pid: i32, id: u32) -> Option<El> {
    if id == 0 {
        return None;
    }
    windows::all(&app_element(pid))
        .into_iter()
        .find(|(w, seen, _)| *seen == id && bool_attr(w, "AXMinimized") != Some(true))
        .map(|(w, _, _)| w)
}

pub(crate) fn focused_window(pid: i32) -> Option<(u32, CFType)> {
    let window = attr(&app_element(pid), "AXFocusedWindow")?;
    let id = window_id(&window);
    if id == 0 || unsafe { AXUIElementSetMessagingTimeout(window.as_CFTypeRef(), 0.2) } != 0 {
        return None;
    }
    Some((id, window))
}

pub(crate) fn focus_activation_window(pid: i32, id: u32) -> Option<(core_graphics::geometry::CGRect, CGPoint)> {
    let window = exact_window(pid, id)?;
    let f = frame(&window)?;
    let activation: CGPoint = ax_value(&window, "AXActivationPoint", 1)?;
    if ![f.x, f.y, f.w, f.h, activation.x, activation.y].iter().all(|n| n.is_finite()) || f.w <= 0.0 || f.h <= 0.0 {
        return None;
    }
    Some((core_graphics::geometry::CGRect::new(&pt(f.x, f.y), &CGSize::new(f.w, f.h)), activation))
}

pub(crate) fn restore_focused_window(window: &CFType) -> Result<(), Failure> {
    let status = unsafe { AXUIElementPerformAction(window.as_CFTypeRef(), cfs("AXRaise").as_concrete_TypeRef()) };
    if status == 0 {
        Ok(())
    } else {
        Err(fail(ErrorCode::ActionFailed, format!("Restoring original focused window failed (AXError {status})")))
    }
}

fn on_current_space(win: u32) -> bool {
    let Some(windows) = copy_window_info(kCGWindowListOptionOnScreenOnly, 0) else {
        return false;
    };
    windows.iter().any(|item| {
        let info = unsafe { CFDictionary::<CFString, CFType>::wrap_under_get_rule(*item as _) };
        let key = unsafe { CFString::wrap_under_get_rule(kCGWindowNumber) };
        info.find(key).and_then(|v| v.downcast::<CFNumber>()).and_then(|n| n.to_i64()) == Some(i64::from(win))
    })
}

type Node = walk::Node<El>;

thread_local! {
    static FETCH_NAMES: CFArray<CFString> = CFArray::from_CFTypes(&FETCH.iter().map(|n| cfs(n)).collect::<Vec<_>>());
    static READINESS_NAMES: CFArray<CFString> = CFArray::from_CFTypes(&[cfs("AXRole"), cfs("AXChildren")]);
    static VALUE_NAMES: CFArray<CFString> = CFArray::from_CFTypes(&[cfs("AXValue"), cfs("AXVisibleCharacterRange")]);
}

fn fetch_attributes(e: &El, names: &CFArray<CFString>) -> Vec<Option<CFType>> {
    let mut v: CFTypeRef = std::ptr::null();
    let err = unsafe { AXUIElementCopyMultipleAttributeValues(e.as_CFTypeRef(), names.as_CFTypeRef(), 0, &mut v) };
    let Some(values) = ax_result(err, v) else {
        return names.iter().map(|name| attr(e, &name.to_string())).collect();
    };
    let values = list(values);
    let error = |x: &CFType| unsafe { CFGetTypeID(x.as_CFTypeRef()) == AXValueGetTypeID() && AXValueGetType(x.as_CFTypeRef()) == 5 };
    let mut out: Vec<Option<CFType>> = values.into_iter().map(|x| (!error(&x)).then_some(x)).collect();
    out.resize(names.len() as usize, None);
    out
}

fn point_of<T: Default>(v: &CFType, kind: u32) -> Option<T> {
    let mut out = T::default();
    unsafe { AXValueGetValue(v.as_CFTypeRef(), kind, &mut out as *mut T as *mut c_void) }.then_some(out)
}

fn fetch(e: &El) -> Node {
    let v = FETCH_NAMES.with(|names| fetch_attributes(e, names));
    let get = |name: &str| v[FETCH.iter().position(|n| *n == name).unwrap()].as_ref();
    let s = |name: &str| get(name).and_then(text_of).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let b = |name: &str| get(name).and_then(|v| v.downcast::<CFBoolean>()).map(bool::from);
    let title = s("AXTitle");
    let label = if title.is_none() {
        get("AXTitleUIElement").and_then(|l| str_attr(l, "AXValue").or_else(|| str_attr(l, "AXTitle")))
    } else {
        None
    };
    let role = s("AXRole").unwrap_or_else(|| "AXUnknown".into());
    let subrole = s("AXSubrole");
    let secure = tree::secure(&role, subrole.as_deref());
    let text_field = matches!(role.as_str(), "AXTextArea" | "AXTextField");
    let (value, range) = if secure {
        (None, None)
    } else if text_field {
        let mut values = VALUE_NAMES.with(|names| fetch_attributes(e, names)).into_iter();
        (values.next().flatten(), values.next().flatten())
    } else {
        (attr(e, "AXValue"), None)
    };
    let has_value = value.is_some();
    let visible_text = range
        .and_then(|range| {
            let value = value.as_ref().and_then(text_of)?;
            crate::text::visible_text(&value, point_of::<[isize; 2]>(&range, 4)?, tree::MAX_TEXT)
        })
        .filter(|_| text_field);
    let props = Props {
        role,
        visible_text,
        rich_text: None,
        subrole,
        title,
        description: s("AXDescription").or_else(|| s("AXHelp")),
        label,
        value: value.as_ref().and_then(text_of).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        placeholder: s("AXPlaceholderValue"),
        url: s("AXURL"),
        identifier: s("AXIdentifier"),
        expanded: b("AXExpanded"),
        focused: b("AXFocused") == Some(true),
        disabled: b("AXEnabled") == Some(false),
        selected: b("AXSelected") == Some(true),
        settable: has_value,
        actions: vec![],
        list_item: false,
        secure,
    };
    let frame = match (get("AXPosition").and_then(|p| point_of::<CGPoint>(p, 1)), get("AXSize").and_then(|p| point_of::<CGSize>(p, 2))) {
        (Some(p), Some(z)) => Some(Rect { x: p.x, y: p.y, w: z.width, h: z.height }),
        _ => None,
    };
    let children = get("AXChildren").cloned().map(list).unwrap_or_default();
    let raw = value.as_ref().or(get("AXTitle")).and_then(text_of);
    Node { props, has_value, raw, rendered: None, frame, children }
}

fn attributed_supported(e: &El) -> bool {
    let mut names = std::ptr::null();
    let status = unsafe { AXUIElementCopyParameterizedAttributeNames(e.as_CFTypeRef(), &mut names) };
    ax_result(status, names).map(list).unwrap_or_default().iter().any(|name| text_of(name).as_deref() == Some("AXAttributedStringForRange"))
}

fn native_font_traits(name: &str, size: f64) -> Option<NSFontDescriptorSymbolicTraits> {
    if !size.is_finite() || size <= 0.0 {
        return None;
    }
    let system = NSFont::systemFontOfSize(size).fontDescriptor();
    for traits in [
        NSFontDescriptorSymbolicTraits::empty(),
        NSFontDescriptorSymbolicTraits::TraitBold,
        NSFontDescriptorSymbolicTraits::TraitItalic,
        NSFontDescriptorSymbolicTraits::TraitBold | NSFontDescriptorSymbolicTraits::TraitItalic,
    ] {
        let descriptor = system.fontDescriptorWithSymbolicTraits(traits);
        if let Some(font) = NSFont::fontWithDescriptor_size(&descriptor, size).filter(|font| font.fontName().to_string() == name) {
            return Some(font.fontDescriptor().symbolicTraits());
        }
    }
    NSFont::fontWithName_size(&NSString::from_str(name), size)
        .filter(|font| font.fontName().to_string() == name)
        .map(|font| font.fontDescriptor().symbolicTraits())
}

fn attributed_runs(value: &CFAttributedString, expected: &str) -> Option<Vec<(String, text::TextStyle)>> {
    let plain = unsafe { CFString::wrap_under_get_rule(CFAttributedStringGetString(value.as_concrete_TypeRef())) }.to_string();
    if plain != expected {
        return None;
    }
    let mut runs = vec![];
    let mut fonts = HashMap::new();
    let mut at = 0;
    while at < value.char_len() {
        if cancellation::cancelled() {
            return None;
        }
        let mut range = CFRange { location: 0, length: 0 };
        let attrs = unsafe { CFAttributedStringGetAttributes(value.as_concrete_TypeRef(), at, &mut range) };
        if attrs.is_null() || range.location > at || range.length <= 0 {
            return None;
        }
        let end = range.location.checked_add(range.length)?;
        if end <= at || end > value.char_len() {
            return None;
        }
        let attrs = unsafe { CFDictionary::<CFString, CFType>::wrap_under_get_rule(attrs) };
        let get = |key: &str| attrs.find(cfs(key)).map(|v| v.clone());
        let number = |key: &str| get(key).and_then(|v| v.downcast::<CFNumber>()).and_then(|v| v.to_i64());
        let flag = |key: &str| {
            get(key).and_then(|v| v.downcast::<CFBoolean>()).map(bool::from).unwrap_or_else(|| number(key).is_some_and(|v| v != 0))
        };
        let font_traits = get("AXFont")
            .and_then(|font| {
                let font = font.downcast::<CFDictionary>()?;
                let font = unsafe { CFDictionary::<CFString, CFType>::wrap_under_get_rule(font.as_concrete_TypeRef()) };
                let name = font.find(cfs("AXFontName")).and_then(|value| text_of(&value))?;
                let size = font.find(cfs("AXFontSize")).and_then(|value| value.downcast::<CFNumber>()).and_then(|value| value.to_f64())?;
                *fonts.entry((name.clone(), size.to_bits())).or_insert_with(|| native_font_traits(&name, size))
            })
            .unwrap_or_else(NSFontDescriptorSymbolicTraits::empty);
        let list_prefix = get("AXListItemPrefix")
            .and_then(|v| v.downcast::<CFAttributedString>())
            .map(|v| unsafe { CFString::wrap_under_get_rule(CFAttributedStringGetString(v.as_concrete_TypeRef())) }.to_string());
        let link = if let Some(link) = get("AXLink").filter(|link| link.type_of() == unsafe { AXUIElementGetTypeID() }) {
            if cancellation::cancelled() {
                return None;
            }
            str_attr(&link, "AXURL").filter(|url| url.len() <= 2048)
        } else {
            None
        };
        let style = text::TextStyle {
            bold: get("AXFontBold").map_or_else(|| font_traits.contains(NSFontDescriptorSymbolicTraits::TraitBold), |_| flag("AXFontBold")),
            italic: get("AXFontItalic")
                .map_or_else(|| font_traits.contains(NSFontDescriptorSymbolicTraits::TraitItalic), |_| flag("AXFontItalic")),
            underline: flag("AXUnderline"),
            strike: flag("AXStrikethrough"),
            link,
            list_prefix,
            list_level: number("AXListItemLevel").and_then(|v| usize::try_from(v).ok()).unwrap_or(0),
        };
        let run = text::visible_text(&plain, [at, end - at], tree::MAX_TEXT)?;
        runs.push((run.text, style));
        at = end;
    }
    Some(runs)
}

fn attributed_text(e: &El, n: &Node) -> Option<text::RenderedText> {
    text::render_visible(n.raw.as_deref()?, n.props.visible_text.as_ref(), tree::MAX_TEXT, |range, expected| {
        let parameter = unsafe { AXValueCreate(4, range.as_ptr() as *const c_void) };
        if parameter.is_null() {
            return None;
        }
        let parameter = unsafe { CFType::wrap_under_create_rule(parameter) };
        let mut value = std::ptr::null();
        let result = unsafe {
            AXUIElementCopyParameterizedAttributeValue(
                e.as_CFTypeRef(),
                cfs("AXAttributedStringForRange").as_concrete_TypeRef(),
                parameter.as_CFTypeRef(),
                &mut value,
            )
        };
        let value = ax_result(result, value)?.downcast::<CFAttributedString>()?;
        attributed_runs(&value, expected)
    })
}

fn complete(e: &El, mut n: Node, cache: Option<&mut Cache>) -> Node {
    let hash = unsafe { CFHash(e.as_CFTypeRef()) };
    let text_role = !n.props.secure && matches!(n.props.role.as_str(), "AXTextArea" | "AXTextField" | "AXStaticText");
    let rich_candidate = text_role && (n.props.role != "AXStaticText" || n.children.is_empty());
    let cached = cache.as_ref().and_then(|c| c.get(e, hash));
    let uncached = cached.is_none();
    let metadata = cached.unwrap_or_else(|| Metadata {
        actions: actions(e).into_iter().filter(|a| !BORING.contains(&a.as_str())).collect(),
        settable: n.props.settable && settable(e, "AXValue"),
        attributed: text_role && attributed_supported(e),
    });
    if metadata.attributed && rich_candidate {
        n.rendered = attributed_text(e, &n);
        n.props.rich_text = n.rendered.as_ref().map(|rendered| rendered.markdown.clone());
    }
    n.props.actions = metadata.actions.clone();
    n.props.settable = metadata.settable;
    if let Some(c) = cache {
        if uncached {
            c.put(e, hash, metadata);
        }
    }
    n
}

fn extras(ax: &El, main: &El) -> Vec<El> {
    let mut out: Vec<El> = attr(ax, "AXChildren")
        .map(list)
        .unwrap_or_default()
        .into_iter()
        .filter(|c| str_attr(c, "AXRole").as_deref() == Some("AXMenu"))
        .collect();
    let bar = attr(ax, "AXMenuBar").map(|b| attr(&b, "AXChildren").map(list).unwrap_or_default()).unwrap_or_default();
    for item in bar.iter().filter(|i| bool_attr(i, "AXSelected") == Some(true)) {
        out.extend(
            attr(item, "AXChildren")
                .map(list)
                .unwrap_or_default()
                .into_iter()
                .filter(|c| str_attr(c, "AXRole").as_deref() == Some("AXMenu")),
        );
    }
    for w in attr(ax, "AXWindows").map(list).unwrap_or_default() {
        let role = str_attr(&w, "AXRole").unwrap_or_default();
        let sub = str_attr(&w, "AXSubrole").unwrap_or_default();
        if &w != main && (POPUPS.contains(&role.as_str()) || TRANSIENT.contains(&sub.as_str())) && !out.contains(&w) {
            out.push(w);
        }
    }
    out
}

pub struct Source(Option<Cache>);

impl walk::Source for Source {
    type El = El;

    fn fetch(&mut self, e: &El) -> Node {
        fetch(e)
    }

    fn complete(&mut self, e: &El, n: Node) -> Node {
        complete(e, n, self.0.as_mut())
    }

    fn hash(&self, e: &El) -> usize {
        unsafe { CFHash(e.as_CFTypeRef()) }
    }

    fn marker(&mut self, e: &El) -> Option<walk::Marker<El>> {
        Some(match markers::read(e)? {
            markers::Read::Text { range, raw, attributed } => {
                let rendered = attributed_runs(&attributed, &raw).and_then(|runs| text::attributed_text(&runs, false));
                walk::Marker::Text { range, raw, rendered }
            }
            markers::Read::Omitted(length) => walk::Marker::Omitted(length),
        })
    }
}

fn electron_app(app: &App) -> bool {
    app.path
        .as_ref()
        .and_then(|path| path.to_str())
        .and_then(|path| NSBundle::bundleWithPath(&NSString::from_str(path)))
        .and_then(|bundle| bundle.objectForInfoDictionaryKey(&NSString::from_str("NSPrincipalClass")))
        .and_then(|value| value.downcast::<NSString>().ok())
        .is_some_and(|class| class.to_string() == "AtomApplication")
}

fn busy(e: &El) -> bool {
    walk::busy(e, 0, &mut 0, &mut |e| {
        let mut values = READINESS_NAMES.with(|names| fetch_attributes(e, names)).into_iter();
        (values.next().flatten().as_ref().and_then(text_of), values.next().flatten().map(list).unwrap_or_default())
    })
}

fn select(
    focus: impl FnOnce() -> Result<(), Failure>,
    e: &El,
    observed: Option<&text::ObservedText>,
    text: &str,
    prefix: &str,
    suffix: &str,
    selection: Selection,
) -> Result<(), Failure> {
    if secure_element(e) {
        return Err(fail(ErrorCode::ActionFailed, "The element is a password field; its text is never read, so selectText is unavailable"));
    }
    if !settable(e, "AXSelectedTextRange") {
        return Err(fail(ErrorCode::ActionFailed, "The element does not support setting its text selection"));
    }
    let value = attr(e, "AXValue")
        .and_then(|v| text_of(&v))
        .ok_or_else(|| fail(ErrorCode::ActionFailed, "The element's text value could not be read"))?;
    let range = text::observed_selection_range(&value, observed, text, prefix, suffix, selection)
        .map_err(|message| fail(ErrorCode::ActionFailed, message))?;
    focus()?;
    if attr(e, "AXValue").and_then(|v| text_of(&v)).as_ref() != Some(&value) {
        return Err(fail(ErrorCode::ActionFailed, "The element's text changed while focusing it; observe it again before selecting"));
    }
    active()?;
    let v = unsafe { CFType::wrap_under_create_rule(AXValueCreate(4, range.as_ptr() as *const c_void)) };
    match set_attr(e, "AXSelectedTextRange", &v) {
        0 => Ok(()),
        n => Err(fail(ErrorCode::ActionFailed, format!("setting the selection failed (AXError {n})"))),
    }
}

fn pump() {
    CFRunLoop::run_in_mode(unsafe { kCFRunLoopDefaultMode }, Duration::from_millis(50), false);
}

fn quiet(since: Instant, notices: &Notices, minimum: Duration, silence: Duration, maximum: Duration) {
    crate::activity::quiet(since, &notices.last, pump, || active().is_err(), minimum, silence, maximum);
}

fn settle(w: &El, since: Instant, notices: Option<&Notices>) {
    crate::activity::settle(since, notices.map(|n| &n.last), pump, || active().is_err(), || busy(w));
}

fn permissions(prompt: bool) -> Reply {
    let accessibility = if prompt {
        let d = CFDictionary::from_CFType_pairs(&[(cfs("AXTrustedCheckOptionPrompt").as_CFType(), CFBoolean::true_value().as_CFType())]);
        unsafe { AXIsProcessTrustedWithOptions(d.as_CFTypeRef()) }
    } else {
        unsafe { AXIsProcessTrusted() }
    };
    let screen_recording = if prompt { CGRequestScreenCaptureAccess() } else { CGPreflightScreenCaptureAccess() };
    let input_monitoring = if prompt { CGRequestListenEventAccess() } else { CGPreflightListenEventAccess() };
    let binary = std::env::current_exe().map(|p| p.display().to_string()).unwrap_or_default();
    let help = "System Settings > Privacy & Security > Accessibility, > Screen Recording and > Input Monitoring: \
add the app that launches desk (QM, or your terminal when run alone) with +, switch it on, then quit and reopen that app. \
`desk permissions --prompt` raises the system prompts."
        .to_string();
    Reply::Permissions { accessibility, screen_recording, input_monitoring, binary, help }
}

impl drive::Element for El {
    const SELECTS: &'static [&'static str] = &["AXRow", "AXCell", "AXOutlineRow", "AXListItem"];

    fn role(&self) -> String {
        str_attr(self, "AXRole").unwrap_or_default()
    }

    fn parent(&self) -> Option<El> {
        attr(self, "AXParent")
    }

    fn children(&self) -> Vec<El> {
        attr(self, "AXChildren").map(list).unwrap_or_default()
    }

    fn actions(&self) -> Vec<String> {
        actions(self)
    }

    fn frame(&self) -> Option<Rect> {
        frame(self)
    }

    fn label(&self) -> Option<String> {
        str_attr(self, "AXTitle")
            .or_else(|| str_attr(self, "AXDescription"))
            .or_else(|| (!secure_element(self)).then(|| str_attr(self, "AXValue")).flatten())
    }

    fn dead(&self) -> bool {
        dead(self)
    }

    fn secure(&self) -> bool {
        secure_element(self)
    }

    fn held(&self) -> Option<text::Held> {
        attr(self, "AXValue").as_ref().and_then(held)
    }

    fn selected_text(&self) -> Option<String> {
        (!secure_element(self)).then(|| str_attr(self, "AXSelectedText")).flatten()
    }
}

impl Desk {
    pub fn handle(&mut self, cmd: Command, pace: &mut dyn FnMut(u32, Point) -> Result<(), Failure>) -> Reply {
        if matches!(cmd, Command::Observe { .. } | Command::Act { .. } | Command::PressMenu { .. }) && self.watcher.is_none() {
            match crate::intervention::ActivityWatcher::begin(std::sync::Arc::clone(&self.core.activity)) {
                Ok(watcher) => self.watcher = Some(watcher),
                Err(error) => return Reply::Error(error),
            }
        }
        objc2::rc::autoreleasepool(|_| self.handle_inner(cmd, pace))
    }

    fn handle_inner(&mut self, cmd: Command, pace: &mut dyn FnMut(u32, Point) -> Result<(), Failure>) -> Reply {
        let r = match cmd {
            Command::Permissions { prompt } => Ok(permissions(prompt)),
            Command::Apps => apps(),
            Command::Windows { app } => windows::reply(&app),
            Command::MenuBar { app } => menus::reply(&app),
            Command::PressMenu { app, path } => menus::press(&app, &path),
            Command::Observe { app, screenshot, diff, tree, window: selected } => Platform::resolve(self, &app, selected)
                .and_then(|a| self.observe(&a, screenshot, diff, tree, selected))
                .map(Reply::Observation),
            Command::Act { app, actions, observe, screenshot, pace: paced, diff, window: selected, expect } => {
                let pace = if paced { Some(pace) } else { None };
                self.act(&app, &actions, observe.then_some((screenshot, diff)), pace, selected, expect.as_ref())
            }
            Command::Arrived => Err(fail(ErrorCode::BadRequest, "arrived outside a paced act")),
        };
        r.unwrap_or_else(Reply::Error)
    }

    fn enable(&mut self, app: &App, ax: &El, w: &El) -> Result<(), Failure> {
        if self.enabled.get(&app.pid).is_some_and(|state| state.ready) {
            return Ok(());
        }
        if str_attr(ax, "AXRole").as_deref() != Some("AXApplication") {
            return Err(fail(ErrorCode::ActionFailed, "Accessibility application root is unavailable; observe again"));
        }
        let required = electron_app(app);
        if let std::collections::hash_map::Entry::Vacant(slot) = self.enabled.entry(app.pid) {
            let mut prior = vec![];
            let mut turn_on = |name: &'static str| {
                let was = bool_attr(ax, name);
                let on = was == Some(true) || set_attr(ax, name, &CFBoolean::true_value().as_CFType()) == 0;
                if on && was != Some(true) {
                    prior.push((name, false));
                }
                on
            };
            if !turn_on("AXManualAccessibility") {
                turn_on("AXEnhancedUserInterface");
            }
            slot.insert(Enablement { prior, ready: false });
        }
        if required && str_attr(w, "AXRole").as_deref() == Some("AXSheet") {
            return Ok(());
        }
        walk::await_web_ready(required, || {
            walk::web_ready(w.clone(), required, |element| {
                if cancellation::cancelled() {
                    return None;
                }
                let mut values = READINESS_NAMES.with(|names| fetch_attributes(element, names)).into_iter();
                let role = values.next().flatten().as_ref().and_then(text_of)?;
                let children = values.next().flatten().map(list).unwrap_or_default();
                Some((role == "AXWebArea", children))
            })
        })?;
        if let Some(state) = self.enabled.get_mut(&app.pid) {
            state.ready = true;
        }
        Ok(())
    }

    fn focus_field(&self, pid: i32, w: &(El, El), element: &El, index: u32) -> Result<(), Failure> {
        let ax = &w.0;
        input::focus_field(ax, element, || {
            let snapshot = self.core.cache.get(&pid).ok_or_else(|| fail(ErrorCode::BadIndex, "Observe before acting"))?;
            if input::menu_open(ax, &snapshot.popups)? {
                return Err(fail(ErrorCode::ActionFailed, crate::menu::MENU_OPEN));
            }
            let point = self.point(pid, w, Target::Index(index))?;
            let point = pt(point.x, point.y);
            let (owner, press) = self.pointer(ax, point, true)?;
            click_at(owner, press, point, Button::Left, 1, &[], 0)
        })
    }

    fn pointer(&self, ax: &El, p: CGPoint, lease: bool) -> Result<(i32, Press), Failure> {
        let (owner, anchor, win, _) = input::service_at(ax, p)?;
        Ok((owner, prepare_window(owner, ax, anchor, win, p, lease)?))
    }
}

impl Platform for Desk {
    type El = El;
    type Window = (El, El);
    type Guard = crate::focus::Focus;
    type Source = Source;

    fn core(&self) -> &drive::Core<El> {
        &self.core
    }

    fn core_mut(&mut self) -> &mut drive::Core<El> {
        &mut self.core
    }

    fn active(&self) -> Result<(), Failure> {
        active()
    }

    fn hooks(&self) -> Result<(), Failure> {
        self.watcher.as_ref().map_or(Ok(()), |watcher| watcher.check())
    }

    fn forget(&mut self, pid: i32) {
        let _ = self.enforcers.remove(pid, false);
        self.enabled.remove(&pid);
        self.observers.remove(&pid);
    }

    fn resolve(&self, query: &str, selected: Option<u32>) -> Result<App, Failure> {
        resolve(query, |a| window(a, selected).map(drop))
    }

    fn window(&self, app: &App, selected: Option<u32>) -> Result<(El, El), Failure> {
        window(app, selected)
    }

    fn shown(&self, w: &(El, El)) -> Result<Shown<El>, Failure> {
        Ok(Shown { element: w.1.clone(), id: window_id(&w.1), frame: frame(&w.1) })
    }

    fn bounds(&self, w: &(El, El)) -> Option<Rect> {
        frame(&w.1)
    }

    fn title(&self, w: &(El, El)) -> String {
        str_attr(&w.1, "AXTitle").unwrap_or_default()
    }

    fn visible(&self, id: u32) -> Result<(), Failure> {
        if on_current_space(id) {
            Ok(())
        } else {
            Err(fail(ErrorCode::NoWindow, "Window is not visible on the current Space; switch Spaces and observe again"))
        }
    }

    fn extras(&self, pid: i32, _window: u32, element: &El) -> Vec<El> {
        extras(&app_root(pid), element)
    }

    fn titles(&self, pid: i32) -> Result<Vec<String>, Failure> {
        windows::titles(&app_element(pid))
    }

    fn capture(&self, pid: i32, w: &(El, El), frame: Rect, extras: &[El]) -> Result<Screenshot, Failure> {
        let related = input::related_windows(pid, &w.1, frame, extras);
        capture(&w.1, frame, &related)
    }

    fn settle(&self, pid: i32, w: &(El, El), since: Instant) {
        settle(&w.1, since, self.observers.get(&pid).map(|o| &*o.notices));
    }

    fn prepare(&mut self, app: &App, w: &(El, El)) -> Result<(), Failure> {
        self.enable(app, &w.0, &w.1)?;
        if let std::collections::hash_map::Entry::Vacant(slot) = self.observers.entry(app.pid) {
            if let Some(o) = Observer::new(app.pid, &w.0) {
                slot.insert(o);
            }
        }
        Ok(())
    }

    fn source(&mut self, pid: i32) -> Source {
        Source(self.observers.get_mut(&pid).map(Observer::take_cache))
    }

    fn keep(&mut self, pid: i32, source: &mut Source) {
        if let (Some(o), Some(c)) = (self.observers.get_mut(&pid), source.0.take()) {
            o.cache = c;
        }
    }

    fn fetch(&self, e: &El) -> Node {
        fetch(e)
    }

    fn focused(&self, _pid: i32, w: &(El, El)) -> Option<El> {
        attr(&w.0, "AXFocusedUIElement")
    }

    fn hit(&self, w: &(El, El), p: Point) -> Option<El> {
        input::element_at(&w.0, pt(p.x, p.y))
    }

    fn perform(&self, w: &(El, El), e: &El, action: &str) -> Result<(), Failure> {
        perform(&w.0, e, action)
    }

    fn menu_open(&self, _pid: i32, w: &(El, El), popups: &[El]) -> Result<bool, Failure> {
        input::menu_open(&w.0, popups)
    }

    fn scroller(&self, e: &El) -> Option<El> {
        input::scroll_area(e)
    }

    fn scroll_pages(&self, w: &(El, El), area: &El, direction: Direction, pages: f64) -> Result<bool, Failure> {
        input::scroll_pages(&w.0, area, direction, pages)
    }

    fn wheel(&self, _pid: i32, w: &(El, El), p: Point, direction: Direction, pixels: i32) -> Result<(), Failure> {
        let p = pt(p.x, p.y);
        let (to, press) = self.pointer(&w.0, p, false)?;
        let mut left = pixels;
        while left > 0 {
            active()?;
            let n = left.min(120);
            left -= n;
            let (dy, dx) = match direction {
                Direction::Up => (n, 0),
                Direction::Down => (-n, 0),
                Direction::Left => (0, n),
                Direction::Right => (0, -n),
            };
            let e = CGEvent::new_scroll_event(source()?, ScrollEventUnit::PIXEL, 2, dy, dx, 0)
                .map_err(|_| fail(ErrorCode::ActionFailed, "scroll event"))?;
            unsafe { CGEventSetLocation(e.as_ptr() as *mut c_void, p) };
            validate_input_window(&press)?;
            in_window(&e, press.win, &press.frame, p)?;
            active()?;
            post(e, to);
        }
        Ok(())
    }

    fn begin(&self, app: &App, window: u32, actions: &[Action]) -> Result<Option<crate::focus::Focus>, Failure> {
        if actions.iter().any(|a| !matches!(a, Action::Wait { .. } | Action::Raise)) {
            crate::focus::Focus::begin(app.pid, window, std::rc::Rc::clone(&self.enforcers)).map(Some)
        } else {
            Ok(None)
        }
    }

    fn pause(&self, pid: i32, previous: Instant) {
        if let Some(o) = self.observers.get(&pid) {
            quiet(previous, &o.notices, Duration::from_millis(60), Duration::from_millis(120), Duration::from_millis(800));
        } else {
            cancellation::wait(Duration::from_millis(120).saturating_sub(previous.elapsed()));
        }
    }

    fn before(&self, pid: i32, guard: &mut Option<crate::focus::Focus>, a: &Action) -> Result<(), Failure> {
        if !matches!(a, Action::Raise) {
            return Ok(());
        }
        if let Some(mut focus) = guard.take() {
            focus.finish()?;
        }
        self.enforcers.remove(pid, true)
    }

    fn check(&self, guard: Option<&crate::focus::Focus>) -> Result<(), Failure> {
        guard.map_or(Ok(()), |f| f.check())
    }

    fn step(&self, app: &App, w: &(El, El), _guard: Option<&crate::focus::Focus>, a: &Action) -> Result<(), Failure> {
        let pid = app.pid;
        let ax = &w.0;
        match a {
            Action::Click { target, button, count, modifiers, hold_ms } => {
                let p = self.point(pid, w, *target)?;
                let p = pt(p.x, p.y);
                let (to, press) = self.pointer(ax, p, true)?;
                click_at(to, press, p, *button, *count, modifiers, *hold_ms)
            }
            Action::TypeText { text } => type_text(input::keyboard_target(ax)?.0, text),
            Action::Paste { text, format } => {
                let (to, target) = input::keyboard_target(ax)?;
                paste(to, &target, text, *format)
            }
            Action::SelectText { index, text, prefix, suffix, selection } => {
                let element = self.element(pid, *index)?;
                select(
                    || self.focus_field(pid, w, &element, *index),
                    &element,
                    self.core.cache.get(&pid).and_then(|snapshot| snapshot.text.get(index)),
                    text,
                    prefix,
                    suffix,
                    *selection,
                )
            }
            Action::PressKey { key: k, hold_ms } => {
                let mut chord = crate::keys::parse(k).ok_or_else(|| fail(ErrorCode::UnknownKey, format!("unknown key {k}")))?;
                if let Some(c) = chord.character {
                    if let Some(stroke) = keyboard_for_flags(CGEventFlags::from_bits_truncate(chord.flags)).get(&c) {
                        chord.remap(*stroke);
                    }
                }
                send_key_events(
                    input::keyboard_target(ax)?.0,
                    crate::keys::events_with_modifiers(chord.code, chord.flags, &chord.modifiers),
                    None,
                    *hold_ms,
                )
            }
            Action::Drag { from, to } => {
                let (a, b) = (self.point(pid, w, Target::Point(*from))?, self.point(pid, w, Target::Point(*to))?);
                let (a, b) = (pt(a.x, a.y), pt(b.x, b.y));
                let none = CGEventFlags::empty();
                let (pid, press) = self.pointer(ax, a, true)?;
                mouse(pid, &press, CGEventType::LeftMouseDown, a, CGMouseButton::Left, 1, none)?;
                let mut last = a;
                let dragged = (|| {
                    cancellation::wait(Duration::from_millis(PRESS_MS));
                    for s in 1..=12 {
                        active()?;
                        let t = s as f64 / 12.0;
                        let point = pt(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);
                        mouse(pid, &press, CGEventType::LeftMouseDragged, point, CGMouseButton::Left, 1, none)?;
                        last = point;
                        cancellation::wait(Duration::from_millis(12));
                    }
                    Ok(())
                })();
                let released = mouse(pid, &press, CGEventType::LeftMouseUp, last, CGMouseButton::Left, 1, none);
                dragged.and(released)
            }
            Action::SetValue { index, value, submit } => {
                let element = self.element(pid, *index)?;
                input::set_value(pid, &element, *index, value, *submit, || self.focus_field(pid, w, &element, *index))
            }
            Action::Raise => {
                input::register_action_target(ax, &w.1)?;
                let status = set_attr(ax, "AXFrontmost", &CFBoolean::true_value().as_CFType());
                if status != 0 {
                    return Err(fail(ErrorCode::ActionFailed, format!("setting AXFrontmost failed (AXError {status})")));
                }
                perform(ax, &w.1, "AXRaise")
            }
            Action::Perform { .. } | Action::Scroll { .. } | Action::Wait { .. } => Ok(()),
        }
    }

    fn finish(&self, mut guard: crate::focus::Focus, failure: &mut Option<Failure>) {
        if let Err(error) = guard.finish() {
            match failure {
                Some(failure) => failure.message += &format!("; background focus cleanup also failed: {}", error.message),
                None => *failure = Some(error),
            }
        }
    }

    fn cleanup(&self, failure: &mut Option<Failure>) {
        if let Err(error) = self.enforcers.clear() {
            match failure {
                Some(failure) => failure.message.push_str(&format!("; cleanup: {}", error.message)),
                None => *failure = Some(error),
            }
        }
    }
}

fn apps() -> Result<Reply, Failure> {
    Ok(Reply::Apps { apps: running(false).into_iter().map(App::info).collect() })
}

fn resolve(query: &str, ready: impl Fn(&App) -> Result<(), Failure>) -> Result<App, Failure> {
    if !unsafe { AXIsProcessTrusted() } {
        return Err(fail(ErrorCode::PermissionMissing, "Accessibility not granted; run `desk permissions --prompt`"));
    }
    drive::resolve(
        query,
        drive::Lookup {
            find: |path: Option<&std::path::Path>| select_app(running(true), query, path),
            open: |path: Option<&std::path::Path>| {
                let flag = if path.is_none() && query.contains('.') && !query.contains(' ') { "-b" } else { "-a" };
                std::process::Command::new("/usr/bin/open").args(["-g", flag, query]).status().is_ok_and(|s| s.success())
            },
            ready: |app: &App| {
                if NSRunningApplication::runningApplicationWithProcessIdentifier(app.pid).is_some_and(|app| app.isFinishedLaunching()) {
                    ready(app)
                } else {
                    Err(fail(ErrorCode::NoWindow, format!("{} did not finish launching", app.name)))
                }
            },
            active,
            pause: || {
                CFRunLoop::run_in_mode(unsafe { kCFRunLoopDefaultMode }, Duration::from_millis(100), false);
            },
        },
    )
}

fn select_app(apps: Vec<App>, query: &str, path: Option<&std::path::Path>) -> Result<Option<App>, Failure> {
    drive::select(
        apps,
        query,
        |app| match path {
            Some(path) => app.path.as_deref() == Some(path),
            None => app.name.eq_ignore_ascii_case(query) || app.bundle.as_deref().is_some_and(|bundle| bundle.eq_ignore_ascii_case(query)),
        },
        "no bundle ID",
        "bundle ID",
    )
}

fn window(app: &App, selected: Option<u32>) -> Result<(El, El), Failure> {
    let ax = app_root(app.pid);
    let w = match selected {
        Some(id) => windows::all(&ax)
            .into_iter()
            .find(|(_, seen, _)| *seen == id)
            .map(|(w, _, _)| w)
            .ok_or_else(|| fail(ErrorCode::NoWindow, format!("{} has no open window {id}; list its windows again", app.name)))?,
        None => window_of(&ax).ok_or_else(|| fail(ErrorCode::NoWindow, format!("{} has no open window", app.name)))?,
    };
    if bool_attr(&ax, "AXHidden") == Some(true) || bool_attr(&w, "AXMinimized") == Some(true) {
        return Err(fail(ErrorCode::NoWindow, "App is hidden or window is minimized; show it and observe again"));
    }
    Ok((ax, w))
}

fn capture(w: &El, f: Rect, panels: &[u32]) -> Result<Screenshot, Failure> {
    if !CGPreflightScreenCaptureAccess() {
        return Err(fail(ErrorCode::PermissionMissing, "Screen Recording not granted; run `desk permissions --prompt`"));
    }
    crate::capture::window(window_id(w), panels, f).map_err(|m| fail(ErrorCode::ActionFailed, m))
}

pub(crate) fn input_window_geometry(id: u32) -> Option<(i32, Rect)> {
    input::window_geometry(id)
}

pub(crate) fn menu_observer(pid: i32, state: std::sync::Arc<crate::intervention::RetainedState>) -> Option<Observer> {
    let app = app_element(pid);
    if unsafe { AXUIElementSetMessagingTimeout(app.as_CFTypeRef(), 0.08) } != 0 {
        return None;
    }
    let mut observer = Observer::with_notices(pid, &app, &["AXMenuOpened", "AXMenuClosed", "AXUIElementDestroyed"])?;
    observer.notices.pid = pid;
    observer.notices.menu = Some(state);
    Some(observer)
}

#[cfg(test)]
mod tests {
    #[test]
    fn observation_gate_recovers_after_target_activity_but_actions_require_observation() {
        use super::*;
        let desk = Desk::default();
        let app = App { name: "Test target".into(), bundle: None, pid: 12345, active: false, launched: None, path: None };
        desk.core.activity.session(app.pid, true);
        desk.core.activity.record(app.pid, Instant::now() - Duration::from_secs(6));
        assert!(desk.wait_for_user(&app, false).is_err());
        assert!(desk.wait_for_user(&app, true).is_ok());
        assert!(desk.wait_for_user(&app, false).is_err());
        desk.core.activity.clear(app.pid, Instant::now());
        assert!(desk.wait_for_user(&app, false).is_ok());
    }

    #[test]
    fn primary_window_preserves_authoritative_choice_and_uses_last_fallback() {
        use super::primary_window;
        assert_eq!(primary_window(Some((1, true)), || panic!("focused window is authoritative"), || vec![(2, false)]), Some((1, true)));
        assert_eq!(primary_window(None, || Some(2), || panic!("main window is authoritative")), Some(2));
        assert_eq!(primary_window(None, || None, || vec![1, 2, 3]), Some(3));
        assert_eq!(primary_window::<u32>(None, || None, Vec::new), None);
    }

    #[test]
    fn copied_ax_results_release_owned_values_on_error_and_success() {
        let value = CFArray::from_CFTypes(&[cfs("owned AX result")]);
        let baseline = value.retain_count();
        for status in [0, -25200] {
            let owned = value.clone();
            let pointer = owned.as_CFTypeRef();
            std::mem::forget(owned);
            let result = ax_result(status, pointer);
            assert_eq!(result.is_some(), status == 0);
            drop(result);
            assert_eq!(value.retain_count(), baseline);
        }
        assert!(ax_result(0, std::ptr::null()).is_none());
    }

    #[test]
    fn observed_window_rejects_rebound_identity_with_same_element_and_frame() {
        let element = app_element(10001);
        let frame = Rect { x: 0.0, y: 0.0, w: 100.0, h: 100.0 };
        let snapshot = walk::Snapshot::unseen(42, element.clone(), frame, None);
        assert!(snapshot.matches_window(&element, 42, Some(frame)));
        assert!(!snapshot.matches_window(&element, 43, Some(frame)));
        assert!(!snapshot.matches_window(&element, 0, Some(frame)));
    }

    #[test]
    fn attributed_observation_resolves_native_font_traits() {
        use core_foundation::attributed_string::CFMutableAttributedString;
        for (name, expected) in [(".AppleSystemUIFontBold", "**word**"), (".SFNS-RegularItalic", "*word*")] {
            let mut value = CFMutableAttributedString::new();
            value.replace_str(&cfs("word"), CFRange { location: 0, length: 0 });
            let font = CFDictionary::from_CFType_pairs(&[
                (cfs("AXFontName"), cfs(name).as_CFType()),
                (cfs("AXFontSize"), CFNumber::from(14.0).as_CFType()),
            ]);
            value.set_attribute(CFRange { location: 0, length: 4 }, cfs("AXFont").as_concrete_TypeRef(), &font);
            let immutable = value.as_CFType().downcast::<CFAttributedString>().unwrap();
            let runs = attributed_runs(&immutable, "word").unwrap();
            assert_eq!(text::attributed_markdown(&runs, true).as_deref(), Some(expected), "{name}");
            value.set_attribute(CFRange { location: 0, length: 4 }, cfs("AXFontBold").as_concrete_TypeRef(), &CFBoolean::false_value());
            value.set_attribute(CFRange { location: 0, length: 4 }, cfs("AXFontItalic").as_concrete_TypeRef(), &CFBoolean::false_value());
            let runs = attributed_runs(&immutable, "word").unwrap();
            assert!(text::attributed_markdown(&runs, true).is_none());
        }
    }

    #[test]
    fn attributed_observation_decodes_native_runs_and_rejects_mismatches() {
        use core_foundation::attributed_string::CFMutableAttributedString;
        let mut value = CFMutableAttributedString::new();
        value.replace_str(&cfs("😀bold\nplain"), CFRange { location: 0, length: 0 });
        value.set_attribute(CFRange { location: 2, length: 4 }, cfs("AXFontBold").as_concrete_TypeRef(), &CFBoolean::true_value());
        let value = value.as_CFType().downcast::<CFAttributedString>().unwrap();
        let runs = attributed_runs(&value, "😀bold\nplain").unwrap();
        assert_eq!(text::attributed_markdown(&runs, true).unwrap(), "😀**bold**\nplain");
        assert!(attributed_runs(&value, "stale text").is_none());
        assert_eq!(text::selection_range("😀bold\nplain", "bold", "", "", Selection::Text).unwrap(), [2, 4]);
    }

    use super::*;

    fn app(name: &str, bundle: &str, path: &str, pid: i32) -> App {
        App { name: name.into(), bundle: Some(bundle.into()), path: Some(path.into()), pid, active: false, launched: None }
    }

    #[test]
    fn app_identity_allows_accessory_only_for_explicit_resolution() {
        use NSApplicationActivationPolicy as Policy;
        let candidates = |explicit| {
            [(Policy::Regular, "Editor", 11), (Policy::Accessory, "Panel", 22), (Policy::Prohibited, "Helper", 33)]
                .into_iter()
                .filter(|(policy, _, _)| app_policy_allowed(*policy, explicit))
                .map(|(_, name, pid)| app(name, &format!("test.{name}"), &format!("/{name}.app"), pid))
                .collect::<Vec<_>>()
        };
        assert_eq!(candidates(false).iter().map(|app| app.pid).collect::<Vec<_>>(), [11]);
        assert_eq!(select_app(candidates(true), "/Panel.app", Some(std::path::Path::new("/Panel.app"))).unwrap().unwrap().pid, 22);
        assert_eq!(select_app(candidates(true), "test.Panel", None).unwrap().unwrap().pid, 22);
        assert!(select_app(candidates(true), "Helper", None).unwrap().is_none());
        assert!(select_app(candidates(true), "Pane", None).unwrap().is_none());
    }

    #[test]
    fn app_identity_rejects_every_ambiguous_match() {
        let result = select_app(vec![app("Editor", "test.one", "/One.app", 11), app("Editor", "test.two", "/Two.app", 22)], "editor", None);
        let error = result.err().unwrap();
        assert_eq!(error.code, ErrorCode::BadRequest);
        assert!(error.message.contains("PID 11"));
        assert!(error.message.contains("PID 22"));
        let result = select_app(vec![app("One", "test.same", "/One.app", 11), app("Two", "test.same", "/Two.app", 22)], "test.same", None);
        assert!(result.is_err());
    }

    #[test]
    fn app_identity_selects_exact_path_or_unique_bundle() {
        let apps = || vec![app("Editor", "test.one", "/One.app", 11), app("Editor", "test.two", "/Two.app", 22)];
        assert_eq!(select_app(apps(), "test.TWO", None).unwrap().unwrap().pid, 22);
        assert_eq!(select_app(apps(), "/One.app", Some(std::path::Path::new("/One.app"))).unwrap().unwrap().pid, 11);
        assert!(select_app(apps(), "/Missing.app", Some(std::path::Path::new("/Missing.app"))).unwrap().is_none());
    }
}
