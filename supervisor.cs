// N8 Commentary supervisor runtime (compiled by n8commentary.ps1).
//
// Owns the F7/F8 RegisterHotKey registrations and acts on WM_HOTKEY at once
// in WndProc: the press is sent to the controller on one persistent,
// authenticated pipe connection, never on a timer. The controller pushes
// every status change back on the same connection; registration follows
// it. OBS and the controller are watched with Process.Exited, the stop and
// mode requests with registered waits. One 5 s timer serves N8 Tray's
// contract: it refreshes the status file (with the resources of every process
// Commentary owns) and reads the host lease, which decides whether the
// standalone tray icon shows.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

public class N8CommentaryWindow : Form {
    public const int CueId = 7;
    public const int ToggleId = 8;
    private const int WM_HOTKEY = 0x0312;
    private const uint MOD_NOREPEAT = 0x4000;

    [DllImport("user32.dll", SetLastError = true)] public static extern bool RegisterHotKey(IntPtr window, int id, uint modifiers, uint key);
    [DllImport("user32.dll")] public static extern bool UnregisterHotKey(IntPtr window, int id);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] private static extern bool SetProcessWorkingSetSize(IntPtr process, IntPtr minimum, IntPtr maximum);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    private delegate void WinEventProc(IntPtr hook, uint eventType, IntPtr window, int objectId, int childId, uint thread, uint time);
    [DllImport("user32.dll")] private static extern IntPtr SetWinEventHook(uint eventMin, uint eventMax, IntPtr module, WinEventProc callback, uint processId, uint threadId, uint flags);
    [DllImport("user32.dll")] private static extern bool UnhookWinEvent(IntPtr hook);
    private const uint EVENT_SYSTEM_FOREGROUND = 3;

    // "F7", "Ctrl+Alt+F7", "Shift+F8": modifiers for RegisterHotKey and the
    // virtual key. False for anything else.
    public static bool TryParseKey(string text, out uint modifiers, out uint key) {
        modifiers = 0;
        key = 0;
        if (string.IsNullOrEmpty(text)) { return false; }
        string[] parts = text.Split('+');
        for (int i = 0; i < parts.Length - 1; i++) {
            switch (parts[i].Trim().ToLowerInvariant()) {
                case "alt": modifiers |= 0x1; break;
                case "ctrl": modifiers |= 0x2; break;
                case "shift": modifiers |= 0x4; break;
                case "win": modifiers |= 0x8; break;
                default: return false;
            }
        }
        Keys parsed;
        string name = parts[parts.Length - 1].Trim();
        if (name.Length == 1 && char.IsDigit(name[0])) { name = "D" + name; }
        if (!Enum.TryParse(name, true, out parsed) || parsed == Keys.None || (parsed & Keys.Modifiers) != 0) { return false; }
        key = (uint)parsed;
        return true;
    }

    // ---- logging (shared with n8commentary.ps1) ----
    private static readonly object logLock = new object();
    public static string LogPath = "";
    public static void Log(string message) {
        if (string.IsNullOrEmpty(LogPath)) { return; }
        lock (logLock) {
            try {
                FileInfo info = new FileInfo(LogPath);
                if (info.Exists && info.Length > 1024 * 1024) { File.Copy(LogPath, LogPath + ".1", true); File.WriteAllText(LogPath, ""); }
                File.AppendAllText(LogPath, DateTime.Now.ToString("o") + " " + message + Environment.NewLine, new UTF8Encoding(false));
            } catch (IOException) {
            } catch (UnauthorizedAccessException) {
            }
        }
    }

    public static bool IsChromeForeground() {
        try {
            uint id;
            GetWindowThreadProcessId(GetForegroundWindow(), out id);
            return Process.GetProcessById((int)id).ProcessName.Equals("chrome", StringComparison.OrdinalIgnoreCase);
        } catch (ArgumentException) { return false; } catch (InvalidOperationException) { return false; }
    }

    // ---- settings from n8commentary.ps1 ----
    public string RuntimePath = "";
    public string ConfigPath = "";
    public string IconPath = "";
    public uint CueKey = 0x76;      // F7
    public uint CueModifiers = 0;
    public uint ToggleKey = 0x77;   // F8
    public uint ToggleModifiers = 0;
    public string CueKeyName = "F7";
    public string ToggleKeyName = "F8";
    // The cue key does something only with a YouTube video in front in
    // Chrome, so by default it is registered only while Chrome is the
    // foreground app: everywhere else (Office, debuggers) the key works as
    // usual. Followed by a foreground event hook, not a timer.
    public bool CueOnlyInChrome = true;
    // Replaceable in tests (what is in front of the test run is not known).
    public Func<bool> ChromeInFront = IsChromeForeground;
    // Tests: pretend registration works without touching the real keys.
    public bool DryRunHotkeys = false;

    // ---- state ----
    public string StopReason = "requested";
    public volatile bool LinkConnected = false;
    public Dictionary<string, object> LastStatus;
    public int StatusCount = 0;
    public readonly List<string> Sent = new List<string>();
    private string pipeName;
    private string token = "";
    private Process child;
    private Process obs;
    private NotifyIcon tray;
    private ToolStripMenuItem statusItem;
    private ToolStripMenuItem disarmItem;
    private bool cueRegistered, cueWanted, cueErrorSent, toggleRegistered;
    private WinEventProc foregroundProc;
    private IntPtr foregroundHook = IntPtr.Zero;
    private bool stopping;
    private Thread linkThread;
    private NamedPipeClientStream stream;
    private readonly object streamLock = new object();
    private readonly List<RegisteredWaitHandle> waits = new List<RegisteredWaitHandle>();
    private System.Windows.Forms.Timer obsStartTimer;

    // ---- N8 Tray contract v2 (contract.cs) ----
    public const string ContractId = "n8commentary";
    public string Version = "";
    private bool managed;
    private string leaseState = N8Lease.Own;
    private N8Lease lease;
    private N8ProcessSampler sampler;
    private string statusPath;
    private string lastContractState = "";
    private System.Windows.Forms.Timer contractTimer;
    private DateTime startedUtc = DateTime.UtcNow;
    public string LeaseState { get { return leaseState; } }
    public bool IconVisible { get { return tray != null && tray.Visible; } }

    public N8CommentaryWindow() {
        ShowInTaskbar = false;
        FormBorderStyle = FormBorderStyle.None;
        WindowState = FormWindowState.Minimized;
        Opacity = 0;
    }

    // A tool window: never in Alt+Tab or the taskbar.
    protected override CreateParams CreateParams {
        get {
            CreateParams cp = base.CreateParams;
            cp.ExStyle |= 0x80;
            return cp;
        }
    }

    // ---- lifecycle ----

    // The controller child: its stderr goes to the log line by line, and its
    // exit stops the supervisor with the exit code recorded.
    public void AttachController(Process process) {
        child = process;
        child.EnableRaisingEvents = true;
        child.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e) {
            if (!string.IsNullOrEmpty(e.Data)) { Log("controller stderr: " + e.Data); }
        };
        child.BeginErrorReadLine();
        child.Exited += delegate {
            int code = -1;
            try { code = child.ExitCode; } catch (InvalidOperationException) { }
            Log("Controller exited with code " + code);
            Stop("controller-exited");
        };
        linkThread = new Thread(LinkLoop);
        linkThread.IsBackground = true;
        linkThread.Name = "Commentary controller link";
        linkThread.Start();
    }

    // OBS: found once (it may still be starting), then watched by its Exited
    // event. Not appearing within the startup timeout stops Commentary.
    public void WatchObs(int startupTimeoutSeconds) {
        DateTime deadline = DateTime.UtcNow.AddSeconds(startupTimeoutSeconds);
        if (TryAttachObs()) { return; }
        obsStartTimer = new System.Windows.Forms.Timer();
        obsStartTimer.Interval = 250;
        obsStartTimer.Tick += delegate {
            if (TryAttachObs()) { obsStartTimer.Stop(); return; }
            if (DateTime.UtcNow > deadline) { obsStartTimer.Stop(); Stop("obs-start-failed"); }
        };
        obsStartTimer.Start();
    }

    private bool TryAttachObs() {
        Process[] found = Process.GetProcessesByName("obs64");
        if (found.Length == 0) { return false; }
        obs = found[0];
        for (int i = 1; i < found.Length; i++) { found[i].Dispose(); }
        try {
            obs.EnableRaisingEvents = true;
            obs.Exited += delegate { Log("OBS closed"); Stop("obs-closed"); };
            if (obs.HasExited) { Stop("obs-closed"); }
        } catch (Exception error) {
            Log("Could not watch OBS: " + error.Message);
            return false;
        }
        return true;
    }

    // Named events from N8 Tray: stop, and managed (hide the icon) or
    // standalone (show it).
    public void WatchEvents(EventWaitHandle stopEvent, EventWaitHandle managedEvent, EventWaitHandle standaloneEvent) {
        Watch(stopEvent, delegate { Stop("requested"); }, true);
        Watch(managedEvent, delegate { SetManaged(true); }, false);
        Watch(standaloneEvent, delegate { SetManaged(false); }, false);
    }

    private void Watch(WaitHandle handle, MethodInvoker action, bool once) {
        waits.Add(ThreadPool.RegisterWaitForSingleObject(handle, delegate { OnUi(action); }, null, Timeout.Infinite, once));
    }

    public void Stop(string reason) {
        OnUi(delegate {
            if (stopping) { return; }
            stopping = true;
            StopReason = reason;
            WriteContractStatus();
            Close();
        });
    }

    private void OnUi(MethodInvoker action) {
        if (IsDisposed) { return; }
        if (!IsHandleCreated || !InvokeRequired) { action(); return; }
        try { BeginInvoke(action); } catch (InvalidOperationException) { } // includes ObjectDisposedException
    }

    protected override void OnFormClosed(FormClosedEventArgs e) {
        Shutdown();
        base.OnFormClosed(e);
    }

    // Runs once, from OnFormClosed or Dispose (a form closed without ever
    // being shown is disposed without FormClosed).
    private bool shutDown;
    private void Shutdown() {
        if (shutDown) { return; }
        shutDown = true;
        stopping = true;
        foreach (RegisteredWaitHandle wait in waits) { wait.Unregister(null); }
        waits.Clear();
        if (obsStartTimer != null) { obsStartTimer.Dispose(); }
        if (contractTimer != null) { contractTimer.Dispose(); contractTimer = null; }
        if (foregroundHook != IntPtr.Zero) { UnhookWinEvent(foregroundHook); foregroundHook = IntPtr.Zero; }
        ReleaseKeys();
        // The controller publishes the final status with this reason.
        SendControl("{\"type\":\"control\",\"action\":\"stop\",\"reason\":\"" + StopReason + "\"}");
        if (tray != null) { tray.Visible = false; tray.Dispose(); tray = null; }
    }

    protected override void Dispose(bool disposing) {
        if (disposing) {
            Shutdown();
            lock (streamLock) { if (stream != null) { stream.Dispose(); stream = null; } }
            if (obs != null) { obs.Dispose(); obs = null; }
        }
        base.Dispose(disposing);
    }

    // ---- standalone tray icon ----
    // Shown only when Commentary runs on its own: not with -NoTray, not while
    // N8 Tray's mode event says it manages Commentary, and not while the host
    // lease lists Commentary (or, at start, while a host may still be coming).
    public void CreateTrayIcon(bool managedAtStart) {
        managed = managedAtStart;
        tray = new NotifyIcon();
        try { tray.Icon = File.Exists(IconPath) ? new Icon(IconPath) : SystemIcons.Application; } catch (ArgumentException) { tray.Icon = SystemIcons.Application; }
        tray.Text = "N8 Commentary - starting";
        ContextMenuStrip menu = new ContextMenuStrip();
        statusItem = new ToolStripMenuItem("Starting OBS...");
        statusItem.Enabled = false;
        menu.Items.Add(statusItem);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(new ToolStripMenuItem("Settings", null, delegate { OpenInNotepad(ConfigPath); }));
        menu.Items.Add(new ToolStripMenuItem("Open log", null, delegate { OpenInNotepad(LogPath); }));
        disarmItem = new ToolStripMenuItem("Disable " + ToggleKeyName, null, delegate { SendControl("{\"type\":\"control\",\"action\":\"disarm\"}"); });
        disarmItem.Enabled = false;
        menu.Items.Add(disarmItem);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(new ToolStripMenuItem("Stop Commentary (leave OBS open)", null, delegate { Stop("requested"); }));
        tray.ContextMenuStrip = menu;
        UpdateIcon();
    }

    private void UpdateIcon() {
        if (tray == null) { return; }
        bool visible = !managed && leaseState == N8Lease.Own;
        if (tray.Visible != visible) { tray.Visible = visible; }
    }

    private void SetManaged(bool value) {
        managed = value;
        UpdateIcon();
        SendControl("{\"type\":\"control\",\"action\":\"mode\",\"managed\":" + (value ? "true" : "false") + "}");
    }

    private static void OpenInNotepad(string file) {
        try { Process.Start("notepad.exe", "\"" + file + "\""); } catch (System.ComponentModel.Win32Exception) { }
    }

    // ---- hotkeys ----
    protected override void WndProc(ref Message message) {
        if (message.Msg == WM_HOTKEY) { OnHotkey(message.WParam.ToInt32()); }
        base.WndProc(ref message);
    }

    // Acts on a press at once. A press the controller cannot take right now
    // is not dropped silently: the controller queues it or says why.
    public void OnHotkey(int id) {
        if (id == ToggleId && toggleRegistered) {
            Log(ToggleKeyName + " pressed");
            if (!SendControl("{\"type\":\"control\",\"action\":\"toggle\"}")) { Log(ToggleKeyName + " not delivered: controller link down"); }
        } else if (id == CueId && cueRegistered) {
            bool chrome = ChromeInFront();
            Log(CueKeyName + " pressed" + (chrome ? "" : " outside Chrome"));
            if (!SendControl("{\"type\":\"control\",\"action\":\"cue\",\"foregroundChrome\":" + (chrome ? "true" : "false") + "}")) { Log(CueKeyName + " not delivered: controller link down"); }
        }
    }

    private bool Register(int id, uint modifiers, uint key) {
        if (DryRunHotkeys) { return true; }
        return RegisterHotKey(Handle, id, modifiers | MOD_NOREPEAT, key);
    }

    private void Unregister(int id) {
        if (!DryRunHotkeys && IsHandleCreated) { UnregisterHotKey(Handle, id); }
    }

    private void ReleaseKeys() {
        if (cueRegistered) { Unregister(CueId); }
        if (toggleRegistered) { Unregister(ToggleId); }
        cueRegistered = false;
        cueWanted = false;
        toggleRegistered = false;
    }

    // Starts following the foreground window (needs this thread's message loop).
    public void WatchForeground() {
        if (!CueOnlyInChrome || foregroundHook != IntPtr.Zero) { return; }
        foregroundProc = delegate { ForegroundChanged(); };
        foregroundHook = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, IntPtr.Zero, foregroundProc, 0, 0, 0);
    }

    public void ForegroundChanged() { UpdateCueKey(); }

    // Registers the cue key while it is wanted (and, by default, Chrome is in
    // front); releases it otherwise. A conflict is reported once per session.
    private void UpdateCueKey() {
        bool want = cueWanted && (!CueOnlyInChrome || ChromeInFront());
        if (want && !cueRegistered) {
            cueRegistered = Register(CueId, CueModifiers, CueKey);
            if (cueRegistered && cueErrorSent) {
                cueErrorSent = false;
                SendControl("{\"type\":\"control\",\"action\":\"cueHotkey\",\"ready\":true}");
            } else if (!cueRegistered && !cueErrorSent) {
                cueErrorSent = true;
                SendControl("{\"type\":\"control\",\"action\":\"cueHotkey\",\"ready\":false,\"error\":\"" + CueKeyName + " is already in use by another application. Release it there, or choose another cueKey in Commentary settings.\"}");
            }
        } else if (!want && cueRegistered) {
            Unregister(CueId);
            cueRegistered = false;
        }
    }

    private static bool StatusFlag(Dictionary<string, object> status, string name) {
        object value;
        return status.TryGetValue(name, out value) && value is bool && (bool)value;
    }

    private static string StatusString(Dictionary<string, object> status, string name) {
        object value;
        return status.TryGetValue(name, out value) && value != null ? value.ToString() : "";
    }

    // Registration follows the controller's pushed status: the cue key while
    // Chrome and OBS are connected, the toggle key while a cue is armed.
    // Each acknowledgment is sent once per change, on the open link.
    public void ApplyStatus(Dictionary<string, object> status) {
        LastStatus = status;
        StatusCount++;
        bool cueNow = StatusFlag(status, "cueWanted");
        bool toggleWanted = StatusFlag(status, "hotkeyWanted");
        if (cueNow && !cueWanted) {
            cueWanted = true;
            cueErrorSent = false;
            UpdateCueKey();
            if (!cueErrorSent) { SendControl("{\"type\":\"control\",\"action\":\"cueHotkey\",\"ready\":true}"); }
        } else if (!cueNow && cueWanted) {
            cueWanted = false;
            UpdateCueKey();
        } else if (cueNow && !cueErrorSent && !StatusFlag(status, "cueReady")) {
            SendControl("{\"type\":\"control\",\"action\":\"cueHotkey\",\"ready\":true}");
        }
        if (toggleWanted && !toggleRegistered) {
            toggleRegistered = Register(ToggleId, ToggleModifiers, ToggleKey);
            if (toggleRegistered) { SendControl("{\"type\":\"control\",\"action\":\"hotkey\",\"ready\":true}"); }
            else { SendControl("{\"type\":\"control\",\"action\":\"hotkey\",\"ready\":false,\"error\":\"" + ToggleKeyName + " is already in use by another application. Release it there, or choose another toggleKey in Commentary settings.\"}"); }
        } else if (toggleWanted && toggleRegistered && !StatusFlag(status, "hotkeyReady")) {
            SendControl("{\"type\":\"control\",\"action\":\"hotkey\",\"ready\":true}");
        } else if (!toggleWanted && toggleRegistered) {
            Unregister(ToggleId);
            toggleRegistered = false;
        }
        if (tray != null) {
            string message = StatusString(status, "message");
            statusItem.Text = message.Length > 0 ? message : "Commentary running";
            disarmItem.Enabled = toggleWanted;
            string title = StatusFlag(status, "armed") ? "N8 Commentary - " + ToggleKeyName + " ready" : "N8 Commentary - " + StatusString(status, "state");
            tray.Text = title.Length > 63 ? title.Substring(0, 63) : title;
        }
        WriteContractStatus();
    }

    public bool CueRegistered { get { return cueRegistered; } }
    public bool ToggleRegistered { get { return toggleRegistered; } }

    // ---- N8 Tray contract v2 ----

    // Starts the status file and the lease: both at once, then every 5 s.
    public void StartContract(string runDirectory, string installDir) {
        try { N8Contract.EnsureRunDirectory(runDirectory); } catch (Exception error) { Log("Could not create N8 Tray's runtime folder: " + error.Message); }
        statusPath = Path.Combine(runDirectory, ContractId + ".status.json");
        lease = new N8Lease(ContractId, runDirectory);
        sampler = new N8ProcessSampler(Process.GetCurrentProcess().Id, 5);
        sampler.InstallDir = installDir;
        sampler.Roles["node"] = "worker";
        sampler.Roles["obs64"] = "helper";
        sampler.Components["obs64"] = "obs";
        ContractTick();
        contractTimer = new System.Windows.Forms.Timer();
        contractTimer.Interval = 5000;
        contractTimer.Tick += delegate { ContractTick(); };
        contractTimer.Start();
        // Startup's memory (compiling this code, loading WinForms) is not
        // needed again: collect it once and let Windows page out what an idle
        // supervisor never touches.
        System.Windows.Forms.Timer trim = new System.Windows.Forms.Timer();
        trim.Interval = 10000;
        trim.Tick += delegate {
            trim.Dispose();
            GC.Collect();
            GC.WaitForPendingFinalizers();
            GC.Collect();
            SetProcessWorkingSetSize(GetCurrentProcess(), new IntPtr(-1), new IntPtr(-1));
        };
        trim.Start();
    }

    private void ContractTick() {
        if (lease != null) {
            string next = lease.Check();
            if (next != leaseState) { Log("Host lease: " + next); leaseState = next; }
            UpdateIcon();
        }
        WriteContractStatus();
    }

    private static string Clip(string text, int length) {
        if (string.IsNullOrEmpty(text)) { return text; }
        return text.Length <= length ? text : text.Substring(0, length - 3) + "...";
    }

    private static Dictionary<string, object> Component(string id, string name, string state, string detail) {
        Dictionary<string, object> component = new Dictionary<string, object>();
        component["id"] = id;
        component["name"] = name;
        component["state"] = state;
        if (!string.IsNullOrEmpty(detail)) { component["detail"] = Clip(detail, 300); }
        return component;
    }

    // The contract status document, from the controller's last pushed status
    // and the supervisor's own key registrations.
    public Dictionary<string, object> BuildContractStatus(out string state) {
        Dictionary<string, object> status = LastStatus;
        bool young = (DateTime.UtcNow - startedUtc).TotalSeconds < 60;
        string phase = status == null ? "" : StatusString(status, "state");
        string message = status == null ? "" : StatusString(status, "message");
        string error = status == null ? "" : StatusString(status, "error");
        bool obsUp = status != null && StatusFlag(status, "obsConnected");
        bool chromeUp = status != null && StatusFlag(status, "browserConnected");
        string summary;
        string detail = null;
        if (stopping || phase == "stopping" || phase == "stopped") { state = "busy"; summary = "Stopping"; }
        else if (status == null) { state = "starting"; summary = "Starting Commentary"; }
        else if (phase == "error") { state = "degraded"; summary = Clip("Needs attention: " + error, 120); detail = error; }
        else if (phase == "starting" || !obsUp) {
            state = young ? "starting" : "degraded";
            summary = young ? "Connecting to OBS" : "OBS is not answering";
            if (!young) { detail = Clip(message.Length > 0 ? message : "OBS's WebSocket server does not answer.", 300); }
        }
        else if (!chromeUp) { state = "degraded"; summary = "Waiting for the Chrome extension"; detail = "Open Chrome with the N8 Commentary extension; it connects by itself."; }
        else { state = "ready"; summary = message.Length > 0 ? message : CueKeyName + " in Chrome cues the YouTube video in front."; }

        List<object> components = new List<object>();
        components.Add(Component("obs", "OBS", obsUp ? "ready" : (young ? "starting" : "failed"), obsUp ? "Connected" : "Not connected to OBS's WebSocket server"));
        string hostDetail = "Waiting for the extension to connect";
        if (chromeUp) {
            hostDetail = "Extension connected";
            object hostPid;
            if (status.TryGetValue("hostPid", out hostPid) && hostPid is int && (int)hostPid > 0) {
                double mb = N8ProcessSampler.WorkingSetMb((int)hostPid);
                // Chrome starts the native host, so it is Chrome's process, not Commentary's.
                if (mb >= 0) { hostDetail += "; its native host uses " + mb.ToString("0.#", System.Globalization.CultureInfo.InvariantCulture) + " MB, counted under Chrome"; }
            }
        }
        components.Add(Component("chrome", "Chrome extension", chromeUp ? "ready" : "stopped", hostDetail));
        string cueState = cueErrorSent ? "failed" : cueWanted ? "ready" : "idle";
        string cueDetail = cueErrorSent ? CueKeyName + " is in use by another app" : cueWanted ? (CueOnlyInChrome ? "Taken while Chrome is in front" : "Registered") : "Taken once OBS and Chrome are connected";
        components.Add(Component("cue-key", Clip("Cue key " + CueKeyName, 40), cueState, cueDetail));
        bool toggleWanted = status != null && StatusFlag(status, "hotkeyWanted");
        string toggleState = toggleRegistered ? "ready" : toggleWanted ? "failed" : "idle";
        string toggleDetail = toggleRegistered ? "Switches between watching and reacting" : toggleWanted ? ToggleKeyName + " is in use by another app" : "Taken only while a video is cued";
        components.Add(Component("toggle-key", Clip("Watch/react key " + ToggleKeyName, 40), toggleState, toggleDetail));

        DateTime sampledAt;
        List<Dictionary<string, object>> processes = sampler.Sample(out sampledAt);
        Dictionary<string, object> resources = new Dictionary<string, object>();
        resources["sampledAt"] = N8Contract.Timestamp(sampledAt);
        resources["intervalSeconds"] = sampler.IntervalSeconds;
        resources["processes"] = processes;

        Process self = Process.GetCurrentProcess();
        Dictionary<string, object> document = new Dictionary<string, object>();
        document["contract"] = 2;
        document["id"] = ContractId;
        document["version"] = Version;
        document["updatedAt"] = N8Contract.Timestamp(DateTime.UtcNow);
        document["pid"] = self.Id;
        document["pidStartedAt"] = N8Contract.Timestamp(self.StartTime);
        document["state"] = state;
        document["summary"] = Clip(summary, 120);
        if (!string.IsNullOrEmpty(detail)) { document["detail"] = Clip(detail, 300); }
        document["components"] = components;
        document["resources"] = resources;
        return document;
    }

    public void WriteContractStatus() {
        if (statusPath == null || sampler == null) { return; }
        try {
            string state;
            Dictionary<string, object> document = BuildContractStatus(out state);
            if (state != lastContractState) { Log("Contract state: " + state); lastContractState = state; }
            N8Contract.WriteAtomic(statusPath, N8Contract.ToJson(document));
        } catch (Exception error) {
            Log("Could not write the N8 Tray status file: " + error.Message);
        }
    }

    // ---- controller link ----

    // Sends one control line on the persistent link; false when it is down.
    public bool SendControl(string json) {
        lock (streamLock) {
            if (stream == null || !LinkConnected) { return false; }
            try {
                byte[] bytes = Encoding.UTF8.GetBytes(json + "\n");
                stream.Write(bytes, 0, bytes.Length);
                stream.Flush();
                lock (Sent) { Sent.Add(json); if (Sent.Count > 50) { Sent.RemoveAt(0); } }
                return true;
            } catch (IOException) {
                return false;
            } catch (ObjectDisposedException) {
                return false;
            } catch (InvalidOperationException) {
                return false;
            }
        }
    }

    // Reads the endpoint the controller wrote, connects, authenticates as the
    // supervisor and reads status lines until the link drops; then retries
    // (250 ms, doubling to 2 s) while the controller runs. Hotkeys are
    // released while the link is down, since no press could be delivered.
    private void LinkLoop() {
        JavaScriptSerializer json = new JavaScriptSerializer();
        int delay = 100;
        while (!stopping && child != null && !HasExitedSafe(child)) {
            try {
                if (pipeName == null) { ReadEndpoint(json); }
                if (pipeName != null) { RunLink(json); delay = 250; }
            } catch (IOException) {
            } catch (TimeoutException) {
            } catch (UnauthorizedAccessException) {
            } catch (ObjectDisposedException) {
            } catch (InvalidOperationException) {
            }
            if (LinkConnected) {
                LinkConnected = false;
                Log("Controller link lost");
                OnUi(ReleaseKeys);
            }
            if (stopping) { break; }
            Thread.Sleep(delay);
            delay = Math.Min(2000, delay * 2);
        }
    }

    private static bool HasExitedSafe(Process process) {
        try { return process.HasExited; } catch (InvalidOperationException) { return true; }
    }

    private void ReadEndpoint(JavaScriptSerializer json) {
        string path = Path.Combine(RuntimePath, "endpoint.json");
        if (!File.Exists(path)) { return; }
        Dictionary<string, object> endpoint = json.DeserializeObject(File.ReadAllText(path)) as Dictionary<string, object>;
        if (endpoint == null) { return; }
        object pid, protocol, pipe, supervisorToken;
        if (!endpoint.TryGetValue("controllerPid", out pid) || !(pid is int) || (int)pid != child.Id) { return; }
        if (!endpoint.TryGetValue("protocolVersion", out protocol) || !(protocol is int) || (int)protocol != 2) { return; }
        if (!endpoint.TryGetValue("pipe", out pipe) || !endpoint.TryGetValue("supervisorToken", out supervisorToken)) { return; }
        token = supervisorToken as string ?? "";
        if (token.Length != 64) { return; }
        pipeName = pipe as string;
    }

    private void RunLink(JavaScriptSerializer json) {
        // Overlapped I/O: a synchronous pipe handle serializes reads and writes,
        // so a press sent from the UI thread would wait behind this thread's
        // pending read.
        NamedPipeClientStream client = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous);
        client.Connect(1000);
        lock (streamLock) { stream = client; }
        byte[] hello = Encoding.UTF8.GetBytes("{\"type\":\"supervise\",\"protocolVersion\":2,\"token\":\"" + token + "\"}\n");
        client.Write(hello, 0, hello.Length);
        client.Flush();
        LinkConnected = true;
        Log("Controller link open");
        using (StreamReader reader = new StreamReader(client, new UTF8Encoding(false))) {
            string line;
            while (!stopping && (line = reader.ReadLine()) != null) {
                if (line.Length == 0 || line.Length > 65536) { continue; }
                Dictionary<string, object> message = json.DeserializeObject(line) as Dictionary<string, object>;
                if (message == null || StatusString(message, "type") != "status") { continue; }
                OnUi(delegate { ApplyStatus(message); });
            }
        }
        lock (streamLock) { stream = null; }
    }
}
