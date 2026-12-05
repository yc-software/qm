# desk protocol

`desk serve` reads one JSON request per line on stdin and writes one JSON response per line on stdout, in order. U+2028 and U+2029 are written escaped, so a response stays one line for readers that treat them as line breaks. Requests run one at a time. Every type is a closed serde type with `deny_unknown_fields`, tagged by `"type"`. Source of truth: `src/protocol.rs`.

## Requests

```
Request  { id: u64, cmd: Command }

Command  = permissions { prompt?: bool = false }
         | apps
         | windows     { app: string }
         | menu_bar    { app: string }
         | press_menu  { app: string, path: [string] }        // menu titles from the menu bar down, e.g. ["File", "Save"]
         | observe     { app: string, screenshot?: bool = false, diff?: bool = true, tree?: bool = true, window?: u32 }
         | act         { app: string, actions: [Action], observe?: bool = true, screenshot?: bool = false, pace?: bool = false, diff?: bool = true,
                         window?: u32, expect?: Expect }
         | arrived                                           // only as the answer to a pointer reply, with the same id

Action   = click       { target: Target, button?: left|right|middle = left, count?: u8 = 1,
                         modifiers?: [command|shift|option|control], hold_ms?: u32 = 0 }
         | type_text   { text: string }
         | paste       { text: string, format?: text|markdown|html = text }
         | press_key   { key: string, hold_ms?: u32 = 0 }           // a chord such as "cmd+shift+t"
         | scroll      { target?: Target, direction: up|down|left|right, amount?: Amount = { "pages": 1 } }
         | select_text { index: u32, text: string, prefix?: string, suffix?: string,
                         selection?: text|cursor_before|cursor_after = text }
         | drag        { from: Point, to: Point }
         | set_value   { index: u32, value: string, submit?: bool }
         | perform     { index: u32, action: string }        // any AX action the element lists, e.g. "ShowMenu", "Increment"
         | raise                                             // bring the app's window to the front (steals focus)
         | wait        { ms: u32 }                            // capped at 10000

Expect    { condition: Condition, timeout_ms?: u32 = 2000 }
Condition = gone     { index: u32 }
          | value    { index: u32, equals: string }
          | window   { title: string, open: bool }             // case-insensitive substring of a window title

Target   = { "index": u32 } | { "point": Point }
Amount   = { "pages": f64 } | { "pixels": u32 }
Point    = { x: f64, y: f64 }
```

`app` matches a running app's name or bundle id, case-insensitive, or its full application path (resolved through symlinks). Ambiguous matches return the candidate PIDs, bundle IDs and paths without sending input. An installed app that is not running is opened in the background (`open -g`) first. A `press_key` chord is modifiers (`cmd`, or `win` on Windows, where `cmd` is refused; `shift`, `opt`/`alt`, `ctrl`) joined by `+` and ending in a key, which is a letter, digit, punctuation, `return`, `tab`, `space`, `delete`, `escape`, `forwarddelete`, `home`, `end`, `pageup`, `pagedown`, arrows (`left` …), or `f1`–`f20`. Keypad names such as `KP_Enter`, `KP_0` and `KP_Add`, X11 punctuation names such as `exclam`, and side-specific modifier names such as `Control_R` are also accepted.

Example:

```json
{"id":1,"cmd":{"type":"observe","app":"Calculator"}}
{"id":2,"cmd":{"type":"act","app":"Calculator","actions":[{"type":"click","target":{"index":12}},{"type":"type_text","text":"*3="}]}}
```

## Responses

```
Response { id: u64, reply: Reply }          // id 0 when the line could not be parsed

Reply    = permissions { accessibility: bool, screen_recording: bool, input_monitoring: bool, binary: string, help: string }
         | apps        { apps: [AppInfo] }
         | windows     { windows: [WindowInfo] }
         | menu_bar    { menus: [MenuItem] }
         | menu_pressed { path: [string] }                   // the matched titles
         | observation { ...Observation }
         | acted       { completed: u32, failure: Failure?, observation: Observation?, observation_failure: Failure?, outcome: Outcome? }
         | pointer     { action: u32, point: Point }        // paced act only; point is in global screen points
         | error       { ...Failure }

AppInfo     { name, bundle_id?, pid: i32, active: bool }
WindowInfo  { id: u32, title, role, subrole?, frame: Rect?, focused: bool, main: bool, minimized: bool, parent: u32? }
MenuItem    { title, enabled: bool, checked: bool, shortcut: string?, items: [MenuItem] }   // shortcut is a press_key chord, e.g. "shift+cmd+r"
Outcome     { status: verified|already|unmet, detail: string }
Observation { app, bundle_id?, pid, window: string, window_id: u32, frame: Rect, elements: u32, truncated: bool,
              diffed: bool, tree: string, removed: [u32], screenshot: Screenshot?, screenshot_error: string? }
Rect        { x, y, w, h }                   // global screen points, top-left origin
Screenshot  { png_base64, width, height, pixels_per_point, frame: Rect }   // frame = global screen points the image covers
Failure     { code: ErrorCode, message: string, action: u32? }   // action = index of the failed action in a batch
ErrorCode   = bad_request | unsupported_platform | permission_missing | app_not_found
            | no_window | bad_index | unknown_key | action_failed | paste_conflict
```

## Menu bar

- `menu_bar` reads the app's `AXMenuBar` without opening any menu, so it works while the app is in the background. It lists every menu and submenu except the system Apple menu; separators and other untitled items are left out. `checked` is set when the item shows a mark.
- `press_menu` matches each title case-insensitively, with `...` matching `…`, and sends `AXPress` to the last item without opening its menu or raising the app. A missing title fails with `action_failed` naming the titles at that level; a disabled item, or one that opens a submenu, fails the same way.

## Observation semantics

- `windows` lists the app's accessibility windows (plus its focused and main window) with their native window IDs; each sheet follows its window with `parent` set to that window's ID. `observe` and `act` with `window` use exactly that window or sheet instead of the default choice below, and fail with `no_window` once it is gone. `act` refuses a `window` that differs from the latest observation's.
- The tree covers the visible part of the app's focused window (else main, else the last entry in its accessibility window list). A minimized selected window is refused rather than replaced by another document. One line per kept element:
  `[id] Role:Subrole "name" (description) = "value" placeholder "…" url "…" [focused disabled selected checked|unchecked|mixed expanded|collapsed settable] <Actions>`.
  The name is `AXTitle`, else the text of the element's `AXTitleUIElement` label. Checkbox, radio and switch values are
  shown as `checked`/`unchecked`/`mixed`, not `= "1"`. Text roles keep values up to 1,000 characters, others 120.
  Unlabelled containers are folded away; indentation shows nesting. A heading reads `[id] ## text` (Markdown, by its
  level). A heading or link with no title whose children are only plain text takes that text as its name, and the
  text lines are not repeated under it. Items of a web list (`AXList` with subrole `AXContentList`) that are plain
  groups read `[id] - text`, or `[id] -` with their content nested under it.
- Neighbouring plain static texts (no actions, not focused or selected) merge into one `StaticText` line carrying the
  first one's id; a fragment that starts on a lower line than the previous one is joined with `⏎`, others verbatim.
- Open menus (context menus and menu-bar menus) and the app's other sheets, popovers, drawers and dialog or floating
  windows come first, under `Open menus and other windows of this app:`, followed by `Window "title":` and the
  window's tree. Without any, the tree starts directly.
- Password fields (role `AXSecureTextField`, or subrole `AXSecureTextField`) are tagged `password`. desk reads an element's role and subrole before its value, and never requests the value, visible range, attributed text, text markers or selected text of a password field; `select_text`, `paste` into a focused password field, `set_value` and a `value` condition on one fail with `action_failed` instead of reading it.
- After the tree, `Focus: [id]` names the app's focused element (or describes it when it is not in the tree), and
  `Selected text: "…"` quotes its selection when there is one.
- Children outside the window, or outside an enclosing `AXScrollArea` or `AXWebArea`, are not walked. Each container
  that had some gets one note line, `… N more offscreen; scroll to reveal`. Zero-size frames count as offscreen unless
  strictly inside the visible area (Chromium pins scrolled-out elements to the viewport edge with zero height).
- The tree is capped at about 60,000 characters of lines and 6,000 AX elements read (`truncated: true`). The characters
  are shared fairly: siblings that fit are shown whole, and the rest split what is left evenly, so one long list cannot
  starve the containers after it. Every container cut short gets `… N more not shown; the observation size limit was
reached`.
- A web area, or a childless group or scroll area, covering at least 40% of the window with nothing readable inside gets
  `… nothing readable inside; the app may draw this area itself (for example a canvas). Use the screenshot and point targets`.
- Each element's attributes other than its value are read in one batched call, then, unless it is a password field, its value (and a text field's visible range) in a second call; actions and settability only for elements that are walked.
  While desk is subscribed to an app's accessibility notifications, it reuses each element's actions and settability
  from earlier observations until the app posts any notification, which clears them all; without a subscription it
  reads them fresh every time.
  On the first observation of an app desk sets `AXManualAccessibility` and waits up to 1 s for an empty web area to
  fill. Only if that attribute is refused and a web area is still empty does it set `AXEnhancedUserInterface` and wait
  again. Whichever it turned on is set back to off when desk exits; attributes that were already on are left alone.
- With `tree: false` (a screenshot-only request, which needs `screenshot: true`), desk does not walk the tree or read the focus: `tree` is empty, `elements` is 0, and the latest observation's lines stay the diff baseline. Its window and frame are updated for point targets; a different window replaces the observation with an empty one, so index targets need a new tree first. If capture fails here the request fails. When a tree was requested too, a failed capture leaves `screenshot` null and puts the reason in `screenshot_error`; the tree and observation are kept.
- `point` targets are **window-relative points** (origin = window top-left).
  On macOS 14+, the screenshot covers its own `frame`: the window plus the app's menus, popovers and sheets in front of it, so it can reach past the window. On macOS 12.3–13 it covers only the main window.
  It is captured at nominal resolution, so one PNG pixel is about one point; `pixels_per_point` says what it really was.
  To send a `point`, divide PNG pixels by `pixels_per_point`, then add the screenshot `frame` origin minus the observation `frame` origin. `window_id` identifies the observed native window. The JavaScript API requires a screenshot before point actions and invalidates its image mapping when a later observation reports a different process, window ID or frame. This check is shared across JavaScript App objects by the observed bundle ID (or app name when no bundle ID exists), so using a different selector cannot reuse stale coordinates. Multiple instances sharing that identity may require a new screenshot after observing another instance.
- Observe before acting; absent snapshots are rejected. Ids are stable: an element keeps its id across observations of the same window for as long as it is the same AX object, including while it is scrolled out of view for up to 30 observations. When the app replaces an object (a re-render), the new one inherits the id if exactly one old object and exactly one new object have the same role, subrole, identifier, name and ancestry, the old object is gone, and neither sits inside a list, table, outline, row or cell. An inherited id's line is always marked `~` in a diff. Acting on an id whose object is gone looks for that single replacement first and fails with `bad_index` if there is none. A different window starts ids again. `index` in actions means this id, from the latest observation of that app.
- With `diff` (the default) and an earlier observation of the same window, `tree` holds only new lines, prefixed `+ `, and changed ones, prefixed `~ `; `removed` lists ids that disappeared and `diffed` is true. When more than 60% of the lines are new or changed, a selection/state/note line disappears, or no earlier observation is available, `tree` is the whole tree, unprefixed, and `diffed` is false.
- `act` returns as soon as its actions are sent. The next observation of that app (`observe`, or `act` with `observe`) first waits for that app's accessibility notifications to go quiet (other apps' notifications do not count): at least 200 ms after the last action, then until 300 ms pass with no notification, at most 2 s after the action. If desk could not subscribe to the app's notifications it waits until 1 s has passed instead. Then it waits up to 5 s more while the window shows a busy or progress indicator. An observation with no action since the previous one does not wait. A batch of only `wait` actions does not count as an action.
- With `expect`, desk evaluates the condition against the latest observation's ids before the batch. If it already holds, no action is sent, `completed` is 0 and `outcome.status` is `already`. Otherwise, after the batch completes without failure, it polls every 100 ms until the condition holds (`verified`) or `timeout_ms` passes (`unmet`), which is not capped beyond the caller's own request deadline; `detail` states what was last found, e.g. `element 40 is still present`. `gone` holds once the element no longer resolves to a live object at its observed path, `value` compares as the element's value type (text exactly after line-ending and non-breaking-space normalisation, numbers and `true`/`false` numerically), and `window` checks unminimized window and sheet titles. An unknown id fails with `bad_index` before anything is sent. A failed batch carries no outcome; a check that fails after the actions were sent is reported as `failure`.
- A batch stops at the first failed action. `acted.completed` counts each action once its input is sent, even if later cleanup fails; a refused action does not count. The observation or `observation_failure` comes back without losing the completion count.

## Pacing

With `pace: true`, before each `click`, `scroll` and `drag`, desk writes `pointer` with the request's id, the action's index and the global screen point it is about to use (the element's clickable point, window centre for an untargeted scroll, `from` for a drag). It then reads exactly one line, which must be `{"id": <same id>, "cmd": {"type": "arrived"}}`, and only then performs the action. Anything else fails that action with `bad_request`. The QM desktop app uses this to fly its cursor overlay to the point first. Send nothing else while a paced act is running.

## How actions are delivered

- `click` on an index, left button, single: menu items always use `AXPress`. Elements inside a web area, rows, cells and list items, and elements without `AXPress` get a synthetic click, because `AXPress` there fires no pointer events, focus change or selection. Other elements use `AXPress` (no pointer, no focus change).
- The point of a synthetic click on an index is found by hit-testing the centre and four inner points of the element's visible part and taking the first where the app reports the element or one of its descendants. If none of the five probes identifies the target or a descendant, the action fails with `action_failed`; failed, ancestor-only and unrelated hits are insufficient. Transparent containers without a target/descendant hit require an explicit screenshot point. This requirement does not apply to the AXPress path.
- A synthetic-click index target that is offscreen (outside the window or an enclosing scroll or web area) is first sent `AXScrollToVisible`; if it is still offscreen 250 ms later, the action fails with `action_failed`.
- Other clicks, `drag`, `scroll`, `type_text`, `press_key`, and the Cmd+V of `paste`: CGEvents posted to the app's pid (`CGEventPostToPid`). The real pointer does not move. Desk retains intervention protection for direct AX actions and sends target-only synthetic activation only when a dispatch needs synthetic input. Direct AX actions do not activate or deactivate the app. Synthetic activation does not deliberately change the frontmost app. A batch that sends synthetic input retains its normal focus cleanup. Some apps may still ignore these events.
- Background input protects the observed key-focus lease: a process-notification tap suppresses the target's focus-taken notification, releases the matching lease by its theft ID, and suppresses its paired return notification. Nested leases are stacked and released inner-first. External key events misdirected to that target during the lease are forwarded by its process-local keyboard tap to the prior owner; human typing during activation continues, and foreground changes do not stop input. Each synthetic input refreshes foreground and keyboard ownership when no focus lease or activation is in flight. The foreground app is the system-wide accessibility element's focused application; when accessibility reports that there is none, as with a frontmost Chromium or Electron app whose accessibility is off, it is the Process Manager's front process. Any other accessibility failure fails the action before its input is sent. A daemon-lifetime global listen-only tap records human mouse-downs, scrolls and key-downs only for observed apps, resolving each event by window owner before destination PID. Before each action, input to a recently used app waits for five seconds of quiet, restarting on new activity and polling every 250 ms up to 100 seconds. If the app stays busy for 100 seconds, the request fails with a wait-and-retry error. Once quiet, an action fails before dispatch with `The user changed '<App>'. Observe it again before sending more actions.` An observation waits for the same quiet period and clears only activity preceding the capture when successful. Target registration waits for its keyboard tap to be installed before input; focus-protection taps are disabled and removed at scope teardown. Missing lease-release support, tap failure, and registration timeout still stop the batch. Secure Input hides keystrokes from these taps, so while it is on every key event and every new key-focus lease on a background window (keyboard input, real clicks and drags, and `select_text` or `set_value` when they must focus the field) fails before it is sent, with an error naming the process macOS reports as holding Secure Input. Scrolling takes no lease, and plain pointer input to the frontmost app needs none (modifier clicks send key events, so they stop), so those continue, as do accessibility presses and observation. This is not a timer that reactivates the previous app, and it does not prevent arbitrary application window reordering.
- Pointer events at a point where the app's own hit test finds an Open or Save panel drawn by `com.apple.appkit.xpc.openAndSavePanelService` inside the app's window go to that panel's process and window. Keystrokes, `paste` and `set_value` submission go to that process when the app's focused element belongs to it.
- While the app has a menu open (a context or pop-up menu, or a menu-bar menu), only `click` on a menu item by index works (with `AXPress`); other clicks, non-menu `perform` `AXPress` actions, and every action that would send pointer events fail with `action_failed`. Press Escape to close the menu. Nested popup detection checks current children of popup buttons retained from the latest observation, with at most 128 candidate and child checks; unreadable state refuses pointer input, and exceeding this bound remains unsupported even after another observation. Newly created or previously unobserved popup buttons require a fresh observation.
- Between actions of one `act`, except next to a `wait`, desk waits until the app has sent no accessibility notification (focus, value, selection, menu, window, layout, creation) for 120 ms, at least 60 ms and at most 800 ms, so a later action sees the UI an earlier one opened.
- `type_text` sends each character with the key code and Shift/Option flags that type it on the user's current keyboard layout, plus the character itself. `\n`, `\r\n` and `\r` press Return and `\t` presses Tab. Characters the layout cannot type (emoji, other scripts, dead-key accents) are sent as text on key code 0.
- `paste` puts the text on the general pasteboard (plain text, plus HTML for `markdown` and `html`; markdown is converted to HTML), marked `org.nspasteboard.TransientType` so clipboard managers skip it, and presses Cmd+V. The data is written eagerly before the shortcut, so the receiving app can read it without waiting for a callback from desk. A clipboard read is not taken as proof of delivery. desk restores the previous clipboard only after the app's focused field shows its previous text with the pasted text (the plain text, or for `markdown` and `html` also the text of the HTML) inserted exactly at the selection; only line endings and non-breaking spaces are normalised. Otherwise (the field never shows the text within 3 s, the focused field's text cannot be read, a failure while sending Cmd+V, or cancellation or interruption after it) the action fails with `action_failed`, desk's text stays on the clipboard and the previous clipboard is not restored, so a late paste cannot insert the user's clipboard. If the clipboard changes for another reason meanwhile, desk keeps that new content and fails with `paste_conflict`, because the app may have pasted it instead. If the clipboard holds a concealed item (`org.nspasteboard.ConcealedType`, which password managers use), `paste` fails without touching the clipboard.
- `click` holds `modifiers` and keeps the button down for `hold_ms`. `press_key` holds the key for `hold_ms`.
- `scroll` by pages first scrolls the enclosing scroll area (of the target element, or at the target point or window centre) without pointer events: its `AXScroll…ByPage` action for whole pages, else by moving its scroll bar by 85% of the visible part per page. Otherwise, and for `pixels`, it sends pixel wheel events in 120 px steps; a page is 85% of the target element's height (or width), else the window's.
- `select_text` accepts nonempty native text or an exact excerpt of an observed Markdown body, excluding structural tree indentation. Matches in `AXValue` and observed Markdown are combined after filtering by adjacent `prefix` and `suffix` within each representation, then deduplicated by native UTF-16 range; exactly one range is required. Renderer provenance maps escaped text and link labels without interpreting literal Markdown, and generated syntax or link destinations alone cannot select text. A SHA-256 fingerprint of the full native value invalidates its observed mapping when the value changes and requires another observation. Mapping allocations have a 1 MiB aggregate observation budget; controls exceeding it use the plain-text observation fallback. It checks that `AXSelectedTextRange` is writable before focusing the element, verifies focus and unchanged text, then selects the match or places a caret before or after it. Unsupported selection, ambiguous matches and failed focus return an error without writing a selection.
- `set_value` fails unless `AXValue` is settable. It writes the value as the type the element holds: a number (`true`/`false` count as 1/0) or boolean, a date, or otherwise a string. Dates use the system’s short date/time format, with seconds included when the control exposes them (full month name and year for month/year controls), changing only the components exposed by the control. Invalid dates and changes that would normalize a preserved component are refused before mutation. Text fields are focused and their focus is verified before writing; interruption is checked immediately before the value write. After the write desk reads the value back for up to 2 s (the observation settle limit) and fails unless it holds the written value (compared as in `expect`, dates to the second); the message says what the element reads instead, or that it could not be read back. Password fields are refused. Only with `submit: true` desk then sends `AXConfirm`, or Return when the element lacks it and still has keyboard focus. `perform` validates its name against the element’s current AX actions before running it. The primary `Press` action is omitted from observation text because `click` already invokes it; secondary actions remain listed.

## App access

All installed apps are available subject to macOS permissions. Observation and control require Accessibility; screenshots also require Screen Recording.

On macOS 14 and later, screenshots use display-relative crops of the selected window and associated transients. Windows outside the current Space are refused; portions outside all displays remain transparent.
