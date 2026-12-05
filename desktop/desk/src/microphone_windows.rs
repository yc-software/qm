use crate::protocol::InputApp;
use std::collections::hash_map::Entry;
use std::collections::{HashMap, HashSet};
use std::sync::mpsc::{channel, Sender};
use windows::core::{implement, Interface, Owned, Ref, Result as WinResult, BOOL, GUID, PCWSTR, PWSTR};
use windows::Win32::Foundation::{ERROR_NO_MORE_FILES, PROPERTYKEY};
use windows::Win32::Media::Audio::{
    eCapture, AudioSessionDisconnectReason, AudioSessionState, AudioSessionStateActive, EDataFlow, ERole, IAudioSessionControl,
    IAudioSessionControl2, IAudioSessionEvents, IAudioSessionEvents_Impl, IAudioSessionManager2, IAudioSessionNotification,
    IAudioSessionNotification_Impl, IMMDevice, IMMDeviceEnumerator, IMMNotificationClient, IMMNotificationClient_Impl, MMDeviceEnumerator,
    DEVICE_STATE, DEVICE_STATE_ACTIVE,
};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_MULTITHREADED};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};

const WEBVIEW: &str = "msedgewebview2.exe";

#[implement(IMMNotificationClient, IAudioSessionNotification, IAudioSessionEvents)]
struct Wake(Sender<()>);

impl Wake {
    fn wake(&self) -> WinResult<()> {
        let _ = self.0.send(());
        Ok(())
    }
}

impl IMMNotificationClient_Impl for Wake_Impl {
    fn OnDeviceStateChanged(&self, _: &PCWSTR, _: DEVICE_STATE) -> WinResult<()> {
        self.wake()
    }

    fn OnDeviceAdded(&self, _: &PCWSTR) -> WinResult<()> {
        self.wake()
    }

    fn OnDeviceRemoved(&self, _: &PCWSTR) -> WinResult<()> {
        self.wake()
    }

    fn OnDefaultDeviceChanged(&self, _: EDataFlow, _: ERole, _: &PCWSTR) -> WinResult<()> {
        Ok(())
    }

    fn OnPropertyValueChanged(&self, _: &PCWSTR, _: &PROPERTYKEY) -> WinResult<()> {
        Ok(())
    }
}

impl IAudioSessionNotification_Impl for Wake_Impl {
    fn OnSessionCreated(&self, _: Ref<IAudioSessionControl>) -> WinResult<()> {
        self.wake()
    }
}

impl IAudioSessionEvents_Impl for Wake_Impl {
    fn OnDisplayNameChanged(&self, _: &PCWSTR, _: *const GUID) -> WinResult<()> {
        Ok(())
    }

    fn OnIconPathChanged(&self, _: &PCWSTR, _: *const GUID) -> WinResult<()> {
        Ok(())
    }

    fn OnSimpleVolumeChanged(&self, _: f32, _: BOOL, _: *const GUID) -> WinResult<()> {
        Ok(())
    }

    fn OnChannelVolumeChanged(&self, _: u32, _: *const f32, _: u32, _: *const GUID) -> WinResult<()> {
        Ok(())
    }

    fn OnGroupingParamChanged(&self, _: *const GUID, _: *const GUID) -> WinResult<()> {
        Ok(())
    }

    fn OnStateChanged(&self, _: AudioSessionState) -> WinResult<()> {
        self.wake()
    }

    fn OnSessionDisconnected(&self, _: AudioSessionDisconnectReason) -> WinResult<()> {
        self.wake()
    }
}

struct Endpoint {
    manager: IAudioSessionManager2,
    sessions: HashMap<String, IAudioSessionControl2>,
}

struct Watcher {
    devices: IMMDeviceEnumerator,
    client: IMMNotificationClient,
    created: IAudioSessionNotification,
    events: IAudioSessionEvents,
    endpoints: HashMap<String, Endpoint>,
}

fn take(text: PWSTR) -> String {
    let owned = String::from_utf16_lossy(unsafe { text.as_wide() });
    unsafe { CoTaskMemFree(Some(text.0.cast())) };
    owned
}

struct Process {
    parent: u32,
    exe: String,
}

fn processes() -> WinResult<HashMap<u32, Process>> {
    let snapshot = unsafe { Owned::new(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)?) };
    let mut entry = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
    let mut table = HashMap::new();
    let mut next = unsafe { Process32FirstW(*snapshot, &mut entry) };
    loop {
        match next {
            Ok(()) => {
                let name = &entry.szExeFile[..entry.szExeFile.iter().position(|u| *u == 0).unwrap_or(entry.szExeFile.len())];
                table.insert(
                    entry.th32ProcessID,
                    Process { parent: entry.th32ParentProcessID, exe: String::from_utf16_lossy(name).to_lowercase() },
                )
            }
            Err(e) if e.code() == ERROR_NO_MORE_FILES.to_hresult() => return Ok(table),
            Err(e) => return Err(e),
        };
        next = unsafe { Process32NextW(*snapshot, &mut entry) };
    }
}

fn older(parent: u32, child: u32) -> bool {
    matches!((crate::win::created(parent as i32), crate::win::created(child as i32)), (Some(p), Some(c)) if p < c)
}

fn attribute(pid: u32, table: &HashMap<u32, Process>, ours: &[u32]) -> Option<InputApp> {
    let exe = |pid: u32| table.get(&pid).map(|p| p.exe.as_str());
    let mut chain = vec![pid];
    while let Some(child) = chain.last().copied().filter(|c| exe(*c) == Some(WEBVIEW)) {
        let parent = table[&child].parent;
        if !older(parent, child) {
            break;
        }
        chain.push(parent);
    }
    if chain.iter().any(|p| ours.contains(p)) {
        return None;
    }
    let reported = *chain.last()?;
    Some(InputApp { bundle_id: exe(reported).map(str::to_string), pid: reported as i32 })
}

fn session(
    control: WinResult<IAudioSessionControl>,
    known: &mut HashMap<String, IAudioSessionControl2>,
    events: &IAudioSessionEvents,
) -> WinResult<(String, Option<u32>)> {
    let session: IAudioSessionControl2 = control?.cast()?;
    let key = take(unsafe { session.GetSessionInstanceIdentifier() }?);
    if !known.contains_key(&key) {
        unsafe { session.RegisterAudioSessionNotification(events) }?;
        known.insert(key.clone(), session.clone());
    }
    if unsafe { session.GetState() }? != AudioSessionStateActive {
        return Ok((key, None));
    }
    Ok((key, Some(unsafe { session.GetProcessId() }?)))
}

impl Watcher {
    fn new(wake: Sender<()>) -> WinResult<Self> {
        let devices: IMMDeviceEnumerator = unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }?;
        let client: IMMNotificationClient = Wake(wake).into();
        unsafe { devices.RegisterEndpointNotificationCallback(&client) }?;
        Ok(Self { devices, created: client.cast()?, events: client.cast()?, client, endpoints: HashMap::new() })
    }

    fn scan(&mut self) -> WinResult<Vec<InputApp>> {
        let collection = unsafe { self.devices.EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE) }?;
        let mut present = HashSet::new();
        let mut pids = Vec::new();
        for i in 0..unsafe { collection.GetCount() }? {
            let device = unsafe { collection.Item(i) }?;
            let id = take(unsafe { device.GetId() }?);
            match self.capturing(&id, &device) {
                Ok(found) => pids.extend(found),
                Err(e) => {
                    eprintln!("desk microphone skipped capture device {id} this time: {e}");
                    self.drop_endpoint(&id);
                }
            }
            present.insert(id);
        }
        let gone: Vec<String> = self.endpoints.keys().filter(|id| !present.contains(*id)).cloned().collect();
        gone.iter().for_each(|id| self.drop_endpoint(id));
        let table = if pids.is_empty() { HashMap::new() } else { processes()? };
        let own = std::process::id();
        let ours = [own, table.get(&own).map_or(0, |p| p.parent)];
        let mut apps: Vec<InputApp> = pids.into_iter().filter(|pid| *pid != 0).filter_map(|pid| attribute(pid, &table, &ours)).collect();
        apps.sort();
        apps.dedup();
        Ok(apps)
    }

    fn capturing(&mut self, id: &str, device: &IMMDevice) -> WinResult<Vec<u32>> {
        let endpoint = match self.endpoints.entry(id.to_string()) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => {
                let manager: IAudioSessionManager2 = unsafe { device.Activate(CLSCTX_ALL, None) }?;
                unsafe { manager.RegisterSessionNotification(&self.created) }?;
                entry.insert(Endpoint { manager, sessions: HashMap::new() })
            }
        };
        let sessions = unsafe { endpoint.manager.GetSessionEnumerator() }?;
        let mut seen = HashSet::new();
        let mut apps = Vec::new();
        for i in 0..unsafe { sessions.GetCount() }? {
            match session(unsafe { sessions.GetSession(i) }, &mut endpoint.sessions, &self.events) {
                Ok((key, app)) => {
                    seen.insert(key);
                    apps.extend(app);
                }
                Err(e) => eprintln!("desk microphone skipped an audio session on {id} this time: {e}"),
            }
        }
        endpoint.sessions.retain(|key, session| {
            seen.contains(key) || {
                let _ = unsafe { session.UnregisterAudioSessionNotification(&self.events) };
                false
            }
        });
        Ok(apps)
    }

    fn drop_endpoint(&mut self, id: &str) {
        if let Some(endpoint) = self.endpoints.remove(id) {
            for session in endpoint.sessions.values() {
                let _ = unsafe { session.UnregisterAudioSessionNotification(&self.events) };
            }
            let _ = unsafe { endpoint.manager.UnregisterSessionNotification(&self.created) };
        }
    }
}

impl Drop for Watcher {
    fn drop(&mut self) {
        let ids: Vec<String> = self.endpoints.keys().cloned().collect();
        ids.iter().for_each(|id| self.drop_endpoint(id));
        let _ = unsafe { self.devices.UnregisterEndpointNotificationCallback(&self.client) };
    }
}

pub fn watch() -> Result<(), String> {
    let wasapi = |e: windows::core::Error| format!("Windows audio sessions are unavailable: {e}");
    unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.ok().map_err(wasapi)?;
    let (tx, rx) = channel();
    let mut watcher = Watcher::new(tx).map_err(wasapi)?;
    crate::report(|| watcher.scan().map_err(wasapi), rx)
}
