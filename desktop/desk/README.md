# desk

A small Rust program that lets an agent see and drive Mac apps: list running apps, read a window's accessibility tree as numbered elements (plus an optional screenshot), and run batches of clicks, typing, keys, scrolls and drags. It speaks JSON lines on stdio; see `PROTOCOL.md`. It copies the _shape_ of Codex's Computer Use: AX tree first, indexed targets, events posted to the target pid. No Codex code or prompt text is used.

The QM desktop app bundles the release binary at `QM.app/Contents/Resources/desk` and spawns `desk serve` on first use, so macOS attributes Accessibility and Screen Recording to QM. `npm run package` in `desktop/` builds it with Cargo first.

**Status:** exercised in the signed macOS desktop trial for permission setup, app observation, and Calculator interaction.

## Build and try it alone

```sh
cargo build --release
./target/release/desk permissions --prompt
open -a Calculator
./target/release/desk apps
./target/release/desk observe Calculator --png /tmp/calc.png
./target/release/desk act Calculator '[{"type":"click","target":{"index":12}}]'
```

`desk microphone` runs until stopped and prints `{"type":"microphone","apps":[{"bundle_id":"us.zoom.xos","pid":123}]}` whenever the set of processes using audio input changes. It reads CoreAudio process objects, which need macOS 14.2 or later. On Windows it lists the process of each active WASAPI capture session on any active recording device, `bundle_id` being the lowercase executable name (`"zoom.exe"`), and rescans whenever a device or session notification arrives. A session held by a WebView2 host (`msedgewebview2.exe`) is reported as its nearest ancestor that is not one, climbing only to parents started before their child; a session that leads to desk or the process that started desk is left out.

`desk whisper <model> <vad model>` loads a whisper.cpp model (on the GPU through Metal on macOS) and answers each stdin line `{"pcm":"<base64 16 kHz mono f32le>","prompt":"…"}` with `{"text":"…"}`, or `{"error":"…"}` when that segment cannot be transcribed. The Silero voice activity model passes only the stretches with speech to Whisper, so silence and music come back as empty text instead of invented lines. Building it needs CMake. whisper.cpp refuses MSVC on Windows on Arm, so build there with `CMAKE_GENERATOR=Ninja`, `CC=clang-cl` and `CXX=clang-cl`, as `.github/workflows/desk-native.yml` does.

`desk run -- <program> [arguments]` (Windows only) runs the program without a console window inside a job object that kills every process it started if desk is killed first. It relays the program's output and, once the program has exited and every process holding that output has exited or closed it, exits with the program's status. Processes still running that do not hold the output are let go. The desktop app's `computer.run` uses it so a deadline or reset stops the whole tree, as killing the process group does on macOS.

Run alone, macOS grants permissions to the terminal that launches desk, so switch your terminal on under System Settings > Privacy & Security > Accessibility and Screen Recording, then restart it.

App listing shows regular Mac apps. Explicit names, bundle IDs, and full application paths can also target accessory apps with an accessible, visible window. Background-only processes are excluded; observation and control remain subject to macOS permissions and app support.

## Platform considerations

- **Background input is experimental.** Desk sends target-only synthetic activation and input without raising the app, but some apps may ignore it. Human activity in other apps and foreground changes do not stop input; using the target app delays its next action until quiet, then requires another observation. `{"type":"raise"}` is an explicit foreground action. Live Mac verification is still required.
- **Screenshots.** On macOS 14+ they use ScreenCaptureKit's `SCScreenshotManager`. The app's own menus, popovers and sheets in front of the target window are composited in, and the image grows to include any part outside the window, across displays if needed; `frame` says which screen area it covers. macOS 12.3–13 uses `CGWindowListCreateImage` for the main window only; menu/panel composition requires macOS 14+. desk links ScreenCaptureKit, so it needs macOS 12.3 or later. `pixels_per_point` still needs checking on a Retina screen.
- **`_AXUIElementGetWindow`** (private, widely used) maps the AX window to a window id for capture and event targeting.
- **Clipboard.** `paste` replaces the general pasteboard, presses Cmd+V and restores the previous contents only once the focused field visibly contains the pasted text. When it cannot confirm that (canvas or terminal views without readable text, password fields, slow apps), it leaves the pasted text on the clipboard and says so, rather than risk the app pasting the user's clipboard. Clipboard data is available before Cmd+V is sent, so the receiving app does not need a callback from desk to read it.
- **Keyboard layout.** `type_text` reads the current layout with `TISCopyCurrentKeyboardLayoutInputSource` and `UCKeyTranslate` on desk's main thread (TIS calls are main-thread only on recent macOS).
- **Accessibility enablement.** On first observation, desk requests `AXManualAccessibility` and uses `AXEnhancedUserInterface` only if an empty web area still needs it. Prior settings are restored on normal exit.
- **Speed.** Element attributes are read in batches. Actions and settability are cached until that app posts an accessibility notification; frames, values and children are always read fresh. Offscreen pruning and a 6,000-element read cap bound each walk.
- **Universal binary:** `cargo build --release --target aarch64-apple-darwin --target x86_64-apple-darwin`, then `lipo`.

### Windows

Build with `cargo build --release --target x86_64-pc-windows-msvc` (or `aarch64-pc-windows-msvc`). The same commands and protocol apply; elements come from UI Automation and keep the macOS role and action names.

- **Identity.** `bundle_id` is the lowercase executable file name (`calculatorapp.exe`) and `name` is its version-resource `FileDescription`. Frames are physical pixels and `pixels_per_point` is 1.
- **Foreground input.** Windows delivers synthetic pointer and keyboard input only to the foreground window, so clicks by coordinate, typing, keys, paste, scrolling by wheel and drags bring the target window forward and move the real cursor, then put the previous foreground window back unless the person typed or clicked meanwhile, and the cursor back unless they moved it. Presses through UI Automation patterns (Invoke, Toggle, Value, ExpandCollapse, SelectionItem, Scroll) do not take focus. `{"type":"raise"}` leaves the target in front. Chords name the Windows key `win`; `cmd` and `command` are refused, since Windows shortcuts use `ctrl`.
- **Typing.** `type_text` presses the keys of the current keyboard layout, except for characters whose key depends on Caps Lock (letters on most layouts), which it sends as Unicode characters, so the result does not depend on Caps Lock and desk never changes it.
- **Permissions.** No grant is needed, so `permissions` reports everything as allowed. Windows blocks input into, and some UI Automation reads from, apps running as administrator when desk is not; run desk at the same integrity level as the apps it drives.
- **Screenshots** use `PrintWindow` with full-content rendering. Some GPU-composited windows can come back blank.
- **Clipboard.** `paste` saves the clipboard's formats, writes plain text (and CF_HTML for HTML), marks the write as excluded from clipboard history and cloud sync, presses Ctrl+V and restores the previous contents under the same confirmation rule as macOS.
