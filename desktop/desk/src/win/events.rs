use super::*;
use crate::activity::Registry;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
use windows::Win32::UI::WindowsAndMessaging::*;

const WATCH: u32 = WM_APP + 1;
const RANGES: &[(u32, u32)] = &[(0x0003, 0x0017), (0x8000, 0x800A), (0x800C, 0x8019)];

#[derive(Default)]
pub(super) struct Notices {
    pub(super) last: AtomicI64,
}

static ACTIVITY: OnceLock<Arc<Registry>> = OnceLock::new();
static HUMAN: AtomicI64 = AtomicI64::new(0);
static POINTER: AtomicI64 = AtomicI64::new(0);
static NOTICES: Mutex<Vec<(i32, Arc<Notices>)>> = Mutex::new(Vec::new());
static HOOKS: Mutex<Vec<(isize, Arc<Notices>)>> = Mutex::new(Vec::new());

pub(super) fn human_since(since: i64) -> bool {
    HUMAN.load(Ordering::Relaxed) >= since
}

pub(super) fn pointer_since(since: i64) -> bool {
    POINTER.load(Ordering::Relaxed) >= since
}

fn record(pid: i32) {
    HUMAN.store(activity::now_ms(), Ordering::Relaxed);
    if let Some(activity) = ACTIVITY.get() {
        activity.record(pid, Instant::now());
    }
}

unsafe extern "system" fn mouse(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    if code >= 0 {
        let info = unsafe { &*(l.0 as *const MSLLHOOKSTRUCT) };
        let pressed =
            matches!(w.0 as u32, WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_XBUTTONDOWN | WM_MOUSEWHEEL | WM_MOUSEHWHEEL);
        if info.flags & LLMHF_INJECTED == 0 {
            POINTER.store(activity::now_ms(), Ordering::Relaxed);
            if pressed {
                record(apps::owner_pid(apps::root(unsafe { WindowFromPoint(info.pt) })));
            }
        }
    }
    unsafe { CallNextHookEx(None, code, w, l) }
}

unsafe extern "system" fn keyboard(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    if code >= 0 {
        let info = unsafe { &*(l.0 as *const KBDLLHOOKSTRUCT) };
        if matches!(w.0 as u32, WM_KEYDOWN | WM_SYSKEYDOWN) && info.flags.0 & LLKHF_INJECTED.0 == 0 {
            record(apps::owner_pid(apps::foreground()));
        }
    }
    unsafe { CallNextHookEx(None, code, w, l) }
}

unsafe extern "system" fn noticed(hook: HWINEVENTHOOK, _: u32, _: HWND, _: i32, _: i32, _: u32, _: u32) {
    if let Ok(hooks) = HOOKS.lock() {
        if let Some((_, notices)) = hooks.iter().find(|(h, _)| *h == hook.0 as isize) {
            notices.last.store(activity::now_ms(), Ordering::Relaxed);
        }
    }
}

fn watch(pid: i32) {
    let Some(notices) = NOTICES.lock().ok().and_then(|n| n.iter().find(|(p, _)| *p == pid).map(|(_, n)| Arc::clone(n))) else { return };
    for (low, high) in RANGES {
        let hook = unsafe { SetWinEventHook(*low, *high, None, Some(noticed), pid as u32, 0, WINEVENT_OUTOFCONTEXT) };
        if !hook.is_invalid() {
            if let Ok(mut hooks) = HOOKS.lock() {
                hooks.push((hook.0 as isize, Arc::clone(&notices)));
            }
        }
    }
}

pub(super) struct Events {
    thread: u32,
    join: Option<std::thread::JoinHandle<()>>,
}

impl Events {
    pub(super) fn begin(activity: Arc<Registry>) -> Result<Events, Failure> {
        let _ = ACTIVITY.set(activity);
        let (tx, rx) = mpsc::sync_channel(1);
        let join = std::thread::spawn(move || unsafe {
            let module = GetModuleHandleW(None).ok().map(|m| m.into());
            let hooks =
                (SetWindowsHookExW(WH_MOUSE_LL, Some(mouse), module, 0), SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard), module, 0));
            let (mouse, keys) = match hooks {
                (Ok(mouse), Ok(keys)) => (mouse, keys),
                (mouse, keys) => {
                    let mut causes = Vec::new();
                    for (name, hook) in [("mouse", mouse), ("keyboard", keys)] {
                        match hook {
                            Ok(hook) => {
                                let _ = UnhookWindowsHookEx(hook);
                            }
                            Err(e) => causes.push(format!("{name}: {}", e.message())),
                        }
                    }
                    let _ = tx.send(Err(format!("Input monitoring hooks could not be installed ({})", causes.join("; "))));
                    return;
                }
            };
            let _ = tx.send(Ok(GetCurrentThreadId()));
            let mut message = MSG::default();
            while GetMessageW(&mut message, None, 0, 0).as_bool() {
                if message.message == WATCH {
                    watch(message.wParam.0 as i32);
                }
                let _ = TranslateMessage(&message);
                DispatchMessageW(&message);
            }
            if let Ok(mut hooks) = HOOKS.lock() {
                for (hook, _) in hooks.drain(..) {
                    let _ = UnhookWinEvent(HWINEVENTHOOK(hook as *mut _));
                }
            }
            let _ = UnhookWindowsHookEx(mouse);
            let _ = UnhookWindowsHookEx(keys);
        });
        match rx.recv_timeout(Duration::from_millis(350)) {
            Ok(Ok(thread)) => Ok(Events { thread, join: Some(join) }),
            Ok(Err(message)) => Err(fail(ErrorCode::ActionFailed, message)),
            Err(_) => Err(fail(ErrorCode::ActionFailed, "Focus protection did not start within 350 ms")),
        }
    }

    pub(super) fn check(&self) -> Result<(), Failure> {
        if self.join.as_ref().is_some_and(|join| !join.is_finished()) {
            Ok(())
        } else {
            Err(fail(ErrorCode::ActionFailed, "Focus protection input hooks stopped; stopped"))
        }
    }

    pub(super) fn notices(&self, pid: i32) -> Arc<Notices> {
        let mut all = NOTICES.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, n)) = all.iter().find(|(p, _)| *p == pid) {
            return Arc::clone(n);
        }
        let n = Arc::new(Notices::default());
        all.push((pid, Arc::clone(&n)));
        drop(all);
        let _ = unsafe { PostThreadMessageW(self.thread, WATCH, WPARAM(pid as usize), LPARAM(0)) };
        n
    }
}

impl Drop for Events {
    fn drop(&mut self) {
        let _ = unsafe { PostThreadMessageW(self.thread, WM_QUIT, WPARAM(0), LPARAM(0)) };
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }
}
