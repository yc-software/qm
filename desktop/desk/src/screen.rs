use crate::cancellation;
use crate::mac::Desk;
use crate::protocol::{Command, Reply};
use crate::screen_filter::{content_hash, extract_url, is_excluded};
use base64::Engine;
use core_foundation::runloop::{kCFRunLoopDefaultMode, CFRunLoop};
use serde::Serialize;
use std::io::Write;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const DEFAULT_INTERVAL_MS: u64 = 5_000;
const MIN_INTERVAL_MS: u64 = 1_000;

#[derive(Serialize)]
struct ScreenFrame {
    ts_ms: u64,
    app: String,
    bundle_id: Option<String>,
    window: String,
    url: Option<String>,
    a11y_text: String,
    ocr_text: Option<String>,
    jpeg_path: Option<String>,
    content_hash: String,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn write_snapshot(dir: &str, ts_ms: u64, png_base64: &str) -> Option<String> {
    let bytes = base64::engine::general_purpose::STANDARD.decode(png_base64).ok()?;
    let base = Path::new(dir);
    std::fs::create_dir_all(base).ok()?;
    let target = base.join(format!("{ts_ms}.png"));
    std::fs::write(&target, bytes).ok()?;
    Some(target.to_string_lossy().into_owned())
}

pub fn watch(interval_ms: Option<u64>, snapshots_dir: Option<&str>) -> Result<(), String> {
    let step = Duration::from_millis(interval_ms.unwrap_or(DEFAULT_INTERVAL_MS).max(MIN_INTERVAL_MS));
    let mut desk = Desk::default();
    let mut out = std::io::stdout().lock();
    let mut last_hash = String::new();
    while !cancellation::cancelled() {
        if let Reply::Apps { apps } = desk.handle(Command::Apps, &mut |_, _| Ok(())) {
            if let Some(active) = apps.into_iter().find(|a| a.active) {
                if !is_excluded(&active.name, active.bundle_id.as_deref(), "", &[]) {
                    let cmd = Command::Observe {
                        app: active.bundle_id.clone().unwrap_or_else(|| active.name.clone()),
                        screenshot: snapshots_dir.is_some(),
                        diff: false,
                        tree: true,
                        window: None,
                    };
                    if let Reply::Observation(obs) = desk.handle(cmd, &mut |_, _| Ok(())) {
                        if !is_excluded(&obs.app, obs.bundle_id.as_deref(), &obs.window, &[]) {
                            let hash = content_hash(&obs.app, &obs.window, &obs.tree);
                            if hash != last_hash {
                                let ts_ms = now_ms();
                                let jpeg_path = snapshots_dir
                                    .and_then(|dir| obs.screenshot.as_ref().and_then(|s| write_snapshot(dir, ts_ms, &s.png_base64)));
                                let frame = ScreenFrame {
                                    ts_ms,
                                    app: obs.app,
                                    bundle_id: obs.bundle_id,
                                    url: extract_url(&obs.tree),
                                    window: obs.window,
                                    a11y_text: obs.tree,
                                    ocr_text: None,
                                    jpeg_path,
                                    content_hash: hash.clone(),
                                };
                                let line = serde_json::to_string(&frame)
                                    .map_err(|e| e.to_string())?
                                    .replace('\u{2028}', "\\u2028")
                                    .replace('\u{2029}', "\\u2029");
                                writeln!(out, "{line}").and_then(|_| out.flush()).map_err(|e| e.to_string())?;
                                last_hash = hash;
                            }
                        }
                    }
                }
            }
        }
        let mut slept = Duration::ZERO;
        while slept < step && !cancellation::cancelled() {
            let chunk = Duration::from_millis(100).min(step - slept);
            CFRunLoop::run_in_mode(unsafe { kCFRunLoopDefaultMode }, chunk, false);
            slept += chunk;
        }
    }
    Ok(())
}
