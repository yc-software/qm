#[cfg(any(target_os = "macos", windows, test))]
mod activity;
mod cancellation;
#[cfg(any(target_os = "macos", windows))]
mod drive;
#[cfg(target_os = "macos")]
mod focus;
#[cfg(any(target_os = "macos", test))]
mod focus_protocol;
#[cfg(any(target_os = "macos", windows, test))]
mod geometry;
#[cfg(target_os = "macos")]
mod intervention;
#[cfg(any(target_os = "macos", windows, test))]
mod keys;
#[cfg(any(target_os = "macos", windows, test))]
mod menu;
#[cfg(any(target_os = "macos", windows, test))]
mod outcome;
mod protocol;
mod text;
#[cfg(any(target_os = "macos", windows, test))]
mod tree;
#[cfg(any(target_os = "macos", windows, test))]
mod walk;

#[cfg(target_os = "macos")]
mod capture;
#[cfg(any(target_os = "macos", windows))]
mod pasteboard;
mod whisper;

#[cfg(target_os = "macos")]
mod mac;
#[cfg(target_os = "macos")]
use mac as platform;
#[cfg(target_os = "macos")]
mod microphone;
#[cfg(windows)]
#[path = "microphone_windows.rs"]
mod microphone;
#[cfg(not(any(target_os = "macos", windows)))]
mod microphone {
    pub fn watch() -> Result<(), String> {
        Err("desk microphone needs macOS 14.2 or later".into())
    }
}

#[cfg(windows)]
mod win;
#[cfg(windows)]
use win as platform;

#[cfg(not(any(target_os = "macos", windows)))]
mod platform {
    use crate::protocol::{Command, ErrorCode, Failure, Point, Reply};
    #[derive(Default)]
    pub struct Desk(());
    impl Desk {
        pub fn handle(&mut self, _: Command, _: &mut dyn FnMut(u32, Point) -> Result<(), Failure>) -> Reply {
            Reply::Error(Failure::new(ErrorCode::UnsupportedPlatform, "desk only drives macOS and Windows"))
        }
    }
}

use base64::Engine;
use protocol::*;
use std::io::{BufRead, Write};

const USAGE: &str = "usage:
  desk permissions [--prompt]
  desk apps
  desk windows <app>
  desk menus <app>
  desk press-menu <app> <menu> <item>...
  desk observe <app> [--png out.png]
  desk act <app> '<actions json>' [--png out.png]
  desk serve            JSON lines on stdin/stdout (see PROTOCOL.md)
  desk run -- <program> [arguments]  Windows: run a program that ends when desk ends
  desk microphone       one JSON line whenever the apps using audio input change
  desk whisper <model> <vad model>  transcribe the speech in JSON lines of 16 kHz PCM on stdin to JSON lines of text";

fn main() {
    if let Err(e) = run(&std::env::args().skip(1).collect::<Vec<_>>()) {
        eprintln!("{e}");
        std::process::exit(1);
    }
}

fn run(args: &[String]) -> Result<(), String> {
    cancellation::install()?;
    let mut desk = platform::Desk::default();
    let arg = |i: usize| args.get(i).cloned().ok_or_else(|| USAGE.to_string());
    let png = args.iter().position(|a| a == "--png").and_then(|i| args.get(i + 1).cloned());
    let cmd = match args.first().map(String::as_str) {
        Some("serve") => return serve(&mut desk),
        Some("microphone") => return microphone::watch(),
        Some("whisper") => return whisper::serve(&arg(1)?, &arg(2)?),
        #[cfg(windows)]
        Some("run") => return platform::run(args.get(2..).filter(|_| args.get(1).is_some_and(|a| a == "--")).ok_or(USAGE)?),
        Some("permissions") => Command::Permissions { prompt: args.iter().any(|a| a == "--prompt") },
        Some("apps") => Command::Apps,
        Some("windows") => Command::Windows { app: arg(1)? },
        Some("menus") => Command::MenuBar { app: arg(1)? },
        Some("press-menu") => Command::PressMenu { app: arg(1)?, path: args.iter().skip(2).cloned().collect() },
        Some("observe") => Command::Observe { app: arg(1)?, screenshot: png.is_some(), diff: false, tree: true, window: None },
        Some("act") => Command::Act {
            app: arg(1)?,
            actions: serde_json::from_str(&arg(2)?).map_err(|e| format!("bad actions json: {e}"))?,
            observe: true,
            screenshot: png.is_some(),
            pace: false,
            diff: false,
            window: None,
            expect: None,
        },
        _ => return Err(USAGE.into()),
    };
    if let Command::Act { app, .. } = &cmd {
        if let Reply::Error(error) =
            desk.handle(Command::Observe { app: app.clone(), screenshot: false, diff: false, tree: true, window: None }, &mut |_, _| Ok(()))
        {
            return print(Reply::Error(error), None);
        }
    }
    print(desk.handle(cmd, &mut |_, _| Ok(())), png.as_deref())
}

fn show(o: &Observation, png: Option<&str>) -> Result<(), String> {
    let cut = if o.truncated { " (truncated)" } else { "" };
    let f = o.frame;
    println!("{} \"{}\" pid {} @{:.0},{:.0} {:.0}x{:.0}, {} elements{cut}", o.app, o.window, o.pid, f.x, f.y, f.w, f.h, o.elements);
    print!("{}", o.tree);
    if let Some(error) = &o.screenshot_error {
        println!("screenshot unavailable: {error}");
    }
    if let (Some(s), Some(path)) = (&o.screenshot, png) {
        let bytes = base64::engine::general_purpose::STANDARD.decode(&s.png_base64).map_err(|e| e.to_string())?;
        std::fs::write(path, bytes).map_err(|e| e.to_string())?;
        println!("screenshot {}x{} ({} px per point) -> {path}", s.width, s.height, s.pixels_per_point);
    }
    Ok(())
}

fn show_menu(items: &[MenuItem], depth: usize) {
    for m in items {
        let shortcut = m.shortcut.as_deref().map(|s| format!("  {s}")).unwrap_or_default();
        let tags = [(!m.enabled).then_some("disabled"), m.checked.then_some("checked")].into_iter().flatten().collect::<Vec<_>>();
        let tags = if tags.is_empty() { String::new() } else { format!(" [{}]", tags.join(", ")) };
        println!("{}{}{shortcut}{tags}", "  ".repeat(depth), m.title);
        show_menu(&m.items, depth + 1);
    }
}

fn print(reply: Reply, png: Option<&str>) -> Result<(), String> {
    match &reply {
        Reply::Observation(o) => show(o, png),
        Reply::Acted { completed, failure, observation, observation_failure, outcome } => {
            println!("completed {completed} action(s)");
            if let Some(o) = outcome {
                println!("outcome {:?}: {}", o.status, o.detail);
            }
            if let Some(f) = failure {
                println!("action {} failed: {:?}: {}", f.action.unwrap_or(0), f.code, f.message);
            }
            if let Some(f) = observation_failure {
                println!("observation failed after actions: {:?}: {}", f.code, f.message);
            }
            observation.as_ref().map_or(Ok(()), |o| show(o, png))
        }
        Reply::Apps { apps } => {
            for a in apps {
                let active = if a.active { " (active)" } else { "" };
                println!("{:<28} {:<40} pid {:<6}{active}", a.name, a.bundle_id.as_deref().unwrap_or("-"), a.pid);
            }
            Ok(())
        }
        Reply::Windows { windows } => {
            for w in windows {
                let f = w.frame.map(|f| format!("{:.0}x{:.0}", f.w, f.h)).unwrap_or_else(|| "-".into());
                println!("{:<10} {:<24} {:<40} {f}", w.id, w.subrole.as_deref().unwrap_or(&w.role), w.title);
            }
            Ok(())
        }
        Reply::MenuBar { menus } => {
            show_menu(menus, 0);
            Ok(())
        }
        Reply::MenuPressed { path } => {
            println!("pressed {}", path.join(" → "));
            Ok(())
        }
        Reply::Permissions { .. } => serde_json::to_string_pretty(&reply).map(|s| println!("{s}")).map_err(|e| e.to_string()),
        Reply::Error(f) => Err(format!("{:?}: {}", f.code, f.message)),
        Reply::Pointer { .. } => Ok(()),
    }
}

#[cfg(any(target_os = "macos", windows))]
fn report(mut scan: impl FnMut() -> Result<Vec<InputApp>, String>, wakes: std::sync::mpsc::Receiver<()>) -> Result<(), String> {
    let mut last = None;
    let mut out = std::io::stdout().lock();
    while !cancellation::cancelled() {
        let apps = scan()?;
        if last.as_ref() != Some(&apps) {
            let line = serde_json::to_string(&MicrophoneLine { apps: &apps }).map_err(|e| e.to_string())?;
            writeln!(out, "{line}").and_then(|_| out.flush()).map_err(|e| e.to_string())?;
            last = Some(apps);
        }
        loop {
            match wakes.recv_timeout(std::time::Duration::from_millis(100)) {
                Ok(()) => break,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) if !cancellation::cancelled() => {}
                Err(_) => return Ok(()),
            }
        }
        wakes.try_iter().for_each(drop);
    }
    Ok(())
}

struct InputLines(std::sync::mpsc::Receiver<std::io::Result<String>>);

impl InputLines {
    fn new() -> Self {
        let (sender, receiver) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for line in std::io::stdin().lock().lines() {
                if sender.send(line).is_err() {
                    return;
                }
            }
            cancellation::cancel();
        });
        Self(receiver)
    }
}

impl Iterator for InputLines {
    type Item = std::io::Result<String>;

    fn next(&mut self) -> Option<Self::Item> {
        loop {
            match self.0.recv_timeout(std::time::Duration::from_millis(20)) {
                Ok(line) => return Some(line),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) if !cancellation::cancelled() => {}
                Err(_) => return None,
            }
        }
    }
}

fn serve(desk: &mut platform::Desk) -> Result<(), String> {
    let mut out = std::io::stdout().lock();
    let mut lines = InputLines::new();
    while let Some(line) = lines.next() {
        let line = line.map_err(|e| e.to_string())?;
        if line.trim().is_empty() {
            continue;
        }
        let resp = match serde_json::from_str::<Request>(&line) {
            Ok(r) => {
                let id = r.id;
                let reply = desk.handle(r.cmd, &mut |action, point| {
                    send(&mut out, &Response { id, reply: Reply::Pointer { action, point } })
                        .map_err(|e| Failure::new(ErrorCode::ActionFailed, e))?;
                    arrived(&mut lines, id)
                });
                Response { id, reply }
            }
            Err(e) => Response { id: 0, reply: Reply::Error(Failure::new(ErrorCode::BadRequest, e.to_string())) },
        };
        send(&mut out, &resp)?;
    }
    Ok(())
}

fn send(out: &mut impl Write, resp: &Response) -> Result<(), String> {
    let s = serde_json::to_string(resp).map_err(|e| e.to_string())?.replace('\u{2028}', "\\u2028").replace('\u{2029}', "\\u2029");
    writeln!(out, "{s}").and_then(|_| out.flush()).map_err(|e| e.to_string())
}

fn arrived(lines: &mut impl Iterator<Item = std::io::Result<String>>, id: u64) -> Result<(), Failure> {
    let line = lines.next().and_then(Result::ok).unwrap_or_default();
    match serde_json::from_str::<Request>(&line) {
        Ok(Request { id: got, cmd: Command::Arrived }) if got == id => Ok(()),
        _ => Err(Failure::new(ErrorCode::BadRequest, format!("expected arrived for request {id}"))),
    }
}
