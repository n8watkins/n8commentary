// Traybay contract 3 helpers for a file-status app (compiled with supervisor.cs).
//
// - N8Contract: the runtime folder (TRAYBAY_RUN_DIR, else %LOCALAPPDATA%\Traybay\run,
//   created readable by this user and SYSTEM only), timestamps and atomic writes.
// - N8ProcessSampler: the resources of the app's process tree (the main process and
//   every descendant, found through parent pids with start times checked), with
//   working set, private bytes and CPU as a share of the whole machine.
// - N8Lease: reads the host lease (host.json) and says whether Traybay hosts this app,
//   so the app hides its own tray icon while it does (spec section 8.2).
//
// The spec is spec/contract-v3.md in github.com/n8watkins/traybay (v0.8.0).
// The same code as Lead Scraper's contract.cs; keep them in step.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Web.Script.Serialization;

public static class N8Contract {
    public static string RunDirectory() {
        string overridden = Environment.GetEnvironmentVariable("TRAYBAY_RUN_DIR");
        if (!string.IsNullOrEmpty(overridden)) { return overridden; }
        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Traybay", "run");
    }

    // Whoever creates the runtime folder first, host or app, makes it private.
    public static void EnsureRunDirectory(string path) {
        if (Directory.Exists(path)) { return; }
        SecurityIdentifier user = WindowsIdentity.GetCurrent().User;
        SecurityIdentifier system = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
        DirectorySecurity security = new DirectorySecurity();
        security.SetAccessRuleProtection(true, false);
        security.SetOwner(user);
        foreach (SecurityIdentifier id in new SecurityIdentifier[] { user, system }) {
            security.AddAccessRule(new FileSystemAccessRule(id, FileSystemRights.FullControl, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
        }
        string parent = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(parent)) { Directory.CreateDirectory(parent); }
        Directory.CreateDirectory(path, security);
    }

    public static string Timestamp(DateTime time) {
        return time.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
    }

    public static string ToJson(object value) {
        JavaScriptSerializer json = new JavaScriptSerializer();
        json.MaxJsonLength = 4 * 1024 * 1024;
        return json.Serialize(value);
    }

    // A temporary file in the same folder, then a rename over the old file, so a
    // reader never sees half a document. A reader holding the file open can make
    // the swap fail for a moment; it is retried, then left for the next write.
    public static bool WriteAtomic(string path, string text) {
        string temporary = path + "." + Process.GetCurrentProcess().Id + ".tmp";
        File.WriteAllText(temporary, text, new UTF8Encoding(false));
        for (int attempt = 0; attempt < 5; attempt++) {
            try {
                if (File.Exists(path)) { File.Replace(temporary, path, null); } else { File.Move(temporary, path); }
                return true;
            } catch (IOException) {
                System.Threading.Thread.Sleep(20);
            } catch (UnauthorizedAccessException) {
                System.Threading.Thread.Sleep(20);
            }
        }
        try { File.Delete(temporary); } catch (IOException) { } catch (UnauthorizedAccessException) { }
        return false;
    }

    // The creation time of a process in UTC, or null when it is gone or not ours to read.
    public static DateTime? StartTime(int pid) {
        try {
            using (Process process = Process.GetProcessById(pid)) { return process.StartTime.ToUniversalTime(); }
        } catch (ArgumentException) {
            return null;
        } catch (InvalidOperationException) {
            return null;
        } catch (System.ComponentModel.Win32Exception) {
            return null;
        }
    }
}

public sealed class N8ProcessSampler {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct ProcessEntry32 {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
    }

    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool Process32FirstW(IntPtr snapshot, ref ProcessEntry32 entry);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool Process32NextW(IntPtr snapshot, ref ProcessEntry32 entry);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);

    private sealed class Previous {
        public DateTime StartedAt;
        public TimeSpan Cpu;
    }

    public readonly int RootPid;
    public readonly int IntervalSeconds;
    public string InstallDir = "";
    // Display role and component by executable name (without .exe), lower case.
    public readonly Dictionary<string, string> Roles = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    public readonly Dictionary<string, string> Components = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    private Dictionary<int, Previous> previous = new Dictionary<int, Previous>();
    private DateTime previousAt = DateTime.MinValue;

    public N8ProcessSampler(int rootPid, int intervalSeconds) {
        RootPid = rootPid;
        IntervalSeconds = intervalSeconds;
    }

    // pid -> (parent pid, executable name) for every process, from one snapshot.
    public static Dictionary<int, KeyValuePair<int, string>> Table() {
        Dictionary<int, KeyValuePair<int, string>> table = new Dictionary<int, KeyValuePair<int, string>>();
        IntPtr snapshot = CreateToolhelp32Snapshot(0x2, 0);
        if (snapshot == new IntPtr(-1)) { return table; }
        try {
            ProcessEntry32 entry = new ProcessEntry32();
            entry.dwSize = (uint)Marshal.SizeOf(typeof(ProcessEntry32));
            if (!Process32FirstW(snapshot, ref entry)) { return table; }
            do {
                table[(int)entry.th32ProcessID] = new KeyValuePair<int, string>((int)entry.th32ParentProcessID, entry.szExeFile ?? "");
            } while (Process32NextW(snapshot, ref entry));
        } finally {
            CloseHandle(snapshot);
        }
        return table;
    }

    // The root and its descendants. A child counts only when it started after its
    // parent, which rules out a reused parent pid.
    public List<int> Tree(Dictionary<int, KeyValuePair<int, string>> table) {
        List<int> tree = new List<int>();
        if (!table.ContainsKey(RootPid)) { return tree; }
        Dictionary<int, List<int>> children = new Dictionary<int, List<int>>();
        foreach (KeyValuePair<int, KeyValuePair<int, string>> row in table) {
            if (row.Key == row.Value.Key) { continue; }
            List<int> list;
            if (!children.TryGetValue(row.Value.Key, out list)) { list = new List<int>(); children[row.Value.Key] = list; }
            list.Add(row.Key);
        }
        tree.Add(RootPid);
        for (int i = 0; i < tree.Count; i++) {
            List<int> list;
            if (!children.TryGetValue(tree[i], out list)) { continue; }
            DateTime? parentStart = N8Contract.StartTime(tree[i]);
            foreach (int child in list) {
                DateTime? childStart = N8Contract.StartTime(child);
                if (parentStart.HasValue && childStart.HasValue && childStart.Value >= parentStart.Value.AddSeconds(-1) && !tree.Contains(child)) { tree.Add(child); }
            }
        }
        return tree;
    }

    // resources.processes for the status document. CPU is null for a process
    // seen for the first time.
    public List<Dictionary<string, object>> Sample(out DateTime sampledAt) {
        Dictionary<int, KeyValuePair<int, string>> table = Table();
        DateTime now = DateTime.UtcNow;
        double elapsed = previousAt == DateTime.MinValue ? 0 : (now - previousAt).TotalSeconds;
        Dictionary<int, Previous> next = new Dictionary<int, Previous>();
        List<Dictionary<string, object>> processes = new List<Dictionary<string, object>>();
        foreach (int pid in Tree(table)) {
            try {
                using (Process process = Process.GetProcessById(pid)) {
                    DateTime started = process.StartTime.ToUniversalTime();
                    TimeSpan cpu = process.TotalProcessorTime;
                    string name = Path.GetFileNameWithoutExtension(table[pid].Value);
                    object cpuPercent = null;
                    Previous before;
                    if (elapsed > 0 && previous.TryGetValue(pid, out before) && before.StartedAt == started) {
                        double percent = (cpu - before.Cpu).TotalSeconds / elapsed / Environment.ProcessorCount * 100.0;
                        cpuPercent = Math.Round(Math.Min(100.0, Math.Max(0.0, percent)), 1);
                    }
                    Previous seen = new Previous();
                    seen.StartedAt = started;
                    seen.Cpu = cpu;
                    next[pid] = seen;
                    string role;
                    if (pid == RootPid) { role = "main"; } else if (!Roles.TryGetValue(name, out role)) { role = "helper"; }
                    string component;
                    Components.TryGetValue(name, out component);
                    Dictionary<string, object> entry = new Dictionary<string, object>();
                    entry["pid"] = pid;
                    entry["startedAt"] = N8Contract.Timestamp(started);
                    entry["parentPid"] = table[pid].Key;
                    entry["role"] = role;
                    entry["component"] = component;
                    entry["exe"] = ExeOf(process, table[pid].Value);
                    entry["rssMb"] = Math.Round(process.WorkingSet64 / 1048576.0, 1);
                    entry["privateMb"] = Math.Round(process.PrivateMemorySize64 / 1048576.0, 1);
                    entry["cpuPercent"] = cpuPercent;
                    processes.Add(entry);
                }
            } catch (ArgumentException) {
            } catch (InvalidOperationException) {
            } catch (System.ComponentModel.Win32Exception) {
            }
        }
        previous = next;
        previousAt = now;
        sampledAt = now;
        return processes;
    }

    // The executable relative to installDir when it is inside it, else its file name.
    private string ExeOf(Process process, string fallback) {
        try {
            string path = process.MainModule.FileName;
            if (!string.IsNullOrEmpty(InstallDir)) {
                string root = Path.GetFullPath(InstallDir).TrimEnd('\\') + "\\";
                if (path.StartsWith(root, StringComparison.OrdinalIgnoreCase)) { return path.Substring(root.Length).Replace('\\', '/'); }
            }
            return Path.GetFileName(path);
        } catch (System.ComponentModel.Win32Exception) {
            return fallback;
        } catch (InvalidOperationException) {
            return fallback;
        }
    }

    // Working set of one process in MiB, or -1 (for a process that is not part of the tree).
    public static double WorkingSetMb(int pid) {
        try {
            using (Process process = Process.GetProcessById(pid)) { return Math.Round(process.WorkingSet64 / 1048576.0, 1); }
        } catch (ArgumentException) {
            return -1;
        } catch (InvalidOperationException) {
            return -1;
        }
    }
}

// The host lease (spec 8.2): hosted while host.json lists this app, its heartbeat
// is under 15 s from now in either direction and its process is alive with the
// start time it names. At start, a stale lease that lists the app means the host
// is probably starting too, so the app waits up to 30 s before showing its icon.
public sealed class N8Lease {
    public const string Hosted = "hosted";
    public const string Own = "own";
    public const string Waiting = "waiting";

    private readonly string id;
    private readonly string path;
    private readonly DateTime startedAt;
    private bool settled;

    public N8Lease(string id, string runDirectory) {
        this.id = id;
        path = Path.Combine(runDirectory, "host.json");
        startedAt = DateTime.UtcNow;
    }

    public string Check() {
        bool listed;
        bool fresh = Read(DateTime.UtcNow, out listed);
        if (listed && fresh) { settled = true; return Hosted; }
        if (!settled && listed && (DateTime.UtcNow - startedAt).TotalSeconds < 30) { return Waiting; }
        settled = true;
        return Own;
    }

    // Whether the lease is fresh; listed says whether it names this app. A missing,
    // unreadable, half-written or non-object lease is no lease.
    public bool Read(DateTime now, out bool listed) {
        listed = false;
        Dictionary<string, object> lease;
        try {
            if (!File.Exists(path)) { return false; }
            // ReadAllText skips a UTF-8 byte order mark.
            lease = new JavaScriptSerializer().DeserializeObject(File.ReadAllText(path)) as Dictionary<string, object>;
        } catch (IOException) {
            return false;
        } catch (UnauthorizedAccessException) {
            return false;
        } catch (ArgumentException) {
            return false;
        } catch (InvalidOperationException) {
            return false;
        }
        if (lease == null) { return false; }
        // Contract 3 only: a lease written for another contract is no lease.
        object contractValue;
        if (!lease.TryGetValue("contract", out contractValue) || !(contractValue is int) || (int)contractValue != 3) { return false; }
        object hosting;
        if (lease.TryGetValue("hosting", out hosting) && hosting is object[]) {
            foreach (object entry in (object[])hosting) { if (entry is string && (string)entry == id) { listed = true; } }
        }
        object heartbeatText, pidValue, startedText;
        DateTime heartbeat;
        if (!lease.TryGetValue("heartbeat", out heartbeatText) || !(heartbeatText is string) || !TryParseTime((string)heartbeatText, out heartbeat)) { return false; }
        if (Math.Abs((now - heartbeat).TotalSeconds) >= 15) { return false; }
        if (!lease.TryGetValue("pid", out pidValue) || !(pidValue is int)) { return false; }
        DateTime? hostStart = N8Contract.StartTime((int)pidValue);
        if (!hostStart.HasValue) { return false; }
        DateTime claimed;
        if (lease.TryGetValue("pidStartedAt", out startedText) && startedText is string && TryParseTime((string)startedText, out claimed)) {
            if (Math.Abs((hostStart.Value - claimed).TotalSeconds) > 1) { return false; }
        }
        return true;
    }

    private static bool TryParseTime(string text, out DateTime value) {
        return DateTime.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out value);
    }
}
