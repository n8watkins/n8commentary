using System;
using System.Diagnostics;
using System.IO;
using System.Threading.Tasks;

internal static class Launcher
{
    private static int Main()
    {
        var folder = AppDomain.CurrentDomain.BaseDirectory;
        var paths = File.ReadAllLines(Path.Combine(folder, "launcher.txt"));
        if (paths.Length != 3 || !File.Exists(paths[0]) || !File.Exists(paths[1]) || !Directory.Exists(paths[2]))
        {
            Console.Error.WriteLine("Commentary installation is incomplete. Run install.ps1 -Repair from the current installation.");
            return 1;
        }
        var start = new ProcessStartInfo(paths[0], "\"" + paths[1] + "\"")
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        start.EnvironmentVariables["N8_COMMENTARY_CONTROLLER_ROOT"] = Path.GetFullPath(paths[2]);
        using (var child = Process.Start(start))
        {
            CopyInput(child);
            var output = Pump(child.StandardOutput.BaseStream, Console.OpenStandardOutput());
            var errors = Pump(child.StandardError.BaseStream, Console.OpenStandardError());
            child.WaitForExit();
            Task.WaitAll(output, errors);
            return child.ExitCode;
        }
    }

    private static async Task Pump(Stream source, Stream destination)
    {
        var buffer = new byte[4096];
        int count;
        while ((count = await source.ReadAsync(buffer, 0, buffer.Length)) != 0)
        {
            await destination.WriteAsync(buffer, 0, count);
            await destination.FlushAsync();
        }
    }

    private static async void CopyInput(Process child)
    {
        try
        {
            await Pump(Console.OpenStandardInput(), child.StandardInput.BaseStream);
            child.StandardInput.Close();
        }
        catch (IOException) {}
        catch (InvalidOperationException) {}
    }
}
