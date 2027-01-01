use core_foundation::array::CFArray;
use core_foundation::base::{CFType, CFTypeRef, TCFType};
use core_foundation::data::CFData;
use core_foundation::number::CFNumber;
use std::ffi::{c_void, CStr};

type Occlusion = unsafe extern "C" fn(i32, u32, bool, *mut bool) -> i32;
type RemoteToken = unsafe extern "C" fn(CFTypeRef) -> CFTypeRef;
type Spaces = unsafe extern "C" fn(i32, i32, CFTypeRef) -> CFTypeRef;
const ALL_SPACES: i32 = 7;

pub(crate) unsafe fn symbol<F: Copy>(name: &CStr) -> Option<F> {
    assert_eq!(std::mem::size_of::<F>(), std::mem::size_of::<*mut c_void>());
    let pointer = libc::dlsym(libc::RTLD_DEFAULT, name.as_ptr());
    (!pointer.is_null()).then(|| std::mem::transmute_copy::<*mut c_void, F>(&pointer))
}

pub(crate) fn connection() -> Result<i32, String> {
    let main = unsafe { symbol::<unsafe extern "C" fn() -> i32>(c"SLSMainConnectionID") }
        .ok_or("WindowServer connection lookup is unavailable")?;
    match unsafe { main() } {
        0 => Err("WindowServer main connection ID is 0".into()),
        connection => Ok(connection),
    }
}

pub(crate) fn on_a_space() -> Result<impl Fn(u32) -> bool, String> {
    let copy = unsafe { symbol::<Spaces>(c"SLSCopySpacesForWindows") }.ok_or("Window Space lookup is unavailable")?;
    let connection = connection()?;
    Ok(move |window: u32| {
        let windows = CFArray::from_CFTypes(&[CFNumber::from(window as i32)]);
        let raw = unsafe { copy(connection, ALL_SPACES, windows.as_CFTypeRef()) };
        !raw.is_null() && !unsafe { CFArray::<CFType>::wrap_under_create_rule(raw as _) }.is_empty()
    })
}

pub(crate) struct Unoccluded {
    connection: i32,
    window: u32,
    previous: bool,
    set: Occlusion,
}

impl Unoccluded {
    pub(crate) fn hold(window: u32) -> Result<Self, String> {
        let set = unsafe { symbol::<Occlusion>(c"SLSPackagesEnableWindowOcclusionNotifications") }
            .ok_or("Window occlusion control is unavailable")?;
        let connection = connection()?;
        let mut previous = true;
        match unsafe { set(connection, window, false, &mut previous) } {
            0 => Ok(Self { connection, window, previous, set }),
            status => Err(format!("Keeping window {window} unoccluded failed (status {status})")),
        }
    }
}

impl Drop for Unoccluded {
    fn drop(&mut self) {
        let mut ignored = false;
        let status = unsafe { (self.set)(self.connection, self.window, self.previous, &mut ignored) };
        if status != 0 {
            eprintln!("Restoring occlusion notifications for window {} failed (status {status})", self.window);
        }
    }
}

fn remote_token(pid: i32, element: u64) -> [u8; 20] {
    let mut token = [0; 20];
    token[..4].copy_from_slice(&pid.to_ne_bytes());
    token[8..12].copy_from_slice(&0x636f_636f_i32.to_ne_bytes());
    token[12..].copy_from_slice(&element.to_ne_bytes());
    token
}

pub(crate) struct Remote(RemoteToken);

impl Remote {
    pub(crate) fn new() -> Option<Self> {
        unsafe { symbol::<RemoteToken>(c"_AXUIElementCreateWithRemoteToken") }.map(Self)
    }

    pub(crate) fn element(&self, pid: i32, element: u64) -> Option<CFType> {
        let token = CFData::from_buffer(&remote_token(pid, element));
        let raw = unsafe { (self.0)(token.as_CFTypeRef()) };
        (!raw.is_null()).then(|| unsafe { CFType::wrap_under_create_rule(raw) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_tokens_name_the_process_and_element() {
        let token = remote_token(0x0102_0304, 0x0a0b_0c0d_0e0f_1011);
        assert_eq!(token[..4], 0x0102_0304_i32.to_ne_bytes());
        assert_eq!(token[4..8], [0; 4]);
        assert_eq!(&token[8..12], &0x636f_636f_i32.to_ne_bytes());
        assert_eq!(token[12..], 0x0a0b_0c0d_0e0f_1011_u64.to_ne_bytes());
    }

    #[test]
    fn missing_symbols_resolve_to_none() {
        assert!(unsafe { symbol::<unsafe extern "C" fn()>(c"DeskSymbolThatDoesNotExist") }.is_none());
        assert!(unsafe { symbol::<unsafe extern "C" fn() -> i32>(c"SLSMainConnectionID") }.is_some());
    }
}
