use super::*;
use crate::keys::{self, CONTROL};
use std::cell::Cell;
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::*;

const PRESS_MS: u64 = 50;
const EXTENDED: &[u16] = &[0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0x5B, 0x5C, 0x6F, 0x90, 0xA3, 0xA5];
const MAC_KEYS: &[(u16, u16)] = &[
    (0, 0x41),
    (1, 0x53),
    (2, 0x44),
    (3, 0x46),
    (4, 0x48),
    (5, 0x47),
    (6, 0x5A),
    (7, 0x58),
    (8, 0x43),
    (9, 0x56),
    (10, 0xE2),
    (11, 0x42),
    (12, 0x51),
    (13, 0x57),
    (14, 0x45),
    (15, 0x52),
    (16, 0x59),
    (17, 0x54),
    (18, 0x31),
    (19, 0x32),
    (20, 0x33),
    (21, 0x34),
    (22, 0x36),
    (23, 0x35),
    (24, 0xBB),
    (25, 0x39),
    (26, 0x37),
    (27, 0xBD),
    (28, 0x38),
    (29, 0x30),
    (30, 0xDD),
    (31, 0x4F),
    (32, 0x55),
    (33, 0xDB),
    (34, 0x49),
    (35, 0x50),
    (36, 0x0D),
    (37, 0x4C),
    (38, 0x4A),
    (39, 0xDE),
    (40, 0x4B),
    (41, 0xBA),
    (42, 0xDC),
    (43, 0xBC),
    (44, 0xBF),
    (45, 0x4E),
    (46, 0x4D),
    (47, 0xBE),
    (48, 0x09),
    (49, 0x20),
    (50, 0xC0),
    (51, 0x08),
    (53, 0x1B),
    (54, 0x5C),
    (55, 0x5B),
    (56, 0xA0),
    (57, 0x14),
    (58, 0xA4),
    (59, 0xA2),
    (60, 0xA1),
    (61, 0xA5),
    (62, 0xA3),
    (64, 0x80),
    (65, 0x6E),
    (67, 0x6A),
    (69, 0x6B),
    (71, 0x0C),
    (72, 0xAF),
    (73, 0xAE),
    (74, 0xAD),
    (75, 0x6F),
    (76, 0x0D),
    (78, 0x6D),
    (79, 0x81),
    (80, 0x82),
    (81, 0xBB),
    (82, 0x60),
    (83, 0x61),
    (84, 0x62),
    (85, 0x63),
    (86, 0x64),
    (87, 0x65),
    (88, 0x66),
    (89, 0x67),
    (90, 0x83),
    (91, 0x68),
    (92, 0x69),
    (96, 0x74),
    (97, 0x75),
    (98, 0x76),
    (99, 0x72),
    (100, 0x77),
    (101, 0x78),
    (103, 0x7A),
    (105, 0x7C),
    (106, 0x7F),
    (107, 0x7D),
    (109, 0x79),
    (111, 0x7B),
    (113, 0x7E),
    (114, 0x2D),
    (115, 0x24),
    (116, 0x21),
    (117, 0x2E),
    (118, 0x73),
    (119, 0x23),
    (120, 0x71),
    (121, 0x22),
    (122, 0x70),
    (123, 0x25),
    (124, 0x27),
    (125, 0x28),
    (126, 0x26),
];

fn layout() -> HKL {
    let (thread, _) = apps::thread_pid(apps::foreground());
    unsafe { GetKeyboardLayout(thread) }
}

fn key_input(vk: u16, up: bool, extended: bool) -> INPUT {
    let mut flags = if up { KEYEVENTF_KEYUP } else { KEYBD_EVENT_FLAGS(0) };
    if extended || EXTENDED.contains(&vk) {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    let scan = unsafe { MapVirtualKeyExW(vk as u32, MAPVK_VK_TO_VSC, Some(layout())) } as u16;
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VIRTUAL_KEY(vk), wScan: scan, dwFlags: flags, time: 0, dwExtraInfo: 0 } },
    }
}

fn unicode_input(unit: u16, up: bool) -> INPUT {
    let flags = if up { KEYEVENTF_UNICODE | KEYEVENTF_KEYUP } else { KEYEVENTF_UNICODE };
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VIRTUAL_KEY(0), wScan: unit, dwFlags: flags, time: 0, dwExtraInfo: 0 } },
    }
}

fn mouse_input(flags: MOUSE_EVENT_FLAGS, data: i32, at: Option<Point>) -> INPUT {
    let (dx, dy, flags) = match at {
        Some(p) => {
            let (x, y) = unsafe { (GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN)) };
            let (w, h) = unsafe { (GetSystemMetrics(SM_CXVIRTUALSCREEN).max(2), GetSystemMetrics(SM_CYVIRTUALSCREEN).max(2)) };
            let nx = ((p.x - x as f64) * 65535.0 / (w - 1) as f64).round() as i32;
            let ny = ((p.y - y as f64) * 65535.0 / (h - 1) as f64).round() as i32;
            (nx, ny, flags | MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK)
        }
        None => (0, 0, flags),
    };
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 { mi: MOUSEINPUT { dx, dy, mouseData: data as u32, dwFlags: flags, time: 0, dwExtraInfo: 0 } },
    }
}

fn inject(inputs: &[INPUT]) -> Result<(), Failure> {
    let sent = unsafe { SendInput(inputs, std::mem::size_of::<INPUT>() as i32) };
    if sent as usize == inputs.len() {
        Ok(())
    } else {
        Err(fail(
            ErrorCode::ActionFailed,
            format!("Windows rejected the synthetic input: {}", windows::core::Error::from_thread().message()),
        ))
    }
}

fn send(inputs: &[INPUT]) -> Result<(), Failure> {
    active()?;
    inject(inputs)
}

fn vk(code: u16) -> Option<u16> {
    MAC_KEYS.iter().find(|(mac, _)| *mac == code).map(|(_, vk)| *vk)
}

fn keyboard() -> HashMap<char, text::Stroke> {
    let hkl = layout();
    text::layout(|code, shift, option| {
        let key = vk(code)?;
        let mut state = [0u8; 256];
        if shift {
            state[0x10] = 0x80;
        }
        if option {
            state[0x11] = 0x80;
            state[0x12] = 0x80;
        }
        let mut out = [0u16; 4];
        let scan = unsafe { MapVirtualKeyExW(key as u32, MAPVK_VK_TO_VSC, Some(hkl)) };
        let written = unsafe { ToUnicodeEx(key as u32, scan, &state, &mut out, 4, Some(hkl)) };
        (written == 1).then(|| char::from_u32(out[0] as u32)).flatten()
    })
}

fn chord_inputs(vk: u16, shift: bool, option: bool) -> Vec<INPUT> {
    let mut held = vec![];
    if option {
        held.extend([0xA2, 0xA5]);
    }
    if shift {
        held.push(0xA0);
    }
    let mut out: Vec<INPUT> = held.iter().map(|m| key_input(*m, false, false)).collect();
    out.push(key_input(vk, false, false));
    out.push(key_input(vk, true, false));
    out.extend(held.iter().rev().map(|m| key_input(*m, true, false)));
    out
}

fn released(inputs: &[INPUT]) -> Vec<INPUT> {
    inputs.iter().copied().filter(|i| unsafe { i.Anonymous.ki.dwFlags }.0 & KEYEVENTF_KEYUP.0 != 0).collect()
}

pub(super) fn type_text(pid: i32, s: &str) -> Result<(), Failure> {
    let since = activity::now_ms();
    for key in text::plan(s, &keyboard()) {
        let inputs = match key {
            text::Key::Return => chord_inputs(0x0D, false, false),
            text::Key::Tab => chord_inputs(0x09, false, false),
            text::Key::Mapped(c, k) => {
                chord_inputs(vk(k.code).ok_or_else(|| fail(ErrorCode::UnknownKey, format!("{c:?} has no Windows key")))?, k.shift, k.option)
            }
            text::Key::Unicode(c) => {
                let mut units = [0u16; 2];
                let units = c.encode_utf16(&mut units);
                units.iter().map(|u| unicode_input(*u, false)).chain(units.iter().map(|u| unicode_input(*u, true))).collect()
            }
        };
        active()?;
        super::keyboard(pid)?;
        if events::human_since(since) {
            return Err(fail(
                ErrorCode::ActionFailed,
                "The user typed or clicked while desk was typing, so desk stopped; observe again before continuing",
            ));
        }
        if let Err(mut error) = inject(&inputs) {
            if let Err(release) = inject(&released(&inputs)) {
                error.message = format!("{}; releasing the keys also failed: {}", error.message, release.message);
            }
            return Err(error);
        }
        cancellation::wait(Duration::from_millis(8));
    }
    Ok(())
}

fn send_events(steps: Vec<keys::Event>, main: Option<(u16, u16)>, extended: bool, hold: u32) -> Result<(), Failure> {
    let mut failure = None;
    let mut releasing = false;
    let mut pressed = keys::Pressed::default();
    for step in steps {
        if step.release && !releasing {
            cancellation::wait(Duration::from_millis(hold.min(10_000) as u64));
            releasing = true;
        }
        if !step.release && failure.is_none() {
            failure = active().err();
        }
        if !step.release && failure.is_some() {
            continue;
        }
        let code = match main {
            Some((code, key)) if code == step.code => Some(key),
            _ => vk(step.code),
        };
        let Some(code) = code else { continue };
        if pressed.record(step) {
            if let Err(error) = inject(&[key_input(code, step.release, extended && code == 0x0D)]) {
                failure.get_or_insert(error);
            }
        }
    }
    failure.map_or(Ok(()), Err)
}

pub(super) fn press_key(k: &str, hold: u32) -> Result<(), Failure> {
    let mut chord = keys::parse(k).ok_or_else(|| fail(ErrorCode::UnknownKey, format!("unknown key {k}")))?;
    if let Some(stroke) = chord.character.and_then(|c| keyboard().get(&c).copied()) {
        chord.remap(stroke);
        if stroke.option {
            chord.flags |= CONTROL;
        }
    }
    let main = vk(chord.code).ok_or_else(|| fail(ErrorCode::UnknownKey, format!("{k} has no Windows key")))?;
    send_events(keys::events_with_modifiers(chord.code, chord.flags, &chord.modifiers), Some((chord.code, main)), chord.code == 76, hold)
}

pub(super) fn ctrl_v() -> Result<(), Failure> {
    send_events(keys::events(9, CONTROL), None, false, 0)
}

fn modifier_keys(mods: &[Modifier]) -> Vec<u16> {
    mods.iter()
        .map(|m| match m {
            Modifier::Command => 0x5B,
            Modifier::Shift => 0xA0,
            Modifier::Option => 0xA4,
            Modifier::Control => 0xA2,
        })
        .collect()
}

pub(super) fn move_to(p: Point) -> Result<(), Failure> {
    send(&[mouse_input(MOUSE_EVENT_FLAGS(0), 0, Some(p))])
}

pub(super) fn click(p: Point, button: Button, count: u8, mods: &[Modifier], hold: u32) -> Result<(), Failure> {
    let (down, up) = match button {
        Button::Left => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
        Button::Right => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        Button::Middle => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
    };
    let held = modifier_keys(mods);
    move_to(p)?;
    cancellation::wait(Duration::from_millis(30));
    send(&held.iter().map(|m| key_input(*m, false, false)).collect::<Vec<_>>())?;
    let clicked = (|| {
        for i in 0..count.max(1) {
            send(&[mouse_input(down, 0, Some(p))])?;
            cancellation::wait(Duration::from_millis(if hold > 0 && i + 1 == count.max(1) { hold.min(10_000) as u64 } else { PRESS_MS }));
            inject(&[mouse_input(up, 0, Some(p))])?;
            if i + 1 < count.max(1) {
                cancellation::wait(Duration::from_millis(PRESS_MS));
            }
        }
        Ok(())
    })();
    let released = inject(&held.iter().rev().map(|m| key_input(*m, true, false)).collect::<Vec<_>>());
    clicked.and(released)
}

pub(super) fn scroll(p: Point, direction: Direction, pixels: i32) -> Result<(), Failure> {
    move_to(p)?;
    let mut left = (pixels.max(0) as f64 * 2.5).round() as i32;
    while left > 0 {
        let n = left.min(120);
        left -= n;
        let (flags, data) = match direction {
            Direction::Up => (MOUSEEVENTF_WHEEL, n),
            Direction::Down => (MOUSEEVENTF_WHEEL, -n),
            Direction::Left => (MOUSEEVENTF_HWHEEL, -n),
            Direction::Right => (MOUSEEVENTF_HWHEEL, n),
        };
        send(&[mouse_input(flags, data, None)])?;
        cancellation::wait(Duration::from_millis(16));
    }
    Ok(())
}

pub(super) fn drag(a: Point, b: Point) -> Result<(), Failure> {
    move_to(a)?;
    send(&[mouse_input(MOUSEEVENTF_LEFTDOWN, 0, Some(a))])?;
    let mut last = a;
    let dragged = (|| {
        cancellation::wait(Duration::from_millis(PRESS_MS));
        for s in 1..=12 {
            let t = s as f64 / 12.0;
            let point = Point { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
            send(&[mouse_input(MOUSE_EVENT_FLAGS(0), 0, Some(point))])?;
            last = point;
            cancellation::wait(Duration::from_millis(12));
        }
        Ok(())
    })();
    let released = inject(&[mouse_input(MOUSEEVENTF_LEFTUP, 0, Some(last))]);
    dragged.and(released)
}

pub struct Foreground {
    previous: HWND,
    cursor: Option<POINT>,
    raised: Cell<bool>,
    brought: Cell<bool>,
    pointed: Cell<bool>,
}

impl Foreground {
    pub(super) fn begin() -> Foreground {
        let mut cursor = POINT::default();
        let cursor = unsafe { GetCursorPos(&mut cursor) }.ok().map(|_| cursor);
        Foreground { previous: apps::foreground(), cursor, raised: Cell::new(false), brought: Cell::new(false), pointed: Cell::new(false) }
    }

    pub(super) fn raise(&self) {
        self.raised.set(true);
    }

    pub(super) fn bring(&self, hwnd: HWND, pointer: bool) -> Result<(), Failure> {
        self.pointed.set(self.pointed.get() || pointer);
        if apps::root(apps::foreground()) == apps::root(hwnd) {
            return Ok(());
        }
        self.brought.set(true);
        activate(hwnd);
        if apps::root(apps::foreground()) != apps::root(hwnd) {
            active()?;
            let pressed = inject(&[key_input(0xA4, false, false)]);
            activate(hwnd);
            let released = inject(&[key_input(0xA4, true, false)]);
            pressed.and(released)?;
        }
        if apps::root(apps::foreground()) == apps::root(hwnd) {
            cancellation::wait(Duration::from_millis(60));
            Ok(())
        } else {
            Err(fail(ErrorCode::ActionFailed, "Windows did not let desk bring the window to the front; click it once and retry"))
        }
    }

    pub(super) fn finish(self) {
        if self.brought.get() && !self.raised.get() && !self.previous.is_invalid() && apps::foreground() != self.previous {
            activate(self.previous);
        }
        if let Some(p) = self.cursor.filter(|_| self.pointed.get()) {
            let _ = unsafe { SetCursorPos(p.x, p.y) };
        }
    }
}

fn activate(hwnd: HWND) {
    unsafe {
        let ours = GetCurrentThreadId();
        let (theirs, _) = apps::thread_pid(apps::foreground());
        let attached = theirs != 0 && theirs != ours && AttachThreadInput(ours, theirs, true).as_bool();
        let _ = SetForegroundWindow(hwnd);
        let _ = BringWindowToTop(hwnd);
        if attached {
            let _ = AttachThreadInput(ours, theirs, false);
        }
    }
}

pub(super) fn menu_mode(hwnd: HWND) -> bool {
    let (thread, _) = apps::thread_pid(hwnd);
    let mut info = GUITHREADINFO { cbSize: std::mem::size_of::<GUITHREADINFO>() as u32, ..Default::default() };
    unsafe { GetGUIThreadInfo(thread, &mut info) }.is_ok()
        && info.flags.0 & (GUI_INMENUMODE.0 | GUI_POPUPMENUMODE.0 | GUI_SYSTEMMENUMODE.0) != 0
}
