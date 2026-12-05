use super::*;
use crate::pasteboard::{CONCEALED_PASTE, CONFLICT, UNPRESERVED};
use std::sync::atomic::{AtomicU32, Ordering};
use windows::core::PCWSTR;
use windows::Win32::Foundation::{HANDLE, HGLOBAL};
use windows::Win32::Graphics::Gdi::{GetEnhMetaFileBits, SetEnhMetaFileBits, HENHMETAFILE};
use windows::Win32::System::DataExchange::*;
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE};
use windows::Win32::UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow, HWND_MESSAGE, WINDOW_EX_STYLE, WINDOW_STYLE};

const TEXT: u32 = 1;
const BITMAP: u32 = 2;
const METAFILE: u32 = 3;
const OEM: u32 = 7;
const DIB: u32 = 8;
const PALETTE: u32 = 9;
const UNICODE: u32 = 13;
const ENHANCED: u32 = 14;
const LOCALE: u32 = 16;
const DIBV5: u32 = 17;
const OWNER_DISPLAY: u32 = 0x80;
const OPEN_WAIT: Duration = Duration::from_millis(500);
const EXCLUDE: &str = "ExcludeClipboardContentFromMonitorProcessing";
const MARKERS: &[&str] = &[EXCLUDE, "CanIncludeInClipboardHistory", "CanUploadToCloudClipboard"];

static OURS: AtomicU32 = AtomicU32::new(0);

pub(super) struct Board(HWND);

impl Board {
    pub(super) fn new() -> Result<Board, Failure> {
        let class = apps::wide("STATIC");
        unsafe {
            CreateWindowExW(
                WINDOW_EX_STYLE(0),
                PCWSTR(class.as_ptr()),
                PCWSTR::null(),
                WINDOW_STYLE(0),
                0,
                0,
                0,
                0,
                Some(HWND_MESSAGE),
                None,
                None,
                None,
            )
        }
        .map(Board)
        .map_err(|e| fail(ErrorCode::ActionFailed, format!("Could not open the clipboard ({})", e.message())))
    }

    fn open(&self) -> Result<Open, Failure> {
        let start = Instant::now();
        loop {
            let error = match unsafe { OpenClipboard(Some(self.0)) } {
                Ok(()) => return Ok(Open),
                Err(e) => e,
            };
            if start.elapsed() >= OPEN_WAIT {
                return Err(fail(
                    ErrorCode::ActionFailed,
                    format!(
                        "Another app held the clipboard open for {} ms ({}); paste was not attempted.",
                        start.elapsed().as_millis(),
                        error.message()
                    ),
                ));
            }
            cancellation::wait(Duration::from_millis(20));
        }
    }
}

impl Drop for Board {
    fn drop(&mut self) {
        let _ = unsafe { DestroyWindow(self.0) };
    }
}

struct Open;

impl Drop for Open {
    fn drop(&mut self) {
        let _ = unsafe { CloseClipboard() };
    }
}

fn registered(name: &str) -> u32 {
    let name = apps::wide(name);
    unsafe { RegisterClipboardFormatW(PCWSTR(name.as_ptr())) }
}

fn sequence() -> u32 {
    unsafe { GetClipboardSequenceNumber() }
}

fn last() -> String {
    windows::core::Error::from_thread().message()
}

fn bytes(format: u32) -> Result<Vec<u8>, String> {
    unsafe {
        let handle = GetClipboardData(format).map_err(|e| e.message())?;
        if format == ENHANCED {
            let metafile = HENHMETAFILE(handle.0);
            let size = GetEnhMetaFileBits(metafile, None);
            let mut out = vec![0u8; size as usize];
            if size == 0 || GetEnhMetaFileBits(metafile, Some(&mut out)) != size {
                return Err(last());
            }
            return Ok(out);
        }
        let global = HGLOBAL(handle.0);
        let size = GlobalSize(global);
        let pointer = GlobalLock(global) as *const u8;
        if pointer.is_null() {
            return Err(last());
        }
        let out = std::slice::from_raw_parts(pointer, size).to_vec();
        let _ = GlobalUnlock(global);
        Ok(out)
    }
}

fn put(format: u32, data: &[u8]) -> Result<(), String> {
    unsafe {
        let handle = if format == ENHANCED {
            let metafile = SetEnhMetaFileBits(data);
            if metafile.is_invalid() {
                return Err(last());
            }
            HANDLE(metafile.0)
        } else {
            let global = GlobalAlloc(GMEM_MOVEABLE, data.len().max(1)).map_err(|e| e.message())?;
            let pointer = GlobalLock(global) as *mut u8;
            if pointer.is_null() {
                return Err(last());
            }
            std::ptr::copy_nonoverlapping(data.as_ptr(), pointer, data.len());
            let _ = GlobalUnlock(global);
            HANDLE(global.0)
        };
        SetClipboardData(format, Some(handle)).map(drop).map_err(|e| e.message())
    }
}

fn synthesized(format: u32, present: &[u32]) -> bool {
    match format {
        TEXT | OEM | LOCALE => present.contains(&UNICODE),
        BITMAP | DIBV5 | PALETTE => present.contains(&DIB),
        METAFILE => present.contains(&ENHANCED),
        _ => false,
    }
}

fn html(fragment: &str) -> Vec<u8> {
    let head = "Version:0.9\r\nStartHTML:0000000000\r\nEndHTML:0000000000\r\nStartFragment:0000000000\r\nEndFragment:0000000000\r\n";
    let start_html = head.len();
    let open = "<html><body><!--StartFragment-->";
    let body = format!("{open}{fragment}<!--EndFragment--></body></html>");
    let start_fragment = start_html + open.len();
    let end_fragment = start_fragment + fragment.len();
    let end_html = start_html + body.len();
    let head = format!(
        "Version:0.9\r\nStartHTML:{start_html:010}\r\nEndHTML:{end_html:010}\r\nStartFragment:{start_fragment:010}\r\nEndFragment:{end_fragment:010}\r\n"
    );
    let mut out = (head + &body).into_bytes();
    out.push(0);
    out
}

impl crate::pasteboard::Board for Board {
    type Saved = Vec<(u32, Vec<u8>)>;
    const SHORTCUT: &'static str = "Ctrl+V";

    fn count(&self) -> isize {
        sequence() as isize
    }

    fn snapshot(&self) -> Result<(Self::Saved, isize), Failure> {
        let exclude = registered(EXCLUDE);
        let _open = self.open()?;
        let opened = sequence();
        let mut present = vec![];
        let mut format = 0;
        loop {
            format = unsafe { EnumClipboardFormats(format) };
            if format == 0 {
                break;
            }
            present.push(format);
        }
        if present.contains(&exclude) && opened != OURS.load(Ordering::Relaxed) {
            return Err(fail(ErrorCode::ActionFailed, CONCEALED_PASTE));
        }
        let mut saved = vec![];
        for format in present.iter().copied().filter(|f| !synthesized(*f, &present)) {
            if format == OWNER_DISPLAY || (0x0300..=0x03FF).contains(&format) || format == METAFILE || format == BITMAP || format == PALETTE
            {
                return Err(fail(ErrorCode::ActionFailed, UNPRESERVED));
            }
            let data = bytes(format).map_err(|e| fail(ErrorCode::ActionFailed, format!("{UNPRESERVED} Clipboard format {format}: {e}")))?;
            saved.push((format, data));
        }
        Ok((saved, sequence() as isize))
    }

    fn write(&self, plain: &str, markup: Option<&str>, expected: isize) -> Result<(Result<(), String>, isize), Failure> {
        if sequence() as isize != expected {
            return Err(fail(ErrorCode::PasteConflict, CONFLICT));
        }
        let mut data = vec![(UNICODE, plain.encode_utf16().chain([0]).flat_map(u16::to_le_bytes).collect::<Vec<u8>>())];
        if let Some(markup) = markup {
            data.push((registered("HTML Format"), html(markup)));
        }
        data.extend(MARKERS.iter().map(|m| (registered(m), 0u32.to_le_bytes().to_vec())));
        let _open = self.open()?;
        if sequence() as isize != expected {
            return Err(fail(ErrorCode::PasteConflict, CONFLICT));
        }
        let written = unsafe { EmptyClipboard() }.map_err(|e| e.message()).and_then(|_| data.iter().try_for_each(|(f, b)| put(*f, b)));
        let now = sequence();
        OURS.store(now, Ordering::Relaxed);
        Ok((written.map_err(|e| format!(" ({e})")), now as isize))
    }

    fn restore(&self, saved: &Self::Saved, expected: isize) -> bool {
        if sequence() as isize != expected {
            return false;
        }
        let Ok(_open) = self.open() else { return false };
        if sequence() as isize != expected {
            return false;
        }
        unsafe { EmptyClipboard() }.is_ok() && saved.iter().all(|(format, bytes)| put(*format, bytes).is_ok())
    }
}
