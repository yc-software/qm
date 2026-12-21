# QM desktop

An Electron client for an existing QM web deployment. The welcome screen connects to your workspace; the app then runs the same web UI with its own persistent session.

```sh
cd desktop
npm ci
npm start
```

Live Control uses the same `zod@4.6.7` release as core for action schemas. It was published on 2026-10-12, more than seven days before the desktop pin. When updating it, keep both pins in sync and run `npm install --min-release-age=7 --save-exact` with the chosen version from `desktop/`, which is a separate npm project.

Install from the web app's **Download for Mac** link. It downloads a small **Install QM** disk image. Its installer names the workspace it was downloaded from and waits for **Install**, then downloads the current notarized QM, verifies its checksum and signature, copies it into Applications (or `~/Applications` without admin rights), launches it, then ejects and trashes the disk image. Opening the download link signs you in on the web first if needed, then the download carries a 15-minute, single-use install token. The installer reads the workspace address and token from the downloaded disk image's download record, so QM opens already signed in to that workspace. Without a usable token, QM opens on its sign-in screen for that workspace, where **Continue** finishes sign-in in the browser.

On a deployment with a trusted sign-in provider that lists the person's organizations, a download link may name one with `company=<organization id>` (for example `/api/desktop/download?company=42`). The portal signs in to that organization's workspace: one the person is already a member of, or, with self-serve on, the one the provider says they belong to. Without either, it shows a no-access page and never signs in to another workspace. The install token carries that organization, and QM keeps it as a pending organization until the first successful sign-in: if the token has expired, the browser sign-in that **Continue** starts names the same organization. After that first sign-in QM forgets it, so later sign-ins and workspace changes are not pinned to it.

**QM → Live Control…** on Mac requires the workspace’s OpenAI credential and `web_voice` access, including for text-only use. Choose a single window. OpenAI receives snapshots of that window and its pop-ups, your requests, and audio only if you opt in. Review each proposal before clicking **Run once**. **Hold to scroll** repeats only scrolling. Losing focus pauses work and mutes the microphone. **End** or Escape disconnects. Stopping cannot undo an action already sent.

Ship the core endpoint before the desktop client. `POST /api/voice/control` accepts a JSON `{sdp}` offer and returns a `201` JSON `{sdp}` answer. Both routes use the existing streaming voice budget (65,536 bytes per request including at most 60,000 SDP characters); native voice keeps its briefing field. Electron 44.4.3 on macOS sent 1,665 bytes for text and 1,823 for audio (1,549 and 1,701 SDP characters). Realtime failures retain the provider request ID, type, code, parameter and response fingerprint; SDP diagnostics are redacted. Only signaling passes through core. Audio, images and action proposals travel over the WebRTC connection.

On first launch outside Applications, for example from a zip opened in Downloads, QM offers to move itself to Applications so macOS keeps its computer-access grants and updates can replace it.

The sign-in screen names the workspace it will open and has a single **Continue** button that starts browser sign-in. **Use a different workspace address** reaches a self-hosted workspace. HTTPS is required except for localhost development. Change instances with **QM → Change Instance…** (`Cmd+,` on macOS). You can also set `QM_DESKTOP_URL` when starting the app.

```sh
QM_DESKTOP_URL=http://localhost:3000 npm start
npm run package
```

Packaging writes a native app for the current platform into `desktop/dist/`, registering the `qm-desktop` URL scheme. Use the packaged app for browser sign-in. The macOS build is an unsigned local prototype, without automatic updates in development. It connects to a running server; it does not bundle the QM backend or provide offline agent execution.

## Browser sign-in

When sign-in is needed, the app opens `/auth/desktop` in your default browser. Sign in there as usual. If the browser was already signed in, confirm your account and choose **Open QM**. The browser returns a two-minute, single-use code bound to the app's proof key and random state. The app redeems it over the instance connection and stores the session in its isolated persistent cookie partition. Closing the app or starting another connection cancels unfinished sign-in requests; it does not sign out sessions whose cookie exchange already completed. The portal must include the desktop sign-in routes; older deployments need an update.

The portal preserves the browser session's identity, original authentication time, and expiration. Redemption uses the existing durable core claim store to prevent replay across portal instances and deployments. The desktop proof key exists only for the disposable, in-progress sign-in attempt and is never sent to the browser. Passwords and identity-provider cookies stay in your browser.

On macOS, the window controls sit inside the sidebar header. With a single session open, drag its title bar to move the window; tab dragging remains available in multi-pane layouts. Hold Command to reveal shortcuts for the first nine sessions in expanded sidebar groups, then press 1–9 to switch. Windows and Linux use Control. Collapsed groups and a hidden sidebar are excluded.

Remote content is sandboxed with no Node.js access. An isolated desktop preload adds window styling and session shortcuts with one sender-validated operation for opening a same-instance setup page in the browser. Off-origin links open in your browser. The instance may show notifications. Its own pages may use the microphone for dictation and Talk to QM only while `GET /me` lists `voice` in `permissions` for the signed-in person; QM asks the instance again on each request and refuses on any error. Camera and screen capture stay disabled.

The welcome screen and the Install QM disk image use _Becalmed off Halfway Rock_ (Fitz Henry Lane, 1860), sourced from [Ève Bouffard’s QM brand board](https://www.evebouffard.com/qm-brand). [National Gallery of Art collection record](https://www.nga.gov/artworks/76213-becalmed-halfway-rock). The painting is in the public domain, and the National Gallery of Art releases its image as CC0. The server-rendered sign-in and portal pages show the same scene.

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

The workspace preload exposes `window.qmDesktop.meetings` with `start()` (resolves `{ path }` once the meeting exists), `stop()`, `state()` and `onState(callback)`, where the enabled state is `{ recording: false, provider, availableProviders }` or `{ recording: true, startedAt, stopping, path?, provider, availableProviders }`. Until meeting recording is enabled, the state is `{ recording: false, availableProviders: [] }` and does not expose a saved preference. The Meetings picker and File menu share `setTranscriptionProvider("local" | "openai")` and the same `meetings.json` preference (`local` defaults to true). These calls use the same sender check as browser handoff. Update core first: OpenAI requires `openaiTranscription: true` in the meeting capabilities response. An unavailable choice stays saved until you choose another model.

When the instance enables meetings (`GET /api/meetings` returns `enabled: true`), QM adds File → Start Recording and the meeting page's start button works. Otherwise none of this appears. While recording, a small pill floats at the bottom of the screen on every Space with the elapsed time, a level meter, the latest transcribed line or current problem, and a stop button; clicking it opens the meeting's notes. A recording captures two tracks in a hidden, sandboxed local page: your microphone (with echo cancellation) and your computer's audio. Each track is cut into 10–30 second segments at pauses; segments without sound are dropped and the rest are transcribed in order into a private meeting chat, created when the recording starts, where the instance writes notes. No audio is kept on disk.

**On this Mac · Whisper**, the default, runs Whisper inside `desk whisper` and sends only text, so no audio leaves the Mac. Choosing it downloads whisper.cpp's `ggml-large-v3-turbo-q5_0.bin` (574 MB) and the Silero voice activity model `ggml-silero-v5.1.2.bin` (885 KB) once into the app's data folder, checks each download's SHA-256, and downloads a saved model again if its size is wrong; the pill shows the download's progress or problem, and segments wait for the model rather than going anywhere else. Each segment is decoded to 16 kHz audio in the recording page and transcribed with the instance's transcription prompt (the meeting brief and recent lines) as context; only the stretches the voice activity model hears as speech reach Whisper, so silence and music add no lines. **OpenAI · GPT Transcribe** uploads the audio segments instead, and the instance transcribes them with its OpenAI key.

On macOS 14.2 or later, `desk microphone` reports which apps are using audio input. When a meeting app (Zoom, Microsoft Teams, FaceTime, Webex, Slack, Discord, WhatsApp, or a browser) starts using the microphone, the pill appears as a prompt naming the call, or the calendar event under way, with a Take notes button and a dismiss button; it goes away when the call ends or after five minutes, and QM never records until you take notes. A minute before a calendar event with other people or a video link starts, the same prompt appears with the event's title (QM checks `GET /api/meeting-calendar` once a minute while meetings are on), and stays until five minutes after the start; each event prompts once. Dismissing a prompt shrinks the pill to **Don't show again** for about three seconds, longer while the pointer rests on it; clicking that turns both prompts off and saves `prompting: false` in `meetings.json`, and **Offer to Take Meeting Notes** in the File menu, checked by default, turns them back on. With **Record Meetings Automatically** checked in the File menu, Zoom, Microsoft Teams, FaceTime and Webex calls start recording right away instead; the others, which also use the microphone for voice notes, dictation and search, still only prompt. A recording started this way stops 20 seconds after no meeting app is using the microphone. Microphone denial, missing computer audio, failing uploads, and the model download show in the pill and as notifications; meeting detection problems show as a notification. Uploads that hit a network error or a timeout, rate limit or temporary server error retry until they succeed or QM quits. If the instance cannot use a segment, QM skips it, carries on, and shows the reason; if it refuses the recording itself (signed out, meetings turned off, or an unknown meeting), the recording stops and the notification gives every reason. Automatic updates wait for a recording to finish, and quitting uploads what was recorded first and ends the meeting. While recording, QM checks in with the instance every 30 seconds; the meeting page shows Recording only while those check-ins arrive, shows the meeting as interrupted once they stop, and the instance ends a meeting that has not checked in for ten minutes the next time its owner opens it. If the instance has already ended the meeting, the recording stops. If QM is killed or crashes mid-recording, it ends that meeting the next time it starts, at the time of its last check-in, so the meeting page shows it as finished with the transcript it got.

macOS asks for Microphone and System Audio Recording permission on the first recording. `npm run test:meetings` exercises detection, recording, uploads, local transcription, the summary hand-off, and quitting against a local stub server with fake media devices.

## Mac release

`npm run package` builds the unsigned local app. For a signed and notarized build, install a Developer ID Application certificate in the Mac keychain and sign in to that team in Xcode Settings → Accounts. Then run:

```sh
QM_MAC_SIGN_IDENTITY="Developer ID Application: Your Organization (TEAMID)" npm run package:release
```

The release command signs the app, submits an archive using the signed-in Xcode account, waits for notarization, and verifies the stapled ticket and Gatekeeper assessment. It also builds, signs and notarizes the Swift installer in `installer/`, packs it into `Install-QM.dmg`, and signs the disk image. It produces the notarized ZIP, the installer disk image, SHA256SUMS.txt, and RELEASES.json in desktop/dist; the feed's `installer` entry names the disk image. Credentials and certificates stay outside this repository. Builds target the current machine's architecture.

The disk image opens as a small Finder window showing the installer over the welcome screen's painting. Two files in `installer/` are copied onto it unchanged:

- `background.jpg`, the window's background: `background.html` rendered at 512×320 and twice the pixel density, saved at 144 dpi so Finder draws it 512 points wide. After editing the HTML, run `npm run installer:background` on a Mac with Chrome to render it again.
- `DS_Store`, the Finder layout. It holds the window (512×336, no toolbar, sidebar, path bar or status bar), icon view with 96-point icons and 13-point labels below them, the icon of `Install QM.app` centred at (256, 112), and a picture background that names `.background.jpg` on a volume called Install QM. Finder finds the picture by those names, so the file works on every rebuilt image. To change the layout, convert a built image to read-write with `hdiutil convert -format UDRW`, open it, arrange the window with Finder's View → Show View Options, eject it, and copy its `.DS_Store` here.

Packaged Apple Silicon builds check the desktop-only feed on startup and every five minutes. Updates download in the background and restart QM automatically without a confirmation dialog. Restart waits while a composer has a pending submission, file processing, staged attachments, or an open paste editor. Older servers without the update-readiness handshake defer automatic restarts until their web UI is upgraded. Open non-web previews, such as PDFs, also defer restart until closed. Interaction pauses briefly while the app saves restart state. Before restarting, QM flushes saved text drafts and pane layout, saves the current instance page, and flushes its persistent browser session. Server-side agent work continues during restart. QM → Check for Updates triggers an immediate check. Development, Intel, Windows, and Linux builds do not use this Mac feed. Versions 0.1.0 and 0.1.1 require one manual upgrade to receive the updater.

Publish the verified ZIP, disk image and checksums as desktop-v<VERSION>, then upload RELEASES.json to the dedicated desktop-updates GitHub release using gh release upload desktop-updates desktop/dist/RELEASES.json --clobber --repo yc-software/qm. Update the feed only after the versioned download is published and verified. The feed uses Squirrel.Mac's static JSON format and points to the immutable versioned ZIP; backend and dependency releases never enter it. The web download streams the disk image named by the feed's `installer` entry (its `url`, `sha256` and exact `size`) through the instance, so the browser records the instance address with the install token. Every download, with or without `company`, is that image, served only when its size and checksum match the entry exactly; if the feed can't be read, has no valid `installer` entry, or the image can't be fetched or doesn't match, the download logs the failure and answers 503. The first installer release must therefore publish the disk image and upload RELEASES.json with its `installer` entry before the server that serves it is deployed; Squirrel.Mac and older servers ignore that entry. Published versions are immutable, so a release that adds the disk image needs a new `version` in `desktop/package.json`.

The installer always reads the public feed. The installer and the app it downloads must both be signed by a Developer ID team, and the same one; an ad-hoc signed installer or app refuses to install.

`npm run test:electron` exercises actual Electron preview windows, POST popups, session sharing, sandboxing, and browser handoff against a temporary local server.

New chats started in desktop have a stable `desktop` tool. Send a request such as “Use Calculator to compute 17 × 23.” Only human-initiated turns submitted from the desktop app can execute it. Automatic openers, background automation, delegated turns, and retries cannot use computer access. The app must stay open and connected for that turn; switching chats is fine. Continuing the chat in a browser retains the tool definition but returns an unavailable result if it is called. Existing browser-created chats do not gain computer access: start a new desktop chat. Chats from the earlier computer-use trial retain their old tool schema and must also be replaced with a new chat.

Computer requests are bound to the submitting desktop turn. Calls run one at a time; when a different turn calls, it takes over and starts with fresh JavaScript state. A closed window, disconnected stream, stopped run, or helper deadline cancels native execution; reconnecting does not replay actions. After an interrupted action, observe the app before retrying because it may have partially completed. Screenshots return as image content, without base64 duplicated in model-visible text.

### Shell commands

`computer.run(command, {cwd, timeoutMs})` runs a command on the Mac without opening Terminal and returns `{exitCode, signal, timedOut, stdout, stderr}`. The main process starts the person's login shell (`-lc`) under `sandbox-exec` with `shell.sb`, a deny-by-default profile adapted from Codex's read-only Seatbelt policy: it can read files, list processes, query Spotlight and run programs, but cannot write outside the temporary folder, reach the network, send Apple Events, launch apps or use the clipboard. Setuid tools such as `ps` and `top`, and `log show`, refuse to run. The environment is rebuilt from the account (`HOME`, `USER`, `SHELL`, `TMPDIR`, `LANG`, a system `PATH`) so the app's own variables never reach the command; the login shell restores the person's `PATH`. Each command runs in its own process group, which is killed after `timeoutMs` or a second before the call's deadline, whichever comes first, on reset, or when the turn ends. Stdout and stderr each keep their first and last 25,000 characters, so both fit the runtime's 100,000-character result text. Commands share the turn binding and permission checks of other computer calls. See [`adrs/desktop-shell.md`](../adrs/desktop-shell.md) for the planned move to interactive sessions with approvals.

### Guided computer access

QM asks for computer permissions only when a task needs them. When a computer action fails
because Accessibility or Screen Recording is missing, QM raises that permission's native macOS
prompt, at most once per run, without replaying the action. The tool result tells the model whether
macOS prompted, the person already declined, or the permission is now allowed. **QM → Computer
Access…** opens a local window for manual setup at any time: it checks Accessibility, Screen
Recording and Input Monitoring automatically, opens their System Settings panes, and provides the
installed app as a draggable icon with a Finder fallback. **Done** becomes available when all checks
pass and restarts the native helper to pick up the grants. **Not now** closes it.

For local macOS builds, set `QM_MAC_SIGN_IDENTITY` to a consistent signing certificate
to keep the application identity stable across updates. Ad-hoc builds can leave stale
macOS permission entries: remove the old entry, add the current app, and enable it again.
