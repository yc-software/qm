# QM for iOS

An iOS 18+ SwiftUI client for QM deployments. Product screens, navigation, editors, conversation controls, and voice controls are native. App-catalog SVG logos use SVGView with URLSession’s HTTP cache; HTML file previews render in an app-owned WKWebView, and there is no other embedded WebKit UI. It uses the existing authenticated APIs and runs no agent or model on the phone. Talk to QM runs the web app's voice hand-off logic (`plugins/web-ui/src/voice/bridge.ts` and its prompts) in JavaScriptCore from `QM/Resources/voice.js`; after changing that code, regenerate the file with `node plugins/web-ui/scripts/ios-voice.ts` from the repository root. External authentication uses ASWebAuthenticationSession; external links and user-created web apps open in the browser.

## Run

Install Xcode and XcodeGen. Create an ignored `Local.xcconfig` next to this file:

```xcconfig
QM_BASE_URL = https:/$()/qm.example.com
QM_BUNDLE_ID = org.example.qm
DEVELOPMENT_TEAM = YOUR_TEAM_ID
```

The `$()` preserves the double slash in an xcconfig value. Keep deployment URLs and signing settings in this ignored file. Debug builds also accept an HTTP loopback origin for simulator development. Release builds require HTTPS. The app accepts an origin only, without a path, query, or embedded credentials.

```sh
cd ios
xcodegen generate
open QM.xcodeproj
```

Choose the QM scheme and an iPhone simulator or a provisioned device, then Run. Simulator builds use local signing; do not disable code signing, because the session is stored in Keychain. The generated project is ignored; edit `project.yml` instead. A build without a configured URL offers workspace selection before sign-in; the TestFlight workflow builds that way, so a tester picks a workspace or opens their workspace link. `QM_BASE_URL` in `Local.xcconfig` remains for local development.

## Portal sign-in

Sign-in uses the portal’s existing desktop authentication endpoints, also used by Electron. No mobile-login deployment flag is required on a portal that already supports `/auth/desktop` and `/auth/desktop/redeem`.

The app opens `/auth/desktop` in `ASWebAuthenticationSession` with a random state and S256 PKCE challenge. After ordinary portal login, `qm-desktop://auth/callback` receives a signed code valid for up to two minutes. The app validates the callback and posts the code, verifier, and state as form data to `/auth/desktop/redeem`. It stores the returned session cookie only after checking the response and confirming that sign-in is still active. No bearer credential is placed in the callback URL. No core signing secret or model credential is shipped in the app. When the identity provider authenticated the person during that login, the portal hands the code back straight away; when an existing browser or identity-provider session was reused instead, the portal first asks them to confirm with **Open QM**.

Before opening the browser, the app checks that the address answers as a QM portal, so a wrong address fails with an explanation instead of another site's 404 page. The browser shares Safari's sign-ins, so single sign-on stays quick, and after every sign-in the app asks **Continue as {name}?**. **Not me** discards that session and signs in again in a private browser session that ignores Safari's cookies.

Provider-connection callbacks still use the separate `qm` scheme and require the accompanying mobile connection support on the server. This is independent of signing into QM.

The native client stores its portal session in device-only Keychain and persists renewal cookies. Each signed-in account has its own Keychain entry, and the workspace picker lists them all, so switching workspace or account needs no new sign-in. Adding a second account on one workspace signs in through a private browser session, because Safari's saved login would otherwise return the first account. Every account stays registered for notifications until it signs out. The app registers with the address it uses for the workspace, each alert carries that address back, and tapping the alert looks its conversation up only in the accounts signed in there. An alert without an address, from a server that predates this, is looked up in the current account first, then in the other saved ones. Either way the app switches to the account that has it. Two accounts on one workspace share the device's registration there, so the last one used receives the alerts. Sign-out removes that account's local session and drafts and leaves the others signed in. Like the current web cookie, this is not a separately revocable device credential; per-device revocation and a longer-lived refresh-token design are outside this initial slice. Changing the portal session signing secret invalidates these sessions along with web sessions.

## Verify

Backend checks run from the repository root:

```sh
npm run typecheck
npm run lint
npx tsc --noEmit -p plugins/portal/tsconfig.json
npm test --prefix plugins/portal
```

From this directory, select an installed simulator from `xcrun simctl list devices available`:

```sh
xcodebuild -project QM.xcodeproj -scheme QM \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro' test
xcrun swift-format lint --strict --recursive QM QMTests
```

Tests cover code replay, wrong verifier, org/expiry boundaries, durable-store failure, route opt-in, native response races after sign-out, UTF-16 stream offsets, transcript delivery normalization, and recovery of an unsent first conversation.

For local end-to-end QA, use a portal with desktop authentication support and this repository's dev-instance launcher with the web surface, a real model and Postgres. Set `QM_BASE_URL` to the printed localhost portal origin. The dev portal's existing local authentication bypass supplies a test identity; production uses the configured identity provider. Verify sign-in, a new task, background/foreground resume, persisted history after relaunch, and signing out. Test production SSO separately before inviting users.

## Feature coverage

Native screens cover sign-in, conversation lists and drafts, new personal conversations, streaming/history, stop and permission-aware approval grants including credential requests, queued-message editing/withdrawal/steering, per-turn model/harness/effort/fast-mode settings, skill completion, pin/rename/archive/restore, formatted Markdown and QuickLook previews with sharing. Long-pressing a message offers Select text, which opens it as plain text for selecting and copying any part. Attachments come from Files, the photo library, the camera, the pasteboard, or a drag from another app. Home has Active/Waiting/Archived filters, paging, read/unread, row colors, title refresh and link copying; forks identify their origin and separate inherited history. Transcript notices preserve approval decisions, Slack revisions and linked subagent updates.

A conversation shows its open goal with a cancel action, lists swarm workers with pause/resume/stop, can turn a subagent into a top-level conversation, and starts side chats from an assistant message. Unfinished subagents sit in a strip tucked behind the composer, as on web: one shows inline and several collapse behind a count. A working subagent can be stopped from its row, and a failed one stays listed until dismissed. An approval, the conversation's own or a subagent's, is answered in the composer as on web: one card above the text field names who is asking and what will run, the send button becomes Approve, a typed reply declines the conversation's own request and is sent instead, and the card offers this session or always where the request allows it. Read-only Slack conversations accept replies through the linked personal Slack account. A message sent while QM is working queues, or steers the running task when Settings › Sending while QM is working is Steer, the same preference the web app uses; touching and holding the send button, or ⌘↵ on a hardware keyboard, does the other one for a single message; each queued message has its own Steer, Edit and Remove.

Browse routes to SwiftUI Contexts, Files, Crons, Webhooks, Keychain, Apps, Memory, Skills, and Settings. Inbox, Calendar, and Loops follow server permissions. Organization administration stays in the web Settings pages. Search covers messages and skills, crons, apps, webhooks and contexts, opens a native transcript at its matching message, and can hand the query to a new conversation. Conversation tools provide native snapshot sharing, forks, side chats, parent navigation, scoped resources, activity and background process output. The Subagents view opens child conversations. Calendar matches the current web placeholder.

Inbox supports priorities, grouped items, a shared email filter, source management and scheduled sync. Loops cover quarantine clearing, archiving, triage settings with preview, and the work ledger. Channel and group contexts edit ambient behavior, standing orders, the bots ledger and the pinned channel header. Keychain answers credential requests; Apps set public access and allowed embedding sites; Connected apps disconnect and reconnect accounts; Memory edits and forgets individual facts.

Native Markdown images use authenticated workspace file requests with an 8 MiB transfer limit and bounded thumbnails. External block images appear as links, and external inline images use placeholders; they do not load automatically. Oversized or unsupported images can still be opened through the existing file preview or an external browser.

## Reply notifications

When someone mentions the person in a web conversation or the agent needs their approval, the server sends an APNs alert to each iPhone they signed in on; if they used QM on the web or desktop in the last ten minutes, it waits until they have been away that long and drops the alert if they read the conversation first. When the agent replies after working 30 minutes or more, the alert is sent only if they haven't used QM on the web or desktop in the last ten minutes. Tapping an alert opens that conversation. Signing in and allowing notifications on the iPhone is the opt-in, and the app asks only after the person has confirmed the account and agreed to AI data sharing; the `web_notifications` feature flag only governs desktop notifications. Set `APNS_KEY_ID`, `APNS_TEAM_ID` and `APNS_PRIVATE_KEY` (the contents of an App Store Connect APNs auth key, `.p8`) on core to send them; without them the server sends no pushes and the app never asks for notification permission. The app registers with the APNs environment its `aps-environment` entitlement names: `development` (sandbox) for Debug builds and `production` for Release. Signing out removes the device, and devices Apple reports as unregistered are dropped.

## Action Button and Shortcuts

QM provides two App Shortcuts. Bind either with Settings → Action Button → Shortcut → QM, or ask Siri. Neither sends anything until the person has agreed to AI data sharing in the app for the selected workspace, and both need the phone unlocked and QM signed in.

- **Send Task** (“Send a task to QM”) asks “What should QM do?”, takes typed or dictated text, starts a new personal conversation with the default runtime, and replies “Sent. QM is on it.” as soon as the server accepts the turn. The app does not open; the work continues on the server and the conversation appears in Home.
- **Talk to QM** (“Talk to QM”) starts a live voice call as a system call, without opening the app. It needs microphone access already granted. If iOS refuses to start the call in the background, iOS 26 and later opens QM and tries once more there. The call continues when the person leaves the Talk to QM screen, and ends if they sign out, change workspace or withdraw the AI data sharing agreement.

## Live voice

Browse → Talk to QM opens native SwiftUI controls backed by the WebRTC iOS SDK. Web conversations also offer Talk to QM in their menu, keeping spoken tasks in that conversation. Voice and dictation are available to everyone signed in when the server has `OPENAI_API_KEY`; dictation also works with an ElevenLabs key alone. Never put a provider key in the iOS build settings.

The voice frontend uses the live model the person chose in Settings → Voice models, `gpt-live-1` by default, with client delegation. When the voice model hands a request off, the app submits the transcribed words to the existing authenticated QM turn API and sends the result back to be spoken. QM keeps its configured runtime, tools, permissions, and approval flow. Task records are durable; live captions are temporary and the provider session uses `store: false`.

The native audio track starts only when the user starts a call. Mute stops microphone transmission. A call goes on in the background and while the phone is locked; ending it stops it, and so does opening another page unless a shortcut started it. Already submitted QM tasks continue. As a usage control, the client ends calls after 20 minutes; the server sets no spending cap.

Unit tests cover the voice protocol and call lifecycle. Native audio, physical-device routing and production SSO need manual checks on a device.

Choose a workspace from the welcome screen or use Change workspace in the account menu. The app remembers the selected HTTPS origin; Debug builds also accept local HTTP addresses. Each workspace keeps its own session and drafts, so switching back to one you have signed into needs no new sign-in. Equivalent origins are the same workspace.

Distributed builds carry no workspace address, so each deployment hands out its own link: `https://<workspace>/ios` is a public portal page that opens `qm://workspace?origin=<workspace origin>` using the portal's configured `PUBLIC_WEB_URL`, never the request's Host header. The app validates the origin with the same rules as the picker and asks the person to confirm the switch before signing in; a link to the current workspace does nothing. Set `PORTAL_IOS_INSTALL_URL` on the portal to an HTTPS TestFlight public link or App Store page to add a Get the app button for people who have not installed the app yet.

The bundled privacy manifest declares app-local UserDefaults access (`CA92.1`) for workspace and appearance settings, following [Apple’s required-reason API guidance](https://developer.apple.com/documentation/bundleresources/describing-use-of-required-reason-api). This API declaration does not replace App Store Connect privacy answers: those must describe the target deployment’s handling of identity, chat content, attachments, and voice data before distribution. [`PRIVACY.md`](./PRIVACY.md) describes what the app itself sends and stores, which holds for any unmodified build; its Publisher section names who publishes the App Store build, and another distributor replaces that section with its own.

While visible and active, Home refreshes conversation state every five seconds. Read-only transcripts refresh at the same interval while in the foreground. Chat streams and queued-input reconciliation belong to the conversation, so focusing the composer or briefly opening a system overlay does not disconnect them. Monitoring pauses when the conversation disappears or the app enters the background. Returning reloads authoritative history and resumes any active run; work continues on the server while the app is suspended.

An unsigned device-target archive can be built for compilation and packaging checks before an Apple team is available:

```sh
xcodebuild -project QM.xcodeproj -scheme QM \
  -destination 'generic/platform=iOS' -archivePath /tmp/QM.xcarchive \
  archive CODE_SIGNING_ALLOWED=NO QM_BASE_URL=
```

This archive opens workspace selection and is not installable or distributable until rebuilt with the intended team, bundle registration, and provisioning. Keep normal signing enabled for simulator QA and all device installation builds.

## Managed app configuration

An organization can set the workspace for people by sending the app a managed app configuration from its device management service. QM reads the standard `com.apple.configuration.managed` preference dictionary on iOS and iPadOS:

| Key            | Type   | Meaning                                                                                 |
| -------------- | ------ | --------------------------------------------------------------------------------------- |
| `WorkspaceURL` | String | The workspace's HTTPS origin, such as `https://qm.example.com`, checked like the picker |

Most services have an app configuration field that takes this dictionary as is:

```xml
<dict>
  <key>WorkspaceURL</key>
  <string>https://qm.example.com</string>
</dict>
```

A new or changed value applies at launch, on returning to the app, and while it is running when iOS reports the change. A blank value counts as none. Someone who is signed out moves to that workspace straight away; someone signed in to another one is asked first, once per value, and keeps that session. It sets the workspace without locking it, so people can still add others. Removing the value leaves the current workspace in place.

iOS does not accept this dictionary from a `.mobileconfig` profile: Apple [says](https://developer.apple.com/forums/thread/799860) profiles can only set managed preferences on macOS. The app must be installed as a managed app and receive the dictionary from the device management service, which sends it as the [`ApplicationConfiguration`](https://developer.apple.com/documentation/devicemanagement/settingscommand/command-data.dictionary/settings-data.dictionary/applicationconfiguration-data.dictionary) setting:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CommandUUID</key>
  <string>2F0C1C7E-6B0B-4C55-9F0B-6E1B0B8F6C11</string>
  <key>Command</key>
  <dict>
    <key>RequestType</key>
    <string>Settings</string>
    <key>Settings</key>
    <array>
      <dict>
        <key>Item</key>
        <string>ApplicationConfiguration</string>
        <key>Identifier</key>
        <string>org.example.qm</string>
        <key>Configuration</key>
        <dict>
          <key>WorkspaceURL</key>
          <string>https://qm.example.com</string>
        </dict>
      </dict>
    </array>
  </dict>
</dict>
</plist>
```

Replace `org.example.qm` with the bundle ID of the build you distribute. To try it on a simulator, write the same key:

```sh
xcrun simctl spawn booted defaults write org.example.qm com.apple.configuration.managed -dict WorkspaceURL https://qm.example.com
```

## Dictation

The composer microphone records with AVAudioEngine into a temporary AAC file and draws the recording's loudness as a scrolling waveform. Finishing dictation uploads the recording to the workspace's `/api/dictation` route, which transcribes it with the model the person chose in Settings → Voice models (see [`docs/voice-providers.md`](../docs/voice-providers.md)) and returns the text. Tapping the waveform appends the text to the editable draft; the send button sends it. Interrupted recordings wait for one of those actions. A failed upload keeps the recording for retry; cancellation or leaving the conversation deletes the temporary audio. Recording continues if the app goes to the background.

QM requests microphone permission when dictation starts. The route answers when the workspace has an OpenAI or ElevenLabs key; on a workspace without one, the microphone reports that dictation is not enabled.

For physical-device microphone QA, stop Device Hub screen sharing using More Actions → Stop Screen Sharing before recording. Selecting a simulator in the sidebar does not end the phone's sharing session. Apple documents that screen sharing can make lower-priority apps record silence; a running timer or audio engine does not prove speech was captured. Verify the waveform follows speech and the transcript matches it with screen sharing stopped. See [Device Hub camera and microphone conflicts](https://developer.apple.com/documentation/xcode/interacting-with-your-app-in-device-hub).
