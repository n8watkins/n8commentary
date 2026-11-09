# N8 Commentary

Desktop **0.7.0**, Chrome extension **0.7.0**, wire protocol **2**. Private development release.
The compatibility and package allowlist are in `release.json`. Keep desktop and extension
versions compatible; an incompatible protocol must report an error rather than claim readiness.

## Commentary workflow

Start Commentary from N8 Tray, or use `start-n8commentary.bat` for its own tray icon.
Commentary starts OBS if needed (minimized, so its window is one click away; the panel's **Open OBS** brings it forward); it never starts recording or streaming. 
The Chrome extension connects by itself when Chrome starts and stays connected: while Commentary is stopped its native host waits, and it attaches as soon as Commentary starts, so F7 works without opening the popup.
The popup is a status view; opening it never selects, pauses or cues a video.

- **F7: cue the current YouTube video.** Validate the current video, pause it, enter the
  configured reacting scene, and establish the cue. Do not press it while browsing an
  unrelated foreground application; the extension must identify a focused YouTube video.
- **F8: watch/react.** From a fresh cue, enter watching, wait for the transition, then play.
  Next press pauses before switching to reacting. Later watch/react cycles preserve manual
  pause intent rather than resuming a video the user had already paused.
- Switching to another application does not replace the cue. Navigation/autoplay that changes
  the selected video's identity invalidates it. Cue the new video deliberately with F7.
- Play/Pause in the popup controls YouTube only. Reconnect repairs the desktop connection; it
  must not silently choose another video, resume playback, or change the OBS scene.
- Closing OBS stops Commentary. Stopping Commentary leaves OBS open and does not resume video.
- A WebSocket outage is different from an OBS process exit: show the connection failure and
  recover the connection without treating an unverified player as ready.

F7 also means caret browsing in Chrome when Commentary is not owning that global shortcut.
Shortcut registration conflicts are surfaced rather than silently falling back to another key.

## How it stays responsive

- The controller keeps one OBS WebSocket connection open for its whole life, subscribed to scene, scene collection, transition and exit events, and reconnects with backoff (0.5 s doubling to 10 s) when OBS's server goes away.
  A WebSocket outage releases F8 but keeps the cue, which is checked again when the connection is back.
- F7 and F8 are handled the moment Windows delivers them: the supervisor sends each press to the controller at once on one persistent, authenticated pipe connection, and the controller pushes every status change back on it.
- A press during a scene transition is queued (one press) and runs when the transition finishes; the popup and tray say so. A press that cannot act says why.
- OBS and the controller are watched by their exit events; nothing is polled while Commentary runs.
- `runtime\state.json` is written only when the status changes, and a failed write (another process holding the file) is retried instead of stopping the controller.
  Controller crashes and anything it prints to stderr land in `logs\controller.log` and `logs\n8commentary.log`.

## Settings and OBS capture

`config/settings.json` is local and ignored by Git. First start copies `config/settings.example.json`.
Restart Commentary after changing its settings.

| Setting | Meaning |
| --- | --- |
| `obsExecutable` | Full OBS executable path |
| `sceneCollection` | Required scene collection |
| `watchingScene` | Scene displaying the chosen video |
| `reactingScene` | Commentary scene |
| `obsStartupTimeoutSeconds` | Time for the OBS process to appear |

The default names preserve Civic Skeptic, watching, and reacting. OBS WebSocket port/password
are read locally from OBS's configuration and never included in the extension or release package.
OBS owns grayscale footage, overlays, microphone routing, recording, and streaming.

**Scene names alone cannot establish capture correctness.** Configure the watching scene's
window/display capture to show the intended Chrome window. Before a real session, make a short
test recording: cue a recognizable video, watch, react, return, and verify picture, audio,
microphone, and transition order. Commentary does not automatically rebind OBS capture sources
to arbitrary Chrome tabs. Selecting a different window requires checking the capture arrangement.

Run `node check-setup.cjs` for a read-only report of scene sources and recording/streaming
state. It does not print the OBS password or claim that the captured pixels/audio are correct.

## Install, repair, rollback and remove

Node.js 22 or later is required. Load `chrome-extension/` as an unpacked extension, then run in Windows PowerShell:

```powershell
.\install.ps1
```

The manifest's `key` pins the extension ID to `ggmcpgmebandljdfobaooadpmmeodnpp` (also in `release.json`), wherever the folder is loaded from, so `-ExtensionId` is only needed for a differently keyed build.
The matching private key is not in the repository; it is only needed to pack a `.crx`.

The installer stages a complete allowlisted payload, compiles the native launcher, then changes
the per-user Chrome registration. Installed adapters run from unique version directories under
`%LOCALAPPDATA%\N8Commentary\versions`, not directly from mutable repository host code.
The previous payload/manifest is retained. A failed activation restores the old registration.
The source checkout and local settings are never deleted by installation.

The adapter's `launcher.txt` specifies the Node executable, installed host, and **ControllerRoot**.
By default the controller runs from that same stable installed payload. The launcher passes
its location as `N8_COMMENTARY_CONTROLLER_ROOT`. N8 Tray discovers it through the ignored
`config/install-location.json` mirror; desktop tools can read the canonical
`%LOCALAPPDATA%\N8Commentary\install-state.json`. Local settings migrate separately from a
previous installation or the source checkout and never become part of a ZIP release.
Developers can explicitly use `-DevelopmentRoot <checkout-directory>` to link an adapter to
a development controller. Do not run competing copies in the same Windows session.

Ordinary installed runtime no longer depends on the checkout's location. After moving a
development controller, or to repair/update an installed payload, run from the current source:

```powershell
.\install.ps1 -Repair
# Supply -ExtensionId again when there is no prior installation receipt.
.\uninstall.ps1 -Rollback
.\uninstall.ps1
# Optional: close Commentary/native Chrome connection first, then remove installed payloads:
.\uninstall.ps1 -RemoveFiles
```

Rollback restores the previous native-host registration and recorded installed controller
location, not extension source files. Restore compatible desktop and extension versions together.
Uninstall unregisters only this
installation's host; it does not remove Chrome's extension, OBS, or the source checkout.

Install/uninstall use hidden desktop workers so regular Chrome sees the files outside an MSIX
caller's virtualized LocalAppData. To receive synchronous uninstall errors, run
`uninstall.ps1 -DesktopWorker` in a regular PowerShell window. Stage/compile-only verification
does not install or touch Chrome registration:

```powershell
.\install.ps1 -ExtensionId <ID> -StageOnly <new-empty-destination>
```

## Local security boundary

The native host adapter and supervisor use separate session capabilities and protocol negotiation.
Capabilities stay on the desktop; they are not sent to extension UI code, embedded in source,
or printed to logs. Runtime files, selected video titles/IDs, and local settings are not release
files. A same-user process with full access to local files remains within the user's trust
boundary; a private extension is not a sandbox for hostile local software.

`n8commentary.ps1` owns shortcut registration and its Node child. `service.cjs` owns cue state,
playback intent, and OBS operations; `host.cjs` is a native-message adapter. N8 Hotkeys and the
retired Clips module are not dependencies. N8 Tray is a lifecycle/status client.

## Private packaging and verification

```powershell
.\package.ps1 -OutputPath <new-private-archive.zip>
```

Packaging uses `release.json`'s explicit file allowlist. It excludes runtime, logs, local settings,
credentials, tests, and signing material. Packaging does not publish or upload anything. Keep
the repository private. For invited Chrome Web Store testers, use **Private**, not **Unlisted**.
Recipients can inspect installed JavaScript; credentials must remain outside it. Decide an
appropriate license before distributing beyond the agreed private test group.

Run the root `tools/ci.ps1` for PowerShell parsing/lint/tests, JavaScript tests, and launcher
compilation. Native service tests use a stub OBS server and do not operate the user's recording.
Normal-profile extension loading, physical F7/F8, real OBS lifecycle, capture correctness, and
appearance at the user's scaling still require acceptance checks. Automated success is not a
claim that the exact production Chrome/OBS session was exercised.

## Changelog

- 0.7.0 (2026-11-09): The extension connects when Chrome starts, when it is installed or reloaded, and when its worker starts, and reconnects with backoff (1 s doubling to 60 s, plus a one-minute alarm).
  The native host waits while Commentary is stopped and attaches when it starts, instead of exiting.
  The popup is a pushed status view laid out as Status, Cued video and Session, with a label for every operation, errors cleared by the next successful action, notices for queued presses, and the system light or dark theme.
  The manifest key pins the extension ID; install.ps1 uses it by default. Proper 16/32/48/128 px icons replace one 89 KB image.
- 0.6.0 (2026-11-09): One persistent, event-driven OBS connection with reconnect and backoff, instead of a new authenticated connection every 1.5 s.
  F7/F8 are sent from the hotkey handler at once on one persistent supervisor link; a press during a transition is queued, and an ignored press says why.
  OBS and the controller are watched by exit events, not polled.
  `state.json` is written only on change, a write blocked by a reader is retried instead of crashing the controller, stale temporary files are removed at start, and crashes and the controller's stderr are logged.
  OBS starts minimized instead of hidden; N8 Tray's Commentary panel has **Open OBS**.
  The runtime folder is protected in-process instead of by a PowerShell child on every start.
- 0.5.0 (2026-11-06): First private release in N8 Tray.
