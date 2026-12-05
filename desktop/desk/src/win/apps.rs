use super::*;
use std::cell::RefCell;
use std::path::{Path, PathBuf};
use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, FILETIME, HANDLE, LPARAM, RECT};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows::Win32::Security::{
    GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenIntegrityLevel, TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
};
use windows::Win32::Storage::FileSystem::{GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW};
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows::Win32::System::Registry::{RegGetValueW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ};
use windows::Win32::System::Threading::{
    GetCurrentProcess, GetProcessTimes, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Shell::{
    BHID_EnumItems, FOLDERID_AppsFolder, IEnumShellItems, IShellItem, SHGetKnownFolderItem, ShellExecuteExW, KF_FLAG_DEFAULT,
    SEE_MASK_NOASYNC, SHELLEXECUTEINFOW, SIGDN_NORMALDISPLAY, SIGDN_PARENTRELATIVEPARSING,
};
use windows::Win32::UI::WindowsAndMessaging::*;

thread_local! {
    static DESCRIPTIONS: RefCell<HashMap<PathBuf, Option<String>>> = RefCell::new(HashMap::new());
}

pub(super) fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}

pub(super) fn id(hwnd: HWND) -> u32 {
    hwnd.0 as usize as u32
}

pub(super) fn handle(id: u32) -> HWND {
    HWND(id as usize as *mut _)
}

pub(super) fn class(hwnd: HWND) -> String {
    let mut buffer = [0u16; 256];
    let n = unsafe { GetClassNameW(hwnd, &mut buffer) };
    String::from_utf16_lossy(&buffer[..n.max(0) as usize])
}

pub(super) fn title(hwnd: HWND) -> String {
    let length = unsafe { GetWindowTextLengthW(hwnd) };
    if length <= 0 {
        return String::new();
    }
    let mut buffer = vec![0u16; length as usize + 1];
    let n = unsafe { GetWindowTextW(hwnd, &mut buffer) };
    String::from_utf16_lossy(&buffer[..n.max(0) as usize])
}

pub(super) fn thread_pid(hwnd: HWND) -> (u32, i32) {
    let mut pid = 0u32;
    let thread = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    (thread, pid as i32)
}

pub(super) fn owner_pid(hwnd: HWND) -> i32 {
    if class(hwnd) == "ApplicationFrameWindow" {
        let core = wide("Windows.UI.Core.CoreWindow");
        if let Ok(child) = unsafe { FindWindowExW(Some(hwnd), None, PCWSTR(core.as_ptr()), PCWSTR::null()) } {
            return thread_pid(child).1;
        }
    }
    thread_pid(hwnd).1
}

pub(super) fn frame(hwnd: HWND) -> Option<Rect> {
    let mut r = RECT::default();
    let extended = unsafe {
        DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &mut r as *mut RECT as *mut _, std::mem::size_of::<RECT>() as u32)
    };
    if extended.is_err() {
        unsafe { GetWindowRect(hwnd, &mut r) }.ok()?;
    }
    Some(Rect { x: r.left as f64, y: r.top as f64, w: (r.right - r.left) as f64, h: (r.bottom - r.top) as f64 })
}

fn cloaked(hwnd: HWND) -> bool {
    let mut value = 0u32;
    unsafe { DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &mut value as *mut u32 as *mut _, 4) }.is_ok() && value != 0
}

pub(super) fn shown(hwnd: HWND) -> bool {
    unsafe { IsWindowVisible(hwnd) }.as_bool() && !cloaked(hwnd)
}

pub(super) fn minimized(hwnd: HWND) -> bool {
    unsafe { IsIconic(hwnd) }.as_bool()
}

pub(super) fn owner(hwnd: HWND) -> Option<HWND> {
    unsafe { GetWindow(hwnd, GW_OWNER) }.ok().filter(|o| !o.is_invalid())
}

unsafe extern "system" fn collect(hwnd: HWND, out: LPARAM) -> windows::core::BOOL {
    let out = unsafe { &mut *(out.0 as *mut Vec<HWND>) };
    out.push(hwnd);
    true.into()
}

pub(super) fn top_level() -> Vec<HWND> {
    let mut out: Vec<HWND> = vec![];
    let _ = unsafe { EnumWindows(Some(collect), LPARAM(&mut out as *mut Vec<HWND> as isize)) };
    out
}

fn tool(hwnd: HWND) -> bool {
    let style = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } as u32;
    style & WS_EX_TOOLWINDOW.0 != 0
}

pub(super) fn windows(pid: i32) -> Vec<HWND> {
    top_level()
        .into_iter()
        .filter(|w| shown(*w) && owner_pid(*w) == pid && !tool(*w) && !matches!(class(*w).as_str(), "#32768" | "tooltips_class32"))
        .collect()
}

pub(super) fn popups(pid: i32, main: HWND) -> Vec<HWND> {
    top_level()
        .into_iter()
        .filter(|w| *w != main && shown(*w) && owner_pid(*w) == pid && class(*w) != "tooltips_class32")
        .filter(|w| {
            let style = unsafe { GetWindowLongPtrW(*w, GWL_STYLE) } as u32;
            owner(*w).is_some() || class(*w) == "#32768" || style & WS_POPUP.0 != 0
        })
        .filter(|w| frame(*w).is_some_and(|f| f.w > 0.0 && f.h > 0.0))
        .collect()
}

pub(super) fn foreground() -> HWND {
    unsafe { GetForegroundWindow() }
}

pub(super) fn root(hwnd: HWND) -> HWND {
    let r = unsafe { GetAncestor(hwnd, GA_ROOT) };
    if r.is_invalid() {
        hwnd
    } else {
        r
    }
}

fn image(process: HANDLE) -> Option<PathBuf> {
    let mut buffer = vec![0u16; 32768];
    let mut size = buffer.len() as u32;
    unsafe { QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, PWSTR(buffer.as_mut_ptr()), &mut size) }.ok()?;
    Some(PathBuf::from(String::from_utf16_lossy(&buffer[..size as usize])))
}

fn started(process: HANDLE) -> Option<f64> {
    let (mut created, mut exited, mut kernel, mut user) =
        (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
    unsafe { GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user) }.ok()?;
    Some(((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime)) as f64)
}

fn integrity(process: HANDLE) -> Option<u32> {
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(process, TOKEN_QUERY, &mut token).ok()?;
        let mut size = 0u32;
        let _ = GetTokenInformation(token, TokenIntegrityLevel, None, 0, &mut size);
        let mut buffer = vec![0u64; (size as usize).div_ceil(8)];
        let read = GetTokenInformation(token, TokenIntegrityLevel, Some(buffer.as_mut_ptr() as *mut _), size, &mut size);
        let _ = CloseHandle(token);
        read.ok()?;
        let sid = (*(buffer.as_ptr() as *const TOKEN_MANDATORY_LABEL)).Label.Sid;
        let count = u32::from(*GetSidSubAuthorityCount(sid));
        count.checked_sub(1).map(|last| *GetSidSubAuthority(sid, last))
    }
}

fn process<T>(pid: i32, read: impl FnOnce(HANDLE) -> T) -> Option<T> {
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid as u32) }.ok()?;
    let out = read(process);
    let _ = unsafe { CloseHandle(process) };
    Some(out)
}

fn elevated(app: &App) -> Result<(), Failure> {
    let theirs = process(app.pid, integrity).flatten();
    let ours = integrity(unsafe { GetCurrentProcess() });
    match (theirs, ours) {
        (Some(theirs), Some(ours)) if theirs > ours => Err(fail(
            ErrorCode::PermissionMissing,
            format!(
                "{0} is running as administrator and desk is not, so Windows does not let desk read or control it. \
Do this step yourself, or close {0} and reopen it without administrator rights, then try again.",
                app.name
            ),
        )),
        _ => Ok(()),
    }
}

fn description(path: &Path) -> Option<String> {
    let name = wide(&path.to_string_lossy());
    unsafe {
        let size = GetFileVersionInfoSizeW(PCWSTR(name.as_ptr()), None);
        if size == 0 {
            return None;
        }
        let mut data = vec![0u8; size as usize];
        GetFileVersionInfoW(PCWSTR(name.as_ptr()), None, size, data.as_mut_ptr() as *mut _).ok()?;
        let mut pointer = std::ptr::null_mut();
        let mut length = 0u32;
        let query = wide("\\VarFileInfo\\Translation");
        if !VerQueryValueW(data.as_ptr() as *const _, PCWSTR(query.as_ptr()), &mut pointer, &mut length).as_bool() || length < 4 {
            return None;
        }
        let pair = std::slice::from_raw_parts(pointer as *const u16, 2);
        let query = wide(&format!("\\StringFileInfo\\{:04x}{:04x}\\FileDescription", pair[0], pair[1]));
        if !VerQueryValueW(data.as_ptr() as *const _, PCWSTR(query.as_ptr()), &mut pointer, &mut length).as_bool() || length == 0 {
            return None;
        }
        let text = std::slice::from_raw_parts(pointer as *const u16, length as usize);
        let text = String::from_utf16_lossy(text).trim_end_matches('\0').trim().to_string();
        (!text.is_empty()).then_some(text)
    }
}

pub(super) fn contain() -> Result<HANDLE, String> {
    let failed = |what: &str, e: windows::core::Error| format!("could not {what}: {}", e.message());
    unsafe {
        let job = CreateJobObjectW(None, PCWSTR::null()).map_err(|e| failed("create a job object", e))?;
        limit(job, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE).map_err(|e| failed("limit the job object", e))?;
        AssignProcessToJobObject(job, GetCurrentProcess()).map_err(|e| failed("join the job object", e))?;
        Ok(job)
    }
}

pub(super) fn release(job: HANDLE) -> windows::core::Result<()> {
    limit(job, JOB_OBJECT_LIMIT(0))
}

fn limit(job: HANDLE, flags: JOB_OBJECT_LIMIT) -> windows::core::Result<()> {
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = flags;
    unsafe {
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION as *const _,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    }
}

fn described(path: &Path) -> Option<String> {
    DESCRIPTIONS.with(|cache| cache.borrow_mut().entry(path.to_path_buf()).or_insert_with(|| description(path)).clone())
}

fn app(pid: i32, active: bool) -> App {
    let (path, launched) = process(pid, |p| (image(p), started(p))).unwrap_or((None, None));
    let bundle = path.as_ref().and_then(|p| p.file_name()).map(|n| n.to_string_lossy().to_lowercase());
    let stem = path.as_ref().and_then(|p| p.file_stem()).map(|n| n.to_string_lossy().to_string());
    let name = path.as_deref().and_then(described).or(stem).unwrap_or_else(|| format!("PID {pid}"));
    App { name, bundle, pid, active, launched, path }
}

pub(super) fn running() -> Vec<App> {
    let active = owner_pid(foreground());
    let mut pids: Vec<i32> = vec![];
    for w in top_level() {
        let pid = owner_pid(w);
        if shown(w) && owner(w).is_none() && !tool(w) && !title(w).is_empty() && !pids.contains(&pid) && pid != std::process::id() as i32 {
            pids.push(pid);
        }
    }
    pids.into_iter().map(|pid| app(pid, pid == active)).collect()
}

pub(super) fn list() -> Result<Reply, Failure> {
    let apps = running().into_iter().map(App::info).collect();
    Ok(Reply::Apps { apps })
}

pub(super) fn select_app(apps: Vec<App>, query: &str, path: Option<&Path>) -> Result<Option<App>, Failure> {
    let wanted = query.to_lowercase();
    let exe = if wanted.ends_with(".exe") { wanted } else { format!("{wanted}.exe") };
    let by_exe = path.is_none() && apps.iter().any(|app| app.bundle.as_deref() == Some(exe.as_str()));
    drive::select(
        apps,
        query,
        |app| match path {
            Some(path) => app.path.as_deref().is_some_and(|p| p.to_string_lossy().eq_ignore_ascii_case(&path.to_string_lossy())),
            None if by_exe => app.bundle.as_deref() == Some(exe.as_str()),
            None => app.name.eq_ignore_ascii_case(query),
        },
        "no executable name",
        "executable name",
    )
}

fn registered(exe: &str) -> Option<String> {
    let key = wide(&format!("Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\{exe}"));
    for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        if let Some(path) = registry_string(hive, &key) {
            return Some(path);
        }
    }
    None
}

fn registry_string(hive: HKEY, key: &[u16]) -> Option<String> {
    let mut size = 0u32;
    unsafe {
        RegGetValueW(hive, PCWSTR(key.as_ptr()), PCWSTR::null(), RRF_RT_REG_SZ, None, None, Some(&mut size)).ok().ok()?;
        let mut buffer = vec![0u16; size as usize / 2 + 1];
        RegGetValueW(hive, PCWSTR(key.as_ptr()), PCWSTR::null(), RRF_RT_REG_SZ, None, Some(buffer.as_mut_ptr() as *mut _), Some(&mut size))
            .ok()
            .ok()?;
        let text = String::from_utf16_lossy(&buffer[..size as usize / 2]).trim_end_matches('\0').trim_matches('"').to_string();
        (!text.is_empty()).then_some(text)
    }
}

fn start_menu(query: &str) -> Option<String> {
    unsafe {
        let folder: IShellItem = SHGetKnownFolderItem(&FOLDERID_AppsFolder, KF_FLAG_DEFAULT, None).ok()?;
        let items: IEnumShellItems = folder.BindToHandler(None, &BHID_EnumItems).ok()?;
        loop {
            let mut item = [None];
            let mut fetched = 0u32;
            if items.Next(&mut item, Some(&mut fetched)).is_err() || fetched == 0 {
                return None;
            }
            let item = item[0].take()?;
            let Ok(name) = item.GetDisplayName(SIGDN_NORMALDISPLAY) else { continue };
            let shown = name.to_string().unwrap_or_default();
            windows::Win32::System::Com::CoTaskMemFree(Some(name.0 as *const _));
            if shown.eq_ignore_ascii_case(query) {
                let parsing = item.GetDisplayName(SIGDN_PARENTRELATIVEPARSING).ok()?;
                let id = parsing.to_string().ok();
                windows::Win32::System::Com::CoTaskMemFree(Some(parsing.0 as *const _));
                return id.map(|id| format!("shell:AppsFolder\\{id}"));
            }
        }
    }
}

fn launch(target: &str) -> bool {
    let file = wide(target);
    let verb = wide("open");
    let mut info = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOASYNC,
        lpVerb: PCWSTR(verb.as_ptr()),
        lpFile: PCWSTR(file.as_ptr()),
        nShow: SW_SHOWNOACTIVATE.0,
        ..Default::default()
    };
    unsafe { ShellExecuteExW(&mut info) }.is_ok()
}

pub(super) fn open(query: &str, path: Option<&Path>) -> bool {
    if let Some(path) = path {
        return launch(&path.to_string_lossy());
    }
    let exe = if query.to_lowercase().ends_with(".exe") { query.to_string() } else { format!("{query}.exe") };
    registered(&exe).is_some_and(|path| launch(&path)) || start_menu(query).is_some_and(|id| launch(&id))
}

pub(super) fn resolve(query: &str, ready: impl Fn(&App) -> Result<(), Failure>) -> Result<App, Failure> {
    drive::resolve(
        query,
        drive::Lookup {
            find: |path: Option<&Path>| select_app(running(), query, path),
            open: |path: Option<&Path>| open(query, path),
            ready: |app: &App| elevated(app).and_then(|_| ready(app)),
            active,
            pause: || cancellation::wait(Duration::from_millis(100)),
        },
    )
}

pub(super) fn electron(app: &App) -> bool {
    app.path.as_ref().and_then(|p| p.parent()).is_some_and(|dir| dir.join("resources").join("app.asar").exists())
}

pub(super) fn window(app: &App, selected: Option<u32>) -> Result<HWND, Failure> {
    let all = windows(app.pid);
    let w = match selected {
        Some(id) => all
            .into_iter()
            .find(|w| apps::id(*w) == id)
            .ok_or_else(|| fail(ErrorCode::NoWindow, format!("{} has no open window {id}; list its windows again", app.name)))?,
        None => {
            let front = root(foreground());
            let main = all
                .iter()
                .copied()
                .find(|w| *w == front)
                .or_else(|| all.iter().copied().find(|w| owner(*w).is_none()))
                .or_else(|| all.first().copied())
                .ok_or_else(|| fail(ErrorCode::NoWindow, format!("{} has no open window", app.name)))?;
            let popup = unsafe { GetLastActivePopup(main) };
            if popup != main && !popup.is_invalid() && all.contains(&popup) {
                popup
            } else {
                main
            }
        }
    };
    if minimized(w) {
        return Err(fail(ErrorCode::NoWindow, "App is hidden or window is minimized; show it and observe again"));
    }
    Ok(w)
}

pub(super) fn titles(pid: i32) -> Vec<String> {
    windows(pid).into_iter().filter(|w| !minimized(*w)).map(title).filter(|t| !t.is_empty()).collect()
}

pub(super) fn reply(query: &str) -> Result<Reply, Failure> {
    let app = resolve(query, |a| {
        if windows(a.pid).is_empty() {
            Err(fail(ErrorCode::NoWindow, format!("{} has no open window", a.name)))
        } else {
            Ok(())
        }
    })?;
    let front = root(foreground());
    let all = windows(app.pid);
    let main = all.iter().copied().find(|w| owner(*w).is_none());
    let windows = all
        .iter()
        .map(|w| {
            let parent = owner(*w).filter(|o| all.contains(o)).map(id);
            WindowInfo {
                id: id(*w),
                title: title(*w),
                role: "AXWindow".into(),
                subrole: Some(if parent.is_some() { "AXDialog" } else { "AXStandardWindow" }.into()),
                frame: frame(*w),
                focused: *w == front,
                main: Some(*w) == main,
                minimized: minimized(*w),
                parent,
            }
        })
        .collect();
    Ok(Reply::Windows { windows })
}
