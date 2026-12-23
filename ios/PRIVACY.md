# Privacy policy for QM on iOS

Last updated: 22 December 2026

This policy describes what the QM app for iPhone and iPad does with your data. It is written about the app's own behaviour, so it holds for any unmodified build of the app from this repository. "The publisher" means whoever distributed the copy you installed.

## Publisher

The build on the App Store is published by Y Combinator, and this is its privacy policy. Questions about it can be raised as an issue at <https://github.com/yc-software/qm/issues>; do not put personal information in a public issue.

QM is open source, so anyone can build and distribute the app. If you got your copy from someone else, they are its publisher, and their policy replaces this section with their own details.

## The short version

- The app has no analytics, advertising, or tracking, and its publisher receives none of your content.
- What you write and attach goes to your QM workspace: the one you choose, or the one your copy was set up with.
- Your workspace sends your messages, attachments, and content it reads from apps you connect to a third-party AI provider, such as Anthropic or OpenAI, to answer you. See [AI providers](#ai-providers).
- A live voice call also connects your device directly to OpenAI, which provides the voice.
- Dictation recordings go to your workspace, which sends them to OpenAI or ElevenLabs to be transcribed. The app names the ones your workspace uses.
- The app asks for your agreement before any of this happens, and you can withdraw it in Settings.
- If your workspace sends notifications and you allow them, their text reaches your device through Apple.
- Whoever operates your workspace decides how your data is stored and used on it. Ask them about retention, access, and deletion.

## The app and your workspace are separate

QM is software an organization runs for itself. The app is a client for it. When you sign in, the app works against that workspace's address.

Publishing the app is not the same as operating a workspace. The publisher has no access to your workspace unless it is also the organization that runs it, and this policy does not describe what any workspace does with data once it arrives. The workspace's operator is responsible for that.

## What the app sends to your workspace

What you do in the app, plus your device's time zone and what iOS adds to any web request, such as your language preference:

- **Sign-in.** You sign in on your workspace's own sign-in page, shown in a system browser sheet. The app receives a session token from the workspace. It never sees the password you sign in with.
- **Conversations.** The messages you send, tasks you send with the Action Button, Siri, or Shortcuts, and the actions you take on conversations, approvals, and other items in the workspace.
- **Attachments.** Files, photos, videos, and pasted images you choose to attach, including photos you take with the camera from inside the app. The photo picker gives the app only the items you select, not your library. Photos and videos from your library may be converted to a widely supported format and can include metadata embedded in them, such as where they were taken.
- **Credentials you enter.** API keys, authorization codes, and other secrets you type into the app's keychain and settings screens are sent to your workspace.
- **Time zone.** Sent with each message, each voice task, and each request for suggested activities.
- **Notifications.** If your workspace sends notifications and you allow them, the app gives the workspace the device token Apple issues for them, with the app's identifier and the address you use for the workspace. See [Notifications](#notifications).

## AI providers

QM answers you with AI models run by third-party companies. After you sign in to a workspace, and before you can use QM there, the app shows what is shared and with whom and asks you to agree. Until you agree, the app does not open your conversations or send anything for QM to work on. It asks separately for each workspace, since another operator may use other providers, remembers each workspace you agree to and which companies it named for your voice, and asks again when what is shared changes. If a workspace starts using another company for your voice, the app asks you again, and no recording or call goes to that company until you agree. You can review or withdraw your agreement at any time in **Settings > AI data sharing**; withdrawing closes QM in that workspace, and ends a call there, until you agree again. The Action Button, Siri, and Shortcuts follow the same agreement: without it, they send nothing.

- **What is sent:** the messages you send, including questions about inbox items, spoken requests, and tasks you send from the Action Button, Siri, or Shortcuts; the files, photos, and videos you attach; dictation recordings; live voice audio; and content QM reads on your behalf from apps you connect to your workspace, such as Slack, Gmail, or GitHub, while working on your request. Conversation history and the results of QM's work are sent along so the model has context.
- **How:** the app sends your messages, attachments, and dictation recordings to your workspace, and the workspace sends them to the provider. Live voice is the exception: the app connects to OpenAI directly, as described below.
- **Who receives it:** messages and attachments go to the provider of the model the conversation uses, which the model picker shows: **Anthropic** for Claude models and **OpenAI** for GPT models. A workspace's operator can also set up other providers, such as OpenRouter, and those appear in the picker under their own names. Live voice audio goes to **OpenAI**. Dictation recordings go to **OpenAI** or **ElevenLabs**, depending on which your workspace has set up and, if it has both, on the model you choose in **Settings > Voice models**, which shows the company next to each model.
- **What it is used for:** to generate replies, carry out the tasks you ask for, transcribe dictation, transcribe and voice live calls, and, in your workspace, to search and summarize your past work. It is not used by the app or its publisher for advertising, tracking, or profiling.

Each provider handles the data under its own terms and privacy policy, and under the agreement the workspace's operator has with it.

The demo on the welcome screen is answered on your device. Nothing you type in it is sent to a workspace or an AI provider.

## Live voice

While a Talk to QM call is active, the app connects directly to OpenAI, the voice service QM uses, over an encrypted connection:

- Your microphone audio is sent to OpenAI. Muting stops your audio.
- The app sends OpenAI the text of QM's progress and results so they can be read aloud. This continues while you are muted.
- OpenAI returns a transcript of what you said, which the app submits to your workspace as a task.

The call continues if you leave the app or lock your device, and iOS shows it as a call in progress. Ending the call ends the connection. So does opening another page in the app, unless you started the call from the Action Button, Siri, or Shortcuts; that call continues until you end it, sign out, change workspace, or withdraw your agreement. If the connection drops, the app reconnects the call.

When a call ends, the app sends your workspace a short connection report: how long the call lasted, when the connection or network type (such as Wi-Fi or cellular) changed, any connection errors, whether the connection was direct or relayed, when the app was in the background or its audio was interrupted, how the call ended, and OpenAI's identifier for the voice session. It does not contain your audio, your words, or your network addresses.

## Dictation

Dictation is different from live voice. The composer microphone records your speech to a temporary file on your device. When you finish, the app uploads the recording to your workspace, which sends it to OpenAI or ElevenLabs, as described in [AI providers](#ai-providers), to be transcribed and returns the text to the app. The upload also says which companies you agreed to, so your workspace can refuse to send it anywhere else. Nothing is uploaded if you cancel instead.

The temporary recording is deleted once it has been transcribed, or when you cancel or open another conversation or page. If you leave the app while recording, recording continues until you return and finish or cancel it. If transcription fails, the recording is kept so you can retry, until you cancel. If the app is closed unexpectedly while a recording exists, the protected temporary file remains until iOS clears temporary storage.

## Notifications

If your workspace sends notifications, the app asks for your permission after you sign in and agree to share data with AI providers. If you allow them, the app registers this device with Apple, which issues a device token, and sends that token to your workspace with the address you use for it.

Your workspace can then notify you about replies, mentions, and approvals. It sends each notification to Apple's push notification service, which delivers it to your device. A notification contains the conversation's title or the sender's name, the text of the message, shortened if it is long, and identifiers the app uses to open the conversation, including your workspace's address. That text can appear on your lock screen, depending on your iOS settings.

If you are signed in to more than one workspace, each can notify you. When you tap a notification, the app looks for its conversation only in the workspace the notification names. A workspace that runs an older version of QM does not name itself. For its notifications the app asks the workspace you have open first and, if the conversation is not there, the other workspaces you are signed in to, one after another until one has it. Each is sent the conversation's session ID, a random identifier, and nothing else from the notification.

Signing out asks the workspace to forget the device token. You can turn notifications off at any time in iOS Settings.

## Other connections the app makes

- **Images your workspace points to.** Profile pictures of people in shared conversations are downloaded from the addresses your workspace supplies, and logos in the app catalog are downloaded from `logos.composio.dev`. These requests do not carry your session or your content. The host sees your IP address, the app and iOS version, and which image was requested, and iOS may keep a cookie the host sets.
- **Pages you open.** Signing in, connecting an app, and tapping a link open a web page in a system browser sheet or in your browser. Those sites have their own privacy policies. The sign-in sheet shares cookies with Safari, and signing out of the app does not clear them. When you choose Not me, or add another account to the same workspace, the sheet is private and shares nothing with Safari.

## What the app keeps on your device

- **Settings.** The addresses of the workspaces you are signed into with your account name on each, the workspaces where you agreed to share data with AI providers and the companies named for your voice, your appearance and theme, and list and sending preferences. Signing out of an account removes it from the list; the rest stay until you delete the app.
- **Your sessions.** A session token for each account you have signed into, in the device keychain, marked as available on this device only.
- **Unsent work.** Drafts and attachments you have not sent yet, in the app's own storage, protected while the device is locked and excluded from device backups.
- **Temporary files.** Copies of attachments being prepared, files you are previewing, and dictation recordings, in temporary storage.
- **Downloaded images.** iOS may cache the profile pictures and logos described above.
- **Diagnostics.** Error messages are written to the device's system log. The app does not send that log anywhere. A voice call's connection report is described under [Live voice](#live-voice).

Conversation history is loaded from your workspace when you open it and is not saved by the app. iOS itself keeps a snapshot of the app's last screen for the app switcher, and text you copy goes to the system clipboard.

Signing out deletes that account's session token and drafts from the device. Changing workspace or account keeps both, so switching back needs no new sign-in. If your session expires, the drafts stay until you sign out of that account in the workspace list, or delete the app. Signing out removes the token from the device; it does not end the session on the workspace. iOS can retain the keychain entry of a deleted app, so sign out of each account before deleting the app.

## Permissions

The app asks for a permission only when you first use the feature that needs it:

- **Microphone:** dictation and live voice.
- **Camera:** taking a photo to attach.

Notifications are the exception: if your workspace sends them, the app asks after you sign in and agree to share data with AI providers.

You can withdraw any of these in the iOS Settings app. The app does not ask for your location, contacts, calendars, or full photo library.

## What the publisher receives

Nothing from the app itself. The app contains no analytics or crash-reporting service and sends nothing to its publisher.

Apple provides app developers with crash reports and usage statistics from people who have chosen to share them with developers in their device settings, and with crash reports and feedback from TestFlight builds. That is handled by Apple and governed by Apple's privacy policy.

## Third parties

The app does not sell your data or share it for advertising, and it contains no third-party advertising or analytics code. It sends data only to your workspace, to OpenAI during a live voice call, to Apple to register for notifications, and to the image hosts listed above; pages you open are loaded by the browser. Your workspace shares your content with AI providers as described in [AI providers](#ai-providers), and sends notifications through Apple as described in [Notifications](#notifications).

The app is built with the open-source libraries declared in [`project.yml`](./project.yml). They run only on your device or as part of a call you start.

## Children

QM is a tool for work. It is not directed to children.

## Your choices

- Withdraw your agreement to share data with AI providers in the app's Settings, under AI data sharing.
- Withdraw microphone, camera, or notification access in iOS Settings.
- Sign out to remove your session and drafts from the device.
- For a copy of, or the deletion of, data held by a workspace, contact that workspace's operator.

## Changes

Changes to this policy are made in this file. Its history in this repository shows what changed and when.

## Contact

Questions about this policy go to the publisher of your copy; for the App Store build, see [Publisher](#publisher). To report a security problem in the app, follow [`SECURITY.md`](../SECURITY.md) and do not open a public issue.
