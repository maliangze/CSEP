using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

internal static partial class ScriptBroker {
    private const uint WaitTimeout = 258;
    private const uint UiLimits = 1 | 2 | 4 | 0x40;

    [StructLayout(LayoutKind.Sequential)] private struct Startup {
        internal uint Size;
        internal IntPtr Reserved, Desktop, Title;
        internal uint X, Y, Width, Height, Columns, Rows, Fill, Flags;
        internal ushort Show, ReservedBytes;
        internal IntPtr Reserved2, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)] private struct StartupEx { internal Startup Startup; internal IntPtr Attributes; }
    [StructLayout(LayoutKind.Sequential)] private struct ProcessInfo { internal IntPtr Process, Thread; internal uint Id, ThreadId; }
    [StructLayout(LayoutKind.Sequential)] private struct BasicLimits {
        internal long ProcessTime, JobTime;
        internal uint Flags;
        internal UIntPtr MinWorkingSet, MaxWorkingSet;
        internal uint MaxProcesses;
        internal UIntPtr Affinity;
        internal uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)] private struct ExtendedLimits {
        internal BasicLimits Basic;
        internal ulong Reads, Writes, Other, ReadBytes, WriteBytes, OtherBytes;
        internal UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [StructLayout(LayoutKind.Sequential)] private struct Accounting {
        internal long User, Kernel, PeriodUser, PeriodKernel;
        internal uint Faults, Total, Active, Terminated;
    }

    [DllImport("kernel32.dll", SetLastError = true)] private static extern SafeFileHandle CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetInformationJobObject(SafeFileHandle job, int kind, ref ExtendedLimits info, int size);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool QueryInformationJobObject(SafeFileHandle job, int kind, out Accounting info, int size, IntPtr returned);
    [DllImport("kernel32.dll", EntryPoint = "QueryInformationJobObject", SetLastError = true)] private static extern bool QueryLimits(SafeFileHandle job, int kind, out BasicLimits info, int size, IntPtr returned);
    [DllImport("kernel32.dll", EntryPoint = "SetInformationJobObject", SetLastError = true)] private static extern bool SetUiLimits(SafeFileHandle job, int kind, ref uint info, int size);
    [DllImport("kernel32.dll", EntryPoint = "QueryInformationJobObject", SetLastError = true)] private static extern bool QueryUiLimits(SafeFileHandle job, int kind, out uint info, int size, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool TerminateJobObject(SafeFileHandle job, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint ResumeThread(SafeFileHandle thread);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint WaitForSingleObject(SafeFileHandle process, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetExitCodeProcess(SafeFileHandle process, out uint code);
    [DllImport("kernel32.dll")] private static extern IntPtr GetStdHandle(int stream);
    [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool DuplicateHandle(IntPtr source, IntPtr handle, IntPtr target, out SafeFileHandle result, uint access, bool inherit, uint flags);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern SafeFileHandle CreateFileW(string path, uint access, uint sharing, IntPtr attributes, uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr key, IntPtr value, IntPtr size, IntPtr old, IntPtr returned);
    [DllImport("kernel32.dll")] private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)] private static extern bool CreateProcessAsUserW(
        IntPtr token, string image, StringBuilder arguments, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags,
        IntPtr env, string cwd, ref StartupEx startup, out ProcessInfo info);

    private static void Check(bool ok, string operation) {
        if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error(), operation);
    }

    private static SafeFileHandle NewJob(bool restrictInterpreter) {
        var job = CreateJobObject(IntPtr.Zero, null);
        try {
            Check(!job.IsInvalid, "create job");
            var limits = new ExtendedLimits();
            limits.Basic.Flags = 0x2000u | (restrictInterpreter ? 0x8u : 0u); // Kill on close; at most one interpreter process.
            limits.Basic.MaxProcesses = restrictInterpreter ? 1u : 0u;
            Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)), "set job limits");
            BasicLimits applied;
            Check(QueryLimits(job, 2, out applied, Marshal.SizeOf(typeof(BasicLimits)), IntPtr.Zero), "query job limits");
            const uint breakaway = 0x800u | 0x1000u;
            if ((applied.Flags & (limits.Basic.Flags | breakaway)) != limits.Basic.Flags ||
                (restrictInterpreter && applied.MaxProcesses != 1u))
                throw new InvalidOperationException("Script process limits did not apply.");
            if (restrictInterpreter) {
                uint expected = UiLimits, actual;
                Check(SetUiLimits(job, 4, ref expected, sizeof(uint)), "set UI limits");
                Check(QueryUiLimits(job, 4, out actual, sizeof(uint), IntPtr.Zero), "query UI limits");
                if (actual != UiLimits) throw new InvalidOperationException("Interpreter UI limits did not apply.");
            }
            return job;
        } catch { job.Dispose(); throw; }
    }

    private static uint ActiveProcesses(SafeFileHandle job) {
        Accounting info;
        Check(QueryInformationJobObject(job, 1, out info, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero), "query job accounting");
        return info.Active;
    }

    private static bool WaitEmpty(SafeFileHandle job, int milliseconds) {
        var clock = Stopwatch.StartNew();
        while (ActiveProcesses(job) != 0) {
            if (clock.ElapsedMilliseconds >= milliseconds) return false;
            Thread.Sleep(10);
        }
        return true;
    }

    private static void Reap(SafeFileHandle job, uint code) {
        Check(TerminateJobObject(job, code), "terminate job");
        if (!WaitEmpty(job, 3000)) throw new InvalidOperationException("Job did not empty.");
    }

    private static SafeFileHandle Inheritable(IntPtr handle) {
        SafeFileHandle result;
        Check(DuplicateHandle(GetCurrentProcess(), handle, GetCurrentProcess(), out result, 0, true, 2), "duplicate process stream");
        return result;
    }

    private static ProcessInfo CreateSuspended(string image, string args, string cwd, SafeFileHandle job, SafeFileHandle token,
        string desktop, bool worker, IntPtr stdout, IntPtr stderr) {
        using (var nul = CreateFileW("NUL", 0x80000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero)) {
            Check(!nul.IsInvalid, "open null input");
            using (var input = Inheritable(nul.DangerousGetHandle()))
            using (var output = Inheritable(stdout))
            using (var error = Inheritable(stderr)) {
                return CreateSuspended(image, args, cwd, job, token, desktop, worker, input, output, error);
            }
        }
    }

    private static ProcessInfo CreateSuspended(string image, string args, string cwd, SafeFileHandle job, SafeFileHandle token,
        string desktop, bool worker, SafeFileHandle input, SafeFileHandle output, SafeFileHandle error) {
        IntPtr size = IntPtr.Zero;
        Check(!InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size) && Marshal.GetLastWin32Error() == 122 && size.ToInt64() > 0,
            "size process attribute list");
        IntPtr list = Marshal.AllocHGlobal(size), values = IntPtr.Zero, desktopName = IntPtr.Zero;
        bool initialized = false;
        try {
            Check(InitializeProcThreadAttributeList(list, 2, 0, ref size), "initialize process attribute list");
            initialized = true;
            values = Marshal.AllocHGlobal(4 * IntPtr.Size);
            desktopName = desktop == null ? IntPtr.Zero : Marshal.StringToHGlobalUni(desktop);
            Marshal.Copy(new[] { input.DangerousGetHandle(), output.DangerousGetHandle(), error.DangerousGetHandle(), job.DangerousGetHandle() }, 0, values, 4);
            // Pair the explicit stream allowlist with atomic job assignment, before any interpreter code can run.
            Check(UpdateProcThreadAttribute(list, 0, new IntPtr(0x20002), values, new IntPtr(3 * IntPtr.Size), IntPtr.Zero, IntPtr.Zero), "set inherited stream list");
            Check(UpdateProcThreadAttribute(list, 0, new IntPtr(0x2000d), IntPtr.Add(values, 3 * IntPtr.Size), new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero), "set creation job list");
            var startup = new StartupEx { Attributes = list, Startup = new Startup { Size = (uint)Marshal.SizeOf(typeof(StartupEx)), Flags = 0x101,
                Desktop = desktopName, Input = input.DangerousGetHandle(), Output = output.DangerousGetHandle(), Error = error.DangerousGetHandle() } };
            ProcessInfo info;
            Check(CreateProcessAsUserW(token == null ? IntPtr.Zero : token.DangerousGetHandle(), image, new StringBuilder("\"" + image + "\" " + args),
                IntPtr.Zero, IntPtr.Zero, true, 0x80004u | (worker ? 0x10u : 0u), IntPtr.Zero, cwd, ref startup, out info), "create suspended process in job");
            return info;
        } finally {
            if (initialized) DeleteProcThreadAttributeList(list);
            Marshal.FreeHGlobal(desktopName);
            Marshal.FreeHGlobal(values);
            Marshal.FreeHGlobal(list);
        }
    }
}
