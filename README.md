# N8 Commentary

Desktop **0.11.0**, Chrome extension **0.11.0**, wire protocol **2**, Traybay contract **3**.
`release.json` holds the versions, the pinned extension ID and the file list of a tester ZIP.
An extension and desktop on different protocols report an error instead of claiming to be ready.

## How you use it

Start Commentary from Traybay, or run `start-n8commentary.bat` for its own tray icon.
Commentary starts OBS if needed, minimized so its window is one click away (the tray panel's **Open OBS** brings it forward); it never starts recording or streaming.
The Chrome extension connects by itself when Chrome starts and stays connected.
While Commentary is stopped, its native host waits and attaches as soon as Commentary starts, so F7 works without opening the popup.
The popup is a status view; opening it never selects, pauses or cues a video.

- **F7 cues the YouTube video in the focused Chrome tab.**
  It checks the video, pauses it, switches OBS to the reacting scene and remembers the video.
  Chrome must be in front with a YouTube video; F7 elsewhere only shows a notice.
- **F8 switches between watching and reacting.**
  After a fresh cue it switches OBS to watching, waits for the transition, then plays.
  The next press pauses before switching to reacting.
  Later presses keep a pause you made yourself instead of resuming the video.
- Switching to another app keeps the cue.
  Navigating or autoplaying to another video in the cued tab drops it; press F7 on the new video.
- The popup's Play and Pause control YouTube only.
  **Reconnect** checks the desktop connection; it never picks another video, resumes playback or changes the OBS scene.
- Closing OBS stops Commentary.
  Stopping Commentary leaves OBS open and does not resume the video.
- An outage of OBS's WebSocket server is not an OBS exit: F8 is released, the cue is kept, and both come back when the connection does.

F7 and F8 are the default keys; `cueKey` and `toggleKey` in the settings change them (for example `Ctrl+Alt+F7`).
The cue key is taken only while Chrome is the app in front (`cueKeyOnlyInChrome`, on by default), so F7 keeps working in Office, debuggers and every other app; in Chrome it is Commentary's, not caret browsing.
The watch/react key is taken only while a video is cued.
If another app already owns a key, Commentary says so instead of quietly using another key.

## Traybay (contract 3)

Commentary follows the Traybay contract (`spec/contract-v3.md` in the public `n8watkins/traybay` repository, v0.8.0 and later), so Traybay finds, shows and controls it without Commentary-specific code.
It speaks contract 3 only; Traybay is Windows-only.

- **Manifest.** `install.ps1` writes `%LOCALAPPDATA%\Traybay\modules\n8commentary.json` (or the folder in `TRAYBAY_MODULES_DIR`), pointing at this folder, with `"contract": 3`; `uninstall.ps1` removes it when it points here.
  The folder can be anywhere: nothing assumes a particular parent folder.
- **Status file.** While it runs, the supervisor writes `%LOCALAPPDATA%\Traybay\run\n8commentary.status.json` (or the folder in `TRAYBAY_RUN_DIR`) on every status change and every 5 s, with `"contract": 3`.
  States: `starting` (connecting to OBS), `ready`, `degraded` (OBS not answering after a minute, the Chrome extension not connected, or an error, with the reason), `busy` (stopping).
  Components: OBS, the Chrome extension, the cue key and the watch/react key, each registered, waiting or taken by another app.
  Resources: the supervisor, the Node controller and, when Commentary started it, OBS, with memory and CPU.
  The native messaging host is Chrome's child, so it is counted under Chrome; the Chrome extension line names its memory.
- **Stop and actions.** `n8commentary.ps1 -Stop` asks the running Commentary to stop through its named event and exits 0 once it has (OBS stays open); `-Restart` stops and starts it again; `-OpenObs` brings OBS's window forward.
- **One icon.** The tray icon shows only when Commentary runs on its own: it reads Traybay's lease (`host.json` in the same folder, contract 3 only) at start and every 5 s, hides while the lease lists Commentary, and comes back within about 15 s after Traybay quits.
  `-NoTray` still starts it without the icon.

`tools\probe-commentary.ps1` in the repository runs the conformance kit's `check` and `probe` against a scratch copy with the kit's test tray, and checks that `install.ps1` removes a contract 2 manifest; CI runs it on Windows.

## How it stays responsive

- The controller keeps one OBS WebSocket connection open for its whole life, subscribed to scene, scene collection, transition and exit events.
  It reconnects with backoff (0.5 s doubling to 10 s) when OBS's server goes away.
- F7 and F8 are handled the moment Windows delivers them: the supervisor sends each press to the controller at once on one persistent, authenticated pipe connection, and the controller pushes every status change back on it.
- A press during a scene transition is queued (one press) and runs when the transition finishes; the popup and the tray say so.
  A press that cannot act says why.
- OBS and the controller are watched by their exit events; nothing is polled while Commentary runs.
- `runtime\state.json` is written only when the status changes (Traybay's status file also refreshes every 5 s, with memory and CPU), and a write blocked by another process is retried instead of stopping the controller.
- Controller crashes and anything it prints to stderr land in `logs\controller.log` and `logs\n8commentary.log`.

## Settings and OBS capture

`config\settings.json` is local and ignored by Git; the first start copies `config\settings.example.json`.
Traybay's **Open Settings** opens this file.
Restart Commentary after changing it.

| Setting | Meaning |
| --- | --- |
| `obsExecutable` | Full path of `obs64.exe` |
| `sceneCollection` | The OBS scene collection Commentary needs |
| `watchingScene` | The scene that shows the video |
| `reactingScene` | The commentary scene |
| `obsStartupTimeoutSeconds` | How long OBS may take to appear after Commentary starts it |
| `cueKey` | The cue key, `F7` by default; modifiers `Ctrl`, `Alt`, `Shift`, `Win` joined with `+` |
| `toggleKey` | The watch/react key, `F8` by default |
| `cueKeyOnlyInChrome` | Take the cue key only while Chrome is in front (`true` by default) |

The defaults are the Civic Skeptic collection with the `watching` and `reacting` scenes.
The OBS WebSocket port and password are read from OBS's own settings when Commentary connects; they are never logged, sent to the extension or packaged.
OBS owns grayscale footage, overlays, microphone routing, recording and streaming.

**Scene names alone do not prove the capture is right.**
Set the watching scene's window or display capture to the Chrome window you use.
Before a real session, make a short test recording: cue a recognizable video, watch, react, return, and check picture, audio, microphone and transition order.
Commentary does not rebind OBS capture sources to Chrome tabs; a different window needs a new capture arrangement.

`node check-setup.cjs` prints a read-only report of the scene sources and whether OBS is recording or streaming.
It does not print the OBS password, and it cannot tell whether the captured pixels and audio are right.

## Install, update and remove

Commentary runs from this folder.
Traybay starts this folder's `n8commentary.ps1`, its settings are this folder's `config\settings.json`, and Chrome's native messaging host runs this folder's `host.cjs`.
Editing a file here takes effect at the next start; there is no separate installed copy.

Node.js 22 or later is required.
Load `chrome-extension\` as an unpacked extension in `chrome://extensions`, then run in your own Windows PowerShell:

```powershell
.\install.ps1
```

It compiles `native\native-launcher.exe`, writes `native\native-host.json` and points one per-user registry value (`HKCU\Software\Google\Chrome\NativeMessagingHosts\dev.n8builds.commentary`) at it.
It also writes Traybay's manifest (above).
Nothing is elevated, and nothing outside this folder, that value and the manifest is written.
Updating from 0.10.1 or earlier: `install.ps1` also removes what that release wrote under the old name, namely the contract 2 manifest, the old Chrome native host registration and the old native host file.
Then open `chrome://extensions` and reload the unpacked extension, because the extension and the host now use the new host name and must change together (until it is reloaded, the old extension asks for a host that is gone).
Run it again after moving the folder or updating Node; a launcher Chrome is using is moved aside and replaced.

The manifest's `key` pins the extension ID to `ggmcpgmebandljdfobaooadpmmeodnpp` wherever the folder is loaded from, so `-ExtensionId` is only needed for a build with a different key.
The matching private key is not in the repository; it is only needed to pack a `.crx`.

Commentary 0.5.0 ran from versioned copies under `%LOCALAPPDATA%\N8Commentary`.
`install.ps1` retires that copy: settings edited there are kept (copied here, or saved as `config\settings.from-old-install.json` when this folder already has different ones), and the folder goes to the Recycle Bin once nothing runs from it.

To remove the Chrome registration and the launcher:

```powershell
.\uninstall.ps1
```

It leaves this folder's code and settings, OBS and the Chrome extension alone.

## Local security boundary

The native host and the supervisor each get their own 256-bit session token from `runtime\endpoint.json`, whose folder only you and SYSTEM can read.
The tokens stay on the desktop: they are never sent to the extension, written into source or logged.
The extension can only talk to YouTube tabs and this native host.
The controller listens on a named pipe, not a network port; OBS is reached on `127.0.0.1`.
While a video is cued, its title and ID are in `runtime\state.json` for Traybay; they are cleared when Commentary stops.
A process running as you with full access to your files is inside your trust boundary; an unpacked extension is not a sandbox against it.

`n8commentary.ps1` and `supervisor.cs` own the hotkeys and start the Node controller.
`service.cjs` owns the cue, playback intent and OBS operations; `host.cjs` only relays between Chrome and the controller.
N8 Hotkeys is not a dependency, and Traybay only starts, stops and shows Commentary.

## Tester ZIP and checks

```powershell
.\package.ps1 -OutputPath <new-archive.zip>
```

The ZIP holds exactly the files listed in `release.json`: no runtime data, logs, local settings, keys or tests.
A tester unzips it, loads its `chrome-extension\` folder and runs its `install.ps1`, so it runs from wherever it was unzipped, like this checkout.
Nothing is uploaded or published; "private" here only means not published.

The repository's CI (`.github\workflows\ci.yml`, on a GitHub Windows runner) runs the PowerShell parse check and lint, the Pester packaging tests, the JavaScript tests (`node --test`), the native launcher compilation, a text check (`tools\check-text.mjs`: no em dash, and the old Traybay name only in the few places that retire it) and the conformance probe against the Traybay kit (v0.8.0).
The controller tests use a stub OBS and never touch a real recording.
Loading the extension in your normal Chrome profile, pressing the real F7 and F8, the real OBS lifecycle, capture correctness and the look at your display scaling still need a hands-on check.

## Changelog

- 0.11.0 (2026-12-07): Moves from Traybay's contract 2 to contract 3 and its names: the runtime and modules folders are `%LOCALAPPDATA%\Traybay\run` and `modules` (`TRAYBAY_RUN_DIR`, `TRAYBAY_MODULES_DIR`), the manifest and status file say `"contract": 3`, and a lease for another contract is ignored.
  The Chrome native messaging host is now `dev.n8builds.commentary`, in the extension and in `install.ps1` together; the installer removes the old registration, the old host file and the contract 2 manifest.
  Reload the unpacked extension after updating.
  The old tray's `modular.json` is gone.
- 0.10.1 (2026-11-09): Ten seconds after start the supervisor collects startup's memory once and trims its working set (about 119 MB to 23 MB working set; private memory about 84 MB).
- 0.10.0 (2026-11-09): Follows the Traybay contract v2: `install.ps1` installs the manifest, the supervisor writes the status file with its components and the memory and CPU of every process it owns, `-Stop`, `-Restart` and `-OpenObs` work as declared actions, and the tray icon follows Traybay's host lease instead of only `-NoTray`.
  The native host tells the controller its process id, so the Chrome extension line can name its memory.

- 0.9.0 (2026-11-09): Keys come from the settings (`cueKey`, `toggleKey`) and every message names them; the cue key is registered only while Chrome is in front (a foreground event hook), so F7 is no longer taken from every other app.
  Traybay's Commentary panel shows only what Start does and the keys while stopped, and OBS, Chrome and what to press while running.
- 0.8.0 (2026-11-09): One root.
  Commentary runs from this folder (Traybay starts it here, settings live here, and Chrome's host runs this folder's `host.cjs`); the versioned payloads under `%LOCALAPPDATA%\N8Commentary`, the installation receipt, rollback, the install-location pointer and the hidden WMI "desktop worker" are gone.
  `install.ps1` and `uninstall.ps1` run directly and synchronously in your own PowerShell, and `install.ps1` retires the old installed copy (keeping its settings).
  Traybay finds a running Commentary by its mutex, whatever folder it runs from, and force-stops one it manages when it does not stop within 12 s.
- 0.7.0 (2026-11-09): The extension connects when Chrome starts, when it is installed or reloaded, and when its worker starts, and reconnects with backoff (1 s doubling to 60 s, plus a one-minute alarm).
  The native host waits while Commentary is stopped and attaches when it starts, instead of exiting.
  The popup is a pushed status view laid out as Status, Cued video and Session, with a label for every operation, errors cleared by the next successful action, notices for queued presses, and the system light or dark theme.
  The manifest key pins the extension ID; install.ps1 uses it by default.
  Proper 16/32/48/128 px icons replace one 89 KB image.
- 0.6.0 (2026-11-09): One persistent, event-driven OBS connection with reconnect and backoff, instead of a new authenticated connection every 1.5 s.
  F7/F8 are sent from the hotkey handler at once on one persistent supervisor link; a press during a transition is queued, and an ignored press says why.
  OBS and the controller are watched by exit events, not polled.
  `state.json` is written only on change, a write blocked by a reader is retried instead of crashing the controller, stale temporary files are removed at start, and crashes and the controller's stderr are logged.
  OBS starts minimized instead of hidden; Traybay's Commentary panel has **Open OBS**.
  The runtime folder is protected in-process instead of by a PowerShell child on every start.
- 0.5.0 (2026-11-06): First private release in Traybay.
