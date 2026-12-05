# QM desktop

An Electron client for an existing QM web deployment. The welcome screen connects to your workspace; the app then runs the same web UI with its own persistent session.

```sh
cd desktop
npm ci
npm start
```

Enter your QM web URL on first launch. HTTPS is required except for localhost development. Change instances with **QM → Change Instance…** (`Cmd+,` on macOS). You can also set `QM_DESKTOP_URL` when starting the app.

```sh
QM_DESKTOP_URL=http://localhost:3000 npm start
npm run package
```

Packaging writes a native app for the current platform into `desktop/dist/`, registering the `qm-desktop` URL scheme. Use the packaged app for browser sign-in. The macOS build is an unsigned local prototype, without automatic updates in development. It connects to a running server; it does not bundle the QM backend or provide offline agent execution.

## Browser sign-in

When sign-in is needed, the app opens `/auth/desktop` in your default browser. Sign in there as usual. If the browser was already signed in, confirm your account and choose **Open QM**. The browser returns a two-minute, single-use code bound to the app's proof key and random state. The app redeems it over the instance connection and stores the session in its isolated persistent cookie partition. Closing the app or starting another connection cancels unfinished sign-in requests; it does not sign out sessions whose cookie exchange already completed. The portal must include the desktop sign-in routes; older deployments need an update.

The portal preserves the browser session's identity, original authentication time, and expiration. Redemption uses the existing durable core claim store to prevent replay across portal instances and deployments. The desktop proof key exists only for the disposable, in-progress sign-in attempt and is never sent to the browser. Passwords and identity-provider cookies stay in your browser.

On macOS, the window controls sit inside the sidebar header. With a single session open, drag its title bar to move the window; tab dragging remains available in multi-pane layouts. Hold Command to reveal shortcuts for the first nine sessions in expanded sidebar groups, then press 1–9 to switch. Windows and Linux use Control. Collapsed groups and a hidden sidebar are excluded.

Remote content is sandboxed with no Node.js access. An isolated desktop preload adds window styling and session shortcuts with one sender-validated operation for opening a same-instance setup page in the browser. Off-origin links open in your browser. The instance may show notifications; microphone and camera permissions are disabled in this prototype.

The welcome screen uses _Becalmed off Halfway Rock_ (Fitz Henry Lane, 1860), sourced from [Ève Bouffard’s QM brand board](https://www.evebouffard.com/qm-brand). [National Gallery of Art collection record](https://www.nga.gov/artworks/76213-becalmed-halfway-rock). The painting is in the public domain, and the National Gallery of Art releases its image as CC0. The server-rendered sign-in and portal pages show the same scene.

## Connection setup and previews

Slack installation and personal app authorization start in your browser before QM creates the connection attempt. Finish setup there, then return to the desktop app; it refreshes connection status on focus. Settings contains both personal Slack linking and the app picker. This keeps provider callbacks, installation POSTs, cookies, and tab-local authorization state in one browser.

Same-instance links opened in a new tab use a separate sandboxed window sharing the instance session. External links open in the browser. View → Back and Forward navigate the focused window. Closing the main window closes its previews.

## Computer use

On macOS the app can see and drive running Mac apps through [`desk`](desk/README.md), a Rust helper bundled at `QM.app/Contents/Resources/desk`. `npm run package` builds it with Cargo first, so install Rust (`rustup`) on the packaging Mac. Because QM launches it, grant **QM** Accessibility, Input Monitoring (for focus protection) and Screen Recording (for screenshots) in System Settings > Privacy & Security, then relaunch QM. In development, `npm start` uses `desk/target/release/desk`; override with `QM_DESK_BIN`.

Closing the QM window on macOS hides it rather than closing the app, so QM keeps answering computer-use requests from chats sent in a browser or another app until you quit it.

The workspace preload exposes `window.qmDesktop.computer.call`. The `desktop` tool accepts JavaScript with top-level await and preserves bindings within the initiating turn. A hidden, sandboxed Electron renderer evaluates code without Node.js or network access and forwards computer API requests to `desk serve` one at a time (see `desk/PROTOCOL.md`). Each request uses the originating turn's owner and absolute call deadline. The same sender check as browser handoff applies. All installed apps are available subject to macOS permissions.

The first call returns API documentation. Start with `var app = await computer.getApp("Calculator")`, then use `app.getAXState()`, `app.click(id)`, or `app.getScreenshot()` in later calls. Accessibility observations default to changes since the previous state; `{disableDiffing: true}` returns the full tree. Await every operation; background callbacks persist within the turn and should not schedule computer actions. Reset, cancellation, and timeout destroy JavaScript state. Results contain at most four resized JPEG screenshots within an 800 KB base64 budget.

Before each click, scroll or drag, a transparent click-through overlay flies an agent cursor to the target point and desk waits for it to land. Set `QM_DESK_CURSOR=0` to skip the overlay.

## Meeting recording

The workspace preload exposes `window.qmDesktop.meetings` with `start()` (resolves `{ path }` once the meeting exists), `stop()`, `state()` and `onState(callback)`, where the state is `{ recording: false }` or `{ recording: true, startedAt, stopping, path? }`; these use the same sender check as browser handoff.

When the instance enables meetings (`GET /api/meetings` returns `enabled: true`), QM adds File → Start Recording and the meeting page's start button works. Otherwise none of this appears. While recording, a small pill floats at the bottom of the screen on every Space with the elapsed time, a level meter, the latest transcribed line or current problem, and a stop button; clicking it opens the meeting's notes. A recording captures two tracks in a hidden, sandboxed local page: your microphone (with echo cancellation) and your computer's audio. Each track is cut into 10–30 second segments at pauses; segments without sound are dropped and the rest are transcribed in order into a private meeting chat, created when the recording starts, where the instance writes notes. No audio is kept on disk.

**Transcribe on This Mac**, the default, runs Whisper inside `desk whisper` and sends only text, so no audio leaves the Mac. Choosing it downloads whisper.cpp's `ggml-large-v3-turbo-q5_0.bin` (574 MB) and the Silero voice activity model `ggml-silero-v5.1.2.bin` (885 KB) once into the app's data folder, checks each download's SHA-256, and downloads a saved model again if its size is wrong; the pill shows the download's progress or problem, and segments wait for the model rather than going anywhere else. Each segment is decoded to 16 kHz audio in the recording page and transcribed with the instance's transcription prompt (the meeting brief and recent lines) as context; only the stretches the voice activity model hears as speech reach Whisper, so silence and music add no lines. **Transcribe with OpenAI** uploads the audio segments instead, and the instance transcribes them with its OpenAI key.

On macOS 14.2 or later, `desk microphone` reports which apps are using audio input. When a meeting app (Zoom, Microsoft Teams, FaceTime, Webex, Slack, Discord, WhatsApp, or a browser) starts using the microphone, the pill appears as a prompt naming the call, or the calendar event under way, with a Take notes button and a dismiss button; it goes away when the call ends or after five minutes, and QM never records until you take notes. A minute before a calendar event with other people or a video link starts, the same prompt appears with the event's title (QM checks `GET /api/meeting-calendar` once a minute while meetings are on), and stays until five minutes after the start; each event prompts once. With **Record Meetings Automatically** checked in the File menu, Zoom, Microsoft Teams, FaceTime and Webex calls start recording right away instead; the others, which also use the microphone for voice notes, dictation and search, still only prompt. A recording started this way stops 20 seconds after no meeting app is using the microphone. Microphone denial, missing computer audio, failing uploads, and the model download show in the pill and as notifications; meeting detection problems show as a notification. Uploads that hit a network error or a timeout, rate limit or temporary server error retry until they succeed or QM quits. If the instance cannot use a segment, QM skips it, carries on, and shows the reason; if it refuses the recording itself (signed out, meetings turned off, or an unknown meeting), the recording stops and the notification gives every reason. Automatic updates wait for a recording to finish, and quitting uploads what was recorded first and ends the meeting. While recording, QM checks in with the instance every 30 seconds; the meeting page shows Recording only while those check-ins arrive, shows the meeting as interrupted once they stop, and the instance ends a meeting that has not checked in for ten minutes the next time its owner opens it. If the instance has already ended the meeting, the recording stops. If QM is killed or crashes mid-recording, it ends that meeting the next time it starts, at the time of its last check-in, so the meeting page shows it as finished with the transcript it got.

macOS asks for Microphone and System Audio Recording permission on the first recording. `npm run test:meetings` exercises detection, recording, uploads, local transcription, the summary hand-off, and quitting against a local stub server with fake media devices.

## Mac release

`npm run package` builds the unsigned local app. For a signed and notarized build, install a Developer ID Application certificate in the Mac keychain and sign in to that team in Xcode Settings → Accounts. Then run:

```sh
QM_MAC_SIGN_IDENTITY="Developer ID Application: Your Organization (TEAMID)" npm run package:release
```

The release command signs the app, submits an archive using the signed-in Xcode account, waits for notarization, and verifies the stapled ticket and Gatekeeper assessment. It produces the notarized ZIP, SHA256SUMS.txt, and RELEASES.json in desktop/dist. Credentials and certificates stay outside this repository. Builds target the current machine's architecture.

Packaged Apple Silicon builds check the desktop-only feed on startup and every five minutes. Updates download in the background and restart QM automatically without a confirmation dialog. Restart waits while a composer has a pending submission, file processing, staged attachments, or an open paste editor. Older servers without the update-readiness handshake defer automatic restarts until their web UI is upgraded. Open non-web previews, such as PDFs, also defer restart until closed. Interaction pauses briefly while the app saves restart state. Before restarting, QM flushes saved text drafts and pane layout, saves the current instance page, and flushes its persistent browser session. Server-side agent work continues during restart. QM → Check for Updates triggers an immediate check. Development, Intel, Windows, and Linux builds do not use this Mac feed. Versions 0.1.0 and 0.1.1 require one manual upgrade to receive the updater.

Publish the verified ZIP and checksum as desktop-v<VERSION>, then upload RELEASES.json to the dedicated desktop-updates GitHub release using gh release upload desktop-updates desktop/dist/RELEASES.json --clobber --repo yc-software/qm. Update the feed only after the versioned download is published and verified. The feed uses Squirrel.Mac's static JSON format and points to the immutable versioned ZIP; backend and dependency releases never enter it.

`npm run test:electron` exercises actual Electron preview windows, POST popups, session sharing, sandboxing, and browser handoff against a temporary local server.

New chats started in desktop have a stable `desktop` tool. Send a request such as “Use Calculator to compute 17 × 23.” Only human-initiated turns submitted from the desktop app can execute it. Automatic openers, background automation, delegated turns, and retries cannot use computer access. The app must stay open and connected for that turn; switching chats is fine. Continuing the chat in a browser retains the tool definition but returns an unavailable result if it is called. Existing browser-created chats do not gain computer access: start a new desktop chat. Chats from the earlier computer-use trial retain their old tool schema and must also be replaced with a new chat.

Computer requests are bound to the submitting desktop turn. Calls run one at a time; when a different turn calls, it takes over and starts with fresh JavaScript state. A closed window, disconnected stream, stopped run, or helper deadline cancels native execution; reconnecting does not replay actions. After an interrupted action, observe the app before retrying because it may have partially completed. Screenshots return as image content, without base64 duplicated in model-visible text.

### Shell commands

`computer.run(command, {cwd, timeoutMs})` runs a command on the Mac without opening Terminal and returns `{exitCode, signal, timedOut, stdout, stderr}`. The main process starts the person's login shell (`-lc`) under `sandbox-exec` with `shell.sb`, a deny-by-default profile adapted from Codex's read-only Seatbelt policy: it can read files, list processes, query Spotlight and run programs, but cannot write outside the temporary folder, reach the network, send Apple Events, launch apps or use the clipboard. Setuid tools such as `ps` and `top`, and `log show`, refuse to run. The environment is rebuilt from the account (`HOME`, `USER`, `SHELL`, `TMPDIR`, `LANG`, a system `PATH`) so the app's own variables never reach the command; the login shell restores the person's `PATH`. Each command runs in its own process group, which is killed after `timeoutMs` or a second before the call's deadline, whichever comes first, on reset, or when the turn ends. Stdout and stderr each keep their first and last 25,000 characters, so both fit the runtime's 100,000-character result text. Commands share the turn binding and permission checks of other computer calls. See [`adrs/desktop-shell.md`](../adrs/desktop-shell.md) for the planned move to interactive sessions with approvals.

### Guided computer access

On macOS, missing computer permissions open a local setup window before the workspace.
It checks Accessibility, Screen Recording and Input Monitoring automatically, opens their System Settings
panes, and provides the installed app as a draggable icon with a Finder fallback.
Choose **Enable computer access** to request the native prompts, then enable this app
in all three settings lists. **Continue to workspace** becomes available when all checks
pass and restarts the native helper to pick up the grants. **Not now** skips setup;
**QM → Computer Access…** reopens it. A permission failure during a task reopens setup
and reports the failure without replaying the action.

For local macOS builds, set `QM_MAC_SIGN_IDENTITY` to a consistent signing certificate
to keep the application identity stable across updates. Ad-hoc builds can leave stale
macOS permission entries: remove the old entry, add the current app, and enable it again.

## Windows

QM runs on Windows 10 and 11, x64 and arm64. Install Node.js and Rust (`rustup`, with the MSVC build tools), then `npm ci` and `npm start` as above; development uses `desk\target\release\desk.exe` (build it with `cargo build --release --manifest-path desk/Cargo.toml`, or set `QM_DESK_BIN`). The window keeps the macOS layout: a 48-pixel title strip you can drag (with a single pane on a wide window, the 56-pixel sidebar and pane headers take its place), the Windows caption buttons at its right in the colors of whatever sits beneath them, and a menu button at its left that opens the QM, File, Edit, View and Window menus; their shortcuts use Control. Closing the last window quits QM, so computer use and meeting detection stop until you open it again.

Browser sign-in works the same way. The installed app registers the `qm-desktop` scheme against its stable launcher, and the browser's callback reaches the running app through the single-instance handoff; `npm start` registers the development Electron with the app folder for the same flow.

Computer use needs no permission grants: Windows has no per-app consent for UI Automation, synthetic input or screen capture, so the setup window never appears. Two things differ from macOS:

- **Administrator apps.** Windows keeps apps without administrator rights from observing or driving apps that run as administrator (User Interface Privilege Isolation). Observing or acting on an app running as administrator fails with a message naming that app, unless QM also runs as administrator.
- **Foreground input.** Windows delivers synthetic clicks and keystrokes only to the foreground window, so real clicks and typing bring the target window in front of whatever the person is doing. Accessibility actions such as pressing a button by id do not.

`computer.run` runs `powershell.exe -NoLogo -NoProfile -NonInteractive -Command` in the home folder (or `cwd`) with the person's normal, non-administrator rights. It is **not sandboxed**: unlike the macOS read-only profile, a command can change files and settings, start apps, use the clipboard and reach the network, and the runtime documentation tells the agent to ask before changing anything it was not asked to. The command gets the person's environment without the app's own `QM_`, `ELECTRON_` and `CHROME_` variables or `NODE_OPTIONS`. Output capture and deadlines are the same: the command runs under `desk run`, so a timeout or reset kills every process it started, while processes still running after it ends normally keep running, as on macOS.

Meetings work as on macOS, with the menu item **Transcribe on This PC**. `desk microphone` reports which processes hold an active audio capture session, by executable name: `zoom.exe`, `ms-teams.exe`, its calling process `ms-teams_modulehost.exe` or `teams.exe`, Webex (`webex.exe`, `ciscocollabhost.exe`, `atmgr.exe`), `slack.exe`, `discord.exe`, WhatsApp, and the Chrome, Edge, Brave, Arc, Opera, Vivaldi and Firefox browsers. Windows asks for no permission per app, but microphone access for desktop apps must be on in Settings > Privacy & security > Microphone; when it is off, the pill and notification say where to turn it on. Computer audio is captured through Windows loopback.

### Windows release and updates

`npm run package` on Windows builds `desk.exe` with Cargo, bundles it at `resources\desk.exe`, and writes the unpacked app to `desktop\dist\QM-win32-<arch>\`. `npm run package:release` also builds an unsigned Squirrel.Windows installer with `electron-winstaller` into `desktop\dist\win32-<arch>\`: `QM-Setup-<arch>.exe`, `QM-<VERSION>-full.nupkg`, `RELEASES` and `SHA256SUMS.txt`. Run it once on an x64 machine and once on an arm64 machine. The installer is not code-signed, so SmartScreen warns on first download until a certificate is added. Squirrel installs per user under `%LOCALAPPDATA%\QM`, creates Start menu and desktop shortcuts, and removes them and the URL scheme on uninstall.

Packaged Windows builds check their architecture's feed on startup and every five minutes, then restart automatically with the same readiness handshake as macOS. Each architecture has its own feed release, because Squirrel's `RELEASES` file names packages without an architecture:

- `https://github.com/yc-software/qm/releases/download/desktop-updates-win32-x64/RELEASES`
- `https://github.com/yc-software/qm/releases/download/desktop-updates-win32-arm64/RELEASES`

To publish version `<VERSION>` for each architecture `<arch>`:

```sh
gh release upload desktop-v<VERSION> desktop/dist/win32-<arch>/QM-Setup-<arch>.exe --repo yc-software/qm
gh release upload desktop-updates-win32-<arch> desktop/dist/win32-<arch>/QM-<VERSION>-full.nupkg --repo yc-software/qm
gh release upload desktop-updates-win32-<arch> desktop/dist/win32-<arch>/RELEASES --clobber --repo yc-software/qm
```

Upload the package before `RELEASES`, and only after the versioned installer is published and its checksum verified against `SHA256SUMS.txt`. Append the Windows lines of `SHA256SUMS.txt` to the version's checksum file. Keep earlier packages in the feed release so clients that are mid-download finish; the macOS `desktop-updates` feed is untouched. Create each feed release once with `gh release create desktop-updates-win32-<arch> --title "Desktop updates (Windows <arch>)" --notes "Squirrel.Windows feed" --prerelease --repo yc-software/qm`.
