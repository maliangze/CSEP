using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Reflection;
using System.Security.Principal;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

internal static partial class ScriptBroker {
    private const uint Cancelled = 122, TimedOut = 124;
    private const int DefaultTimeoutMilliseconds = 60000;
    private const int MaxTimeoutMilliseconds = 7200000;
    private const int WorkerShutdownMilliseconds = 20000;
    private static readonly string Executable = Assembly.GetExecutingAssembly().Location;

    public static int Main(string[] args) {
        if (args.Length < 2 || (args[0] != "launch" && args[0] != "worker") ||
            (args[1] != "python" && args[1] != "powershell")) return 64;
        int next = 2;
        bool fullLocal = args.Length > next && args[next] == "full-local";
        if (fullLocal) next++;
        bool lifecycle = args.Length > next && args[next] == "--lifecycle";
        if (lifecycle) next++;
        int timeout = DefaultTimeoutMilliseconds;
        if (args.Length != next && (args.Length != next + 2 || args[next] != "--timeout-ms" ||
            !Int32.TryParse(args[next + 1], NumberStyles.None, CultureInfo.InvariantCulture, out timeout) ||
            timeout < 1 || timeout > MaxTimeoutMilliseconds)) return 64;
        bool launch = args[0] == "launch";
        try {
            using (var identity = WindowsIdentity.GetCurrent()) {
                if (new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator))
                    return RejectBeforeLaunch(launch, args[1], fullLocal, "elevated-host");
                if (Integrity(identity.Token) != "S-1-16-8192")
                    return RejectBeforeLaunch(launch, args[1], fullLocal, "host-integrity");
                if (launch && fullLocal) {
                    // Hold the guard until the desktop worker and its job have drained, even if the client disconnects.
                    using (var guard = TryReserveDirectScript(identity.User)) {
                        if (guard == null) return RejectBeforeLaunch(true, args[1], true, "direct-busy");
                        try { return LaunchWorker(new Layout(args[1]), args[1], true, lifecycle, timeout); }
                        finally { guard.ReleaseMutex(); }
                    }
                }
            }
            var layout = new Layout(args[1]);
            return launch ? LaunchWorker(layout, args[1], fullLocal, lifecycle, timeout) : RunWorker(layout, args[1], fullLocal, lifecycle, timeout);
        } catch (Exception error) {
            Console.Error.WriteLine("Script broker: " + error.Message);
            return 1;
        }
    }

    private static Mutex TryReserveDirectScript(SecurityIdentifier user) {
        bool created;
        var guard = new Mutex(true, @"Global\CSEP.DirectScript.v1." + user.Value, out created);
        if (created) return guard;
        guard.Dispose();
        return null;
    }

    // Only the outer broker can certify that no worker or interpreter was created.
    private static int RejectBeforeLaunch(bool launch, string engine, bool fullLocal, string reason) {
        string run = Path.GetFileName(Environment.CurrentDirectory);
        if (!launch || !Console.IsInputRedirected || !Console.IsOutputRedirected || !Regex.IsMatch(run, @"\A[a-f0-9]{32}\z")) {
            Console.Error.WriteLine("Script broker rejected the host: " + reason);
            return 1;
        }
        Console.WriteLine(String.Format(CultureInfo.InvariantCulture,
            "{{\"version\":1,\"run\":\"{0}\",\"engine\":\"{1}\",\"status\":\"not-started\",\"reason\":\"{2}\"{3}}}",
            run, engine, reason, fullLocal ? ",\"access\":\"full-local\"" : ""));
        Console.Out.Flush();
        return 0;
    }

    private sealed class Layout {
        internal readonly string Root, Work, Inputs, Outputs, Scratch, Cancel, Run, Image, Arguments;

        internal Layout(string engine) {
            var configured = Environment.GetEnvironmentVariable("CSEP_SCRIPT_USER_DATA");
            if (configured == null || !Regex.IsMatch(configured, @"\A[A-Za-z]:\\")) throw new IOException("Invalid application data path.");
            var data = new DirectoryInfo(configured);
            var root = new DirectoryInfo(Environment.CurrentDirectory);
            var active = root.Parent;
            var scope = active == null ? null : active.Parent;
            if (scope == null || !Regex.IsMatch(root.Name, @"\A[a-f0-9]{32}\z") || active.Name != "active" ||
                !Regex.IsMatch(scope.Name, @"\A[a-f0-9]{64}\z") ||
                !String.Equals(root.FullName, Path.Combine(data.FullName, "script-staging", "v1", scope.Name, "active", root.Name), StringComparison.OrdinalIgnoreCase))
                throw new IOException("Invalid active script staging path.");

            for (var directory = root; directory != null; directory = directory.Parent) PlainDirectory(directory);
            Root = root.FullName;
            Run = root.Name;
            Work = Path.Combine(Root, "execution-copy");
            Inputs = Path.Combine(Work, "inputs");
            Outputs = Path.Combine(Work, "outputs");
            Scratch = Path.Combine(Work, "scratch");
            Cancel = Path.Combine(Root, "host-cancel");
            foreach (var path in new[] { Work, Inputs, Outputs, Scratch }) PlainDirectory(new DirectoryInfo(path));
            if (!SamePath(Scratch, Environment.GetEnvironmentVariable("TEMP")) || !SamePath(Scratch, Environment.GetEnvironmentVariable("TMP")))
                throw new IOException("Invalid interpreter scratch path.");

            bool python = engine == "python";
            var program = new FileInfo(Path.Combine(Root, python ? "program.py" : "program.ps1"));
            if (!program.Exists || (program.Attributes & FileAttributes.ReparsePoint) != 0 || program.Length > 65536 + (python ? 0 : 3))
                throw new IOException("Invalid staged program.");
            Image = python ? Path.Combine(Path.GetDirectoryName(Executable), "python", "python.exe") :
                Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe");
            var image = new FileInfo(Image);
            if (!image.Exists || (image.Attributes & FileAttributes.ReparsePoint) != 0) throw new IOException("Interpreter image is unavailable.");
            if (python) PlainDirectory(image.Directory);
            Arguments = python ? @"-I -S -B -u -X utf8 ..\program.py" : @"-NoLogo -NoProfile -NonInteractive -File ..\program.ps1";
        }

        private static bool SamePath(string path, string other) {
            return other != null && String.Equals(path, other, StringComparison.OrdinalIgnoreCase);
        }

        private static void PlainDirectory(DirectoryInfo directory) {
            if (!directory.Exists || (directory.Attributes & FileAttributes.ReparsePoint) != 0)
                throw new IOException("A required directory is missing or redirected.");
        }
    }

    private static int LaunchWorker(Layout layout, string engine, bool fullLocal, bool lifecycle, int timeout) {
        if (!Console.IsInputRedirected || !Console.IsOutputRedirected) throw new IOException("The script broker requires redirected host streams.");
        // EOF or unexpected control input closes the entire worker job. The interpreter gets NUL instead.
        var disconnected = Task.Factory.StartNew(() => Console.OpenStandardInput().ReadByte(), TaskCreationOptions.LongRunning);
        using (var job = NewJob(false)) {
            var created = CreateSuspended(Executable, "worker " + engine + (fullLocal ? " full-local" : "") +
                (lifecycle ? " --lifecycle" : "") + " --timeout-ms " + timeout.ToString(CultureInfo.InvariantCulture),
                layout.Root, job, null, null, true, GetStdHandle(-11), GetStdHandle(-12));
            using (var process = new SafeFileHandle(created.Process, true))
            using (var thread = new SafeFileHandle(created.Thread, true)) {
                if (disconnected.IsCompleted) { Reap(job, Cancelled); return 123; }
                Check(ResumeThread(thread) != UInt32.MaxValue, "resume desktop worker");
                var clock = Stopwatch.StartNew();
                while (true) {
                    uint wait = WaitForSingleObject(process, 30);
                    if (disconnected.IsCompleted) { Reap(job, Cancelled); return 123; }
                    if (wait == 0) {
                        uint code;
                        Check(GetExitCodeProcess(process, out code), "read worker exit code");
                        // The worker's private console host may still be tearing down.
                        if (!WaitEmpty(job, 1200)) { Reap(job, 125); return 125; }
                        return disconnected.IsCompleted ? 123 : unchecked((int)code);
                    }
                    Check(wait == WaitTimeout, "wait for desktop worker");
                    if (clock.ElapsedMilliseconds >= timeout + WorkerShutdownMilliseconds) { Reap(job, TimedOut); return 125; }
                }
            }
        }
    }

    private static int RunWorker(Layout layout, string engine, bool fullLocal, bool lifecycle, int timeout) {
        // Runtime configuration and host policy are not interpreter environment variables.
        Environment.SetEnvironmentVariable("CSEP_SCRIPT_USER_DATA", null);
        SafeFileHandle restrictedToken = null;
        if (!fullLocal) {
            var sid = NewRunSid();
            GrantStageWrite(layout, sid);
            restrictedToken = RestrictedToken(sid);
        }
        // Full access uses the same non-elevated account as the broker, not the restricted token.
        using (var token = restrictedToken)
        using (var capture = new Capture())
        {
            string status = "finished";
            uint exit = 0;
            WithPrivateDesktop("CSEP-script-" + layout.Run, desktop => {
                using (var job = NewJob(true)) {
                    var created = CreateSuspended(layout.Image, layout.Arguments, layout.Work, job, token, desktop, false, capture.Output, capture.Error);
                    using (var process = new SafeFileHandle(created.Process, true))
                    using (var thread = new SafeFileHandle(created.Thread, true)) {
                        if (ActiveProcesses(job) != 1) throw new InvalidOperationException("Interpreter job was not ready before resume.");
                        capture.Start();
                        if (File.Exists(layout.Cancel)) {
                            status = "cancelled";
                            Reap(job, Cancelled);
                        } else {
                            Check(ResumeThread(thread) != UInt32.MaxValue, "resume script interpreter");
                            var clock = Stopwatch.StartNew();
                            if (lifecycle) ReportPhase(layout.Run, engine, "started", fullLocal);
                            while (true) {
                                uint wait = WaitForSingleObject(process, 30);
                                if (wait == 0) break;
                                Check(wait == WaitTimeout, "wait for script interpreter");
                                bool cancelled = File.Exists(layout.Cancel);
                                if (!cancelled && clock.ElapsedMilliseconds < timeout) continue;
                                status = cancelled ? "cancelled" : "timed-out";
                                Reap(job, cancelled ? Cancelled : TimedOut);
                                break;
                            }
                            if (lifecycle) ReportPhase(layout.Run, engine, "exited", fullLocal);
                        }
                        if (!WaitEmpty(job, 3000)) throw new InvalidOperationException("Interpreter job did not empty.");
                        // Job accounting can reach zero before the process handle becomes signalled.
                        Check(WaitForSingleObject(process, 3000) == 0, "wait for reaped interpreter");
                        Check(GetExitCodeProcess(process, out exit), "read reaped interpreter exit code");
                    }
                }
            });
            capture.Report(layout.Run, engine, status, exit, fullLocal);
        }
        return 0;
    }

    // Only the trusted worker can write the host protocol stream.
    private static void ReportPhase(string run, string engine, string phase, bool fullLocal) {
        Console.WriteLine(String.Format(CultureInfo.InvariantCulture,
            "{{\"version\":1,\"run\":\"{0}\",\"engine\":\"{1}\",\"phase\":\"{2}\"{3}}}",
            run, engine, phase, fullLocal ? ",\"access\":\"full-local\"" : ""));
        Console.Out.Flush();
    }

    private sealed class Capture : IDisposable {
        private const int Limit = 16 * 1024;
        private readonly AnonymousPipeServerStream output = new AnonymousPipeServerStream(PipeDirection.In);
        private readonly AnonymousPipeServerStream error = new AnonymousPipeServerStream(PipeDirection.In);
        private Task<Payload> stdout, stderr;
        internal IntPtr Output { get { return output.ClientSafePipeHandle.DangerousGetHandle(); } }
        internal IntPtr Error { get { return error.ClientSafePipeHandle.DangerousGetHandle(); } }

        internal void Start() {
            output.DisposeLocalCopyOfClientHandle();
            error.DisposeLocalCopyOfClientHandle();
            stdout = Task.Factory.StartNew(() => Read(output), TaskCreationOptions.LongRunning);
            stderr = Task.Factory.StartNew(() => Read(error), TaskCreationOptions.LongRunning);
        }

        internal void Report(string run, string engine, string status, uint exitCode, bool fullLocal) {
            if (!Task.WaitAll(new Task[] { stdout, stderr }, 1500)) throw new IOException("Interpreter capture did not close.");
            var o = stdout.Result;
            var e = stderr.Result;
            Console.WriteLine(String.Format(CultureInfo.InvariantCulture,
                "{{\"version\":1,\"run\":\"{0}\",\"engine\":\"{1}\",\"status\":\"{2}\",\"exitCode\":{3},\"stdout\":\"{4}\",\"stderr\":\"{5}\",\"truncated\":{6}{7}}}",
                run, engine, status, exitCode, o.Encoded, e.Encoded, o.Truncated || e.Truncated ? "true" : "false", fullLocal ? ",\"access\":\"full-local\"" : ""));
            Console.Out.Flush();
        }

        private sealed class Payload { internal string Encoded; internal bool Truncated; }

        private static Payload Read(Stream stream) {
            using (var stored = new MemoryStream()) {
                var buffer = new byte[4096];
                bool truncated = false;
                int count;
                while ((count = stream.Read(buffer, 0, buffer.Length)) != 0) {
                    int keep = Math.Min(count, Limit - (int)stored.Length);
                    stored.Write(buffer, 0, keep);
                    truncated |= keep < count;
                }
                return new Payload { Encoded = Convert.ToBase64String(stored.ToArray()), Truncated = truncated };
            }
        }

        public void Dispose() { output.Dispose(); error.Dispose(); }
    }
}
