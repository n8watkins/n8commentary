using System;
using System.Collections.Concurrent;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using System.Diagnostics;
public class N8CommentaryWindow : Form {
    public static string Capability = "";
    public readonly ConcurrentQueue<int> Keys = new ConcurrentQueue<int>();
    [DllImport("user32.dll", SetLastError=true)] public static extern bool RegisterHotKey(IntPtr window, int id, uint modifiers, uint key);
    [DllImport("user32.dll")] public static extern bool UnregisterHotKey(IntPtr window, int id);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    public static bool IsChromeForeground() {
        try { uint id; GetWindowThreadProcessId(GetForegroundWindow(), out id); return Process.GetProcessById((int)id).ProcessName.Equals("chrome", StringComparison.OrdinalIgnoreCase); }
        catch (ArgumentException) { return false; } catch (InvalidOperationException) { return false; }
    }
    protected override void WndProc(ref Message message) {
        if (message.Msg == 0x0312) Keys.Enqueue(message.WParam.ToInt32());
        base.WndProc(ref message);
    }
    public static void Send(string pipe, string json) {
        if (Capability.Length != 64 || !json.StartsWith("{")) return;
        json = "{\"protocolVersion\":2,\"token\":\"" + Capability + "\"," + json.Substring(1);
        ThreadPool.QueueUserWorkItem(_ => {
            try {
                using (var stream = new NamedPipeClientStream(".", pipe, PipeDirection.Out)) {
                    stream.Connect(500);
                    var bytes = Encoding.UTF8.GetBytes(json + "\n");
                    stream.Write(bytes, 0, bytes.Length);
                    stream.Flush();
                }
            } catch (IOException) {} catch (TimeoutException) {} catch (UnauthorizedAccessException) {}
        });
    }
}
