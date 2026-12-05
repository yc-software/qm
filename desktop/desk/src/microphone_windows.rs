use crate::cancellation;
use crate::protocol::{InputApp, MicrophoneLine};
use std::collections::hash_map::Entry;
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::time::Duration;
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

fn parents() -> WinResult<HashMap<u32, u32>> {
    let snapshot = unsafe { Owned::new(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)?) };
    let mut entry = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
    let mut parents = HashMap::new();
    let mut next = unsafe { Process32FirstW(*snapshot, &mut entry) };
    loop {
        match next {
            Ok(()) => parents.insert(entry.th32ProcessID, entry.th32ParentProcessID),
            Err(e) if e.code() == ERROR_NO_MORE_FILES.to_hresult() => return Ok(parents),
            Err(e) => return Err(e),
        };
        next = unsafe { Process32NextW(*snapshot, &mut entry) };
    }
}

fn lineage(pid: u32, parents: &HashMap<u32, u32>) -> Vec<u32> {
    let mut chain = vec![pid];
    while let Some(&parent) = chain.last().and_then(|p| parents.get(p)) {
        if parent == 0 || chain.contains(&parent) || !parents.contains_key(&parent) {
            break;
        }
        chain.push(parent);
    }
    chain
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
        let own = std::process::id();
        let parents = if pids.is_empty() { HashMap::new() } else { parents()? };
        let mut apps: Vec<InputApp> = pids
            .into_iter()
            .flat_map(|pid| lineage(pid, &parents))
            .filter(|pid| *pid != 0 && *pid != own)
            .map(|pid| InputApp { bundle_id: crate::win::executable(pid as i32), pid: pid as i32 })
            .collect();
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
    let mut last = None;
    let mut out = std::io::stdout().lock();
    while !cancellation::cancelled() {
        let apps = watcher.scan().map_err(wasapi)?;
        if last.as_ref() != Some(&apps) {
            let line = serde_json::to_string(&MicrophoneLine { apps: &apps }).map_err(|e| e.to_string())?;
            writeln!(out, "{line}").and_then(|_| out.flush()).map_err(|e| e.to_string())?;
            last = Some(apps);
        }
        loop {
            match rx.recv_timeout(Duration::from_millis(100)) {
                Ok(()) => break,
                Err(RecvTimeoutError::Timeout) if !cancellation::cancelled() => {}
                Err(_) => return Ok(()),
            }
        }
        rx.try_iter().for_each(drop);
    }
    Ok(())
}
