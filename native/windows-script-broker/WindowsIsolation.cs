using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;

internal static partial class ScriptBroker {
    [StructLayout(LayoutKind.Sequential)] private struct SidAndAttributes { internal IntPtr Sid; internal uint Attributes; }
    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool CreateRestrictedToken(IntPtr token, uint flags, uint disabled,
        IntPtr disabledSids, uint privileges, IntPtr deleted, uint restricted, [In] SidAndAttributes[] sids, out SafeFileHandle result);
    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr buffer, int size, out int needed);
    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool SetTokenInformation(SafeFileHandle token, int kind, ref SidAndAttributes info, int size);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string text, uint revision, out IntPtr descriptor, IntPtr size);
    [DllImport("advapi32.dll")] private static extern uint GetSecurityInfo(IntPtr handle, int kind, uint info, IntPtr owner, IntPtr group, IntPtr dacl, out IntPtr sacl, out IntPtr descriptor);
    [DllImport("advapi32.dll", EntryPoint = "GetSecurityInfo")] private static extern uint GetFileDacl(SafeFileHandle file, int kind, uint info,
        IntPtr owner, IntPtr group, out IntPtr dacl, IntPtr sacl, out IntPtr descriptor);
    [DllImport("advapi32.dll")] private static extern uint SetSecurityInfo(IntPtr handle, int kind, uint info, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);
    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool GetSecurityDescriptorSacl(IntPtr descriptor, out bool present, out IntPtr sacl, out bool defaulted);
    [DllImport("kernel32.dll")] private static extern IntPtr LocalFree(IntPtr memory);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInformation info);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)] private static extern IntPtr FindFirstFileW(string pattern, out FindData data);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)] private static extern bool FindNextFileW(IntPtr search, out FindData data);
    [DllImport("kernel32.dll")] private static extern bool FindClose(IntPtr search);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr CreateDesktopW(string name, IntPtr device, IntPtr mode, uint flags, uint access, IntPtr attributes);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr OpenDesktopW(string name, uint flags, bool inherit, uint access);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr GetThreadDesktop(uint thread);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool SetThreadDesktop(IntPtr desktop);
    [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr GetProcessWindowStation();
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool GetUserObjectInformationW(IntPtr obj, int index, StringBuilder text, uint bytes, out uint needed);

    private static byte[] SidBytes(SecurityIdentifier sid) {
        var bytes = new byte[sid.BinaryLength];
        sid.GetBinaryForm(bytes, 0);
        return bytes;
    }

    private static SecurityIdentifier NewRunSid() {
        var bytes = Guid.NewGuid().ToByteArray();
        return new SecurityIdentifier("S-1-5-21-" + BitConverter.ToUInt32(bytes, 0) + "-" +
            BitConverter.ToUInt32(bytes, 4) + "-" + BitConverter.ToUInt32(bytes, 8) + "-1001");
    }

    private static SecurityIdentifier LogonSid(IntPtr token) {
        int needed;
        GetTokenInformation(token, 28, IntPtr.Zero, 0, out needed);
        Check(needed > 0, "size logon SID");
        IntPtr buffer = Marshal.AllocHGlobal(needed);
        try {
            Check(GetTokenInformation(token, 28, buffer, needed, out needed), "read logon SID");
            if (Marshal.ReadInt32(buffer) != 1) throw new InvalidOperationException("Missing logon SID.");
            return new SecurityIdentifier(Marshal.ReadIntPtr(buffer, IntPtr.Size));
        } finally { Marshal.FreeHGlobal(buffer); }
    }

    private static string Integrity(IntPtr token) {
        int needed;
        GetTokenInformation(token, 25, IntPtr.Zero, 0, out needed);
        Check(needed > 0, "size token integrity");
        IntPtr buffer = Marshal.AllocHGlobal(needed);
        try {
            Check(GetTokenInformation(token, 25, buffer, needed, out needed), "read token integrity");
            return new SecurityIdentifier(Marshal.ReadIntPtr(buffer)).Value;
        } finally { Marshal.FreeHGlobal(buffer); }
    }

    private static SafeFileHandle RestrictedToken(SecurityIdentifier sid) {
        using (var self = WindowsIdentity.GetCurrent(TokenAccessLevels.AssignPrimary | TokenAccessLevels.Duplicate | TokenAccessLevels.Query | TokenAccessLevels.AdjustDefault)) {
            var ids = new[] { sid, LogonSid(self.Token), new SecurityIdentifier(WellKnownSidType.WorldSid, null) };
            var pins = new GCHandle[ids.Length];
            var items = new SidAndAttributes[ids.Length];
            try {
                for (int i = 0; i < ids.Length; i++) {
                    pins[i] = GCHandle.Alloc(SidBytes(ids[i]), GCHandleType.Pinned);
                    items[i].Sid = pins[i].AddrOfPinnedObject();
                }
                SafeFileHandle token;
                // WRITE_RESTRICTED | LUA_TOKEN | DISABLE_MAX_PRIVILEGE. This is not a read allowlist.
                Check(CreateRestrictedToken(self.Token, 0x0d, 0, IntPtr.Zero, 0, IntPtr.Zero, (uint)items.Length, items, out token), "create restricted interpreter token");
                try {
                    var low = SidBytes(new SecurityIdentifier("S-1-16-4096"));
                    var pin = GCHandle.Alloc(low, GCHandleType.Pinned);
                    try {
                        var label = new SidAndAttributes { Sid = pin.AddrOfPinnedObject(), Attributes = 0x20 };
                        Check(SetTokenInformation(token, 25, ref label, Marshal.SizeOf(label) + low.Length), "set low interpreter integrity");
                    } finally { pin.Free(); }
                    if (Integrity(token.DangerousGetHandle()) != "S-1-16-4096") throw new InvalidOperationException("Interpreter integrity did not apply.");
                    return token;
                } catch { token.Dispose(); throw; }
            } finally { foreach (var pin in pins) if (pin.IsAllocated) pin.Free(); }
        }
    }

    [StructLayout(LayoutKind.Sequential)] private struct FileInformation {
        internal uint Attributes;
        internal System.Runtime.InteropServices.ComTypes.FILETIME Creation, Access, Write;
        internal uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] private struct FindData {
        internal uint Attributes;
        internal System.Runtime.InteropServices.ComTypes.FILETIME Creation, Access, Write;
        internal uint SizeHigh, SizeLow, Reserved0, Reserved1;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] internal string Name;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] internal string AlternateName;
    }

    // Layout supplies canonical drive paths; descendants come from the pinned directory,
    // not from script arguments. Use extended paths without changing system settings.
    private static string ExtendedPath(string path) { return @"\\?\" + path; }

    private static FileAttributes PinCopyEntry(string path, uint access, List<SafeFileHandle> pinned) {
        const uint readAttributes = 0x80, openReparsePoint = 0x00200000, backupSemantics = 0x02000000;
        // Do not follow reparse points or let checked entries be renamed during security setup.
        var file = CreateFileW(ExtendedPath(path), access | readAttributes, 3, IntPtr.Zero, 3, openReparsePoint | backupSemantics, IntPtr.Zero);
        pinned.Add(file);
        Check(!file.IsInvalid, "open staged input entry");
        FileInformation info;
        Check(GetFileInformationByHandle(file, out info), "inspect staged input entry");
        var attributes = (FileAttributes)info.Attributes;
        if ((attributes & (FileAttributes.ReparsePoint | FileAttributes.Device)) != 0 ||
            ((attributes & FileAttributes.Directory) == 0 && info.Links != 1))
            throw new IOException("An input copy entry is redirected or shared.");
        return attributes;
    }

    private const uint StageSecurityAccess = 0x80000 | 0x20000 | 0x40000; // WRITE_OWNER, READ_CONTROL, WRITE_DAC

    private static void PinInputTree(string path, int depth, List<SafeFileHandle> pinned, List<bool> directories) {
        const int maxDepth = 17, maxEntries = 256; // A named directory import may contain 16 additional levels.
        if (depth > maxDepth || directories.Count > maxEntries) throw new IOException("The staged input tree is too large.");
        var attributes = PinCopyEntry(path, StageSecurityAccess, pinned);
        bool directory = (attributes & FileAttributes.Directory) != 0;
        directories.Add(directory);
        if (directory) {
            FindData entry;
            var search = FindFirstFileW(ExtendedPath(path) + @"\*", out entry);
            if (search == new IntPtr(-1)) {
                int error = Marshal.GetLastWin32Error();
                if (error != 2) throw new Win32Exception(error, "enumerate staged input directory");
                return;
            }
            try {
                do {
                    if (entry.Name != "." && entry.Name != "..") PinInputTree(path + @"\" + entry.Name, depth + 1, pinned, directories);
                } while (FindNextFileW(search, out entry));
                int error = Marshal.GetLastWin32Error();
                if (error != 18) throw new Win32Exception(error, "enumerate staged input directory");
            } finally { FindClose(search); }
        } else if (depth == 0) throw new IOException("The input copy root is not a directory.");
    }

    private static void GrantStageWrite(Layout layout, SecurityIdentifier sid) {
        var pinned = new List<SafeFileHandle>();
        try {
            foreach (var path in new[] { layout.Root, layout.Work }) {
                if ((PinCopyEntry(path, 0, pinned) & FileAttributes.Directory) == 0)
                    throw new IOException("The input copy parent is not a directory.");
            }
            int firstRoot = pinned.Count;
            var directories = new List<bool>();
            // Pin the existing input tree and both empty output roots before lowering integrity.
            PinInputTree(layout.Inputs, 0, pinned, directories);
            int outputs = pinned.Count;
            foreach (var path in new[] { layout.Outputs, layout.Scratch }) {
                if ((PinCopyEntry(path, StageSecurityAccess, pinned) & FileAttributes.Directory) == 0)
                    throw new IOException("Invalid staging directory.");
                directories.Add(true);
            }
            foreach (var index in new[] { firstRoot, outputs, outputs + 1 }) SetStageAccess(pinned[index], sid);
            for (int i = 0; i < directories.Count; i++) {
                SetLowIntegrity(pinned[firstRoot + i].DangerousGetHandle(), 1,
                    directories[i] ? "S:(ML;OICI;NW;;;LW)" : "S:(ML;;NW;;;LW)");
            }
        } finally { foreach (var file in pinned) file.Dispose(); }
    }

    private static void SetStageAccess(SafeFileHandle root, SecurityIdentifier sid) {
        const int fileObject = 1;
        const uint daclInfo = 4;
        IntPtr dacl, descriptor;
        uint status = GetFileDacl(root, fileObject, daclInfo, IntPtr.Zero, IntPtr.Zero, out dacl, IntPtr.Zero, out descriptor);
        if (status != 0) throw new Win32Exception((int)status, "read staging ACL");
        try {
            if (dacl == IntPtr.Zero) throw new IOException("The staging ACL is missing.");
            var current = new byte[(ushort)Marshal.ReadInt16(dacl, 2)];
            Marshal.Copy(dacl, current, 0, current.Length);
            var acl = new DiscretionaryAcl(true, false, new RawAcl(current, 0));
            // Parent DELETE_CHILD can authorize deletion independently of the file's
            // DELETE check. Keep per-file DELETE for the owning run through Modify.
            acl.AddAccess(AccessControlType.Deny, new SecurityIdentifier(WellKnownSidType.WorldSid, null),
                (int)FileSystemRights.DeleteSubdirectoriesAndFiles, InheritanceFlags.ContainerInherit, PropagationFlags.None);
            acl.AddAccess(AccessControlType.Allow, sid, (int)FileSystemRights.Modify,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None);
            var bytes = new byte[acl.BinaryLength];
            acl.GetBinaryForm(bytes, 0);
            var pin = GCHandle.Alloc(bytes, GCHandleType.Pinned);
            try {
                status = SetSecurityInfo(root.DangerousGetHandle(), fileObject, daclInfo,
                    IntPtr.Zero, IntPtr.Zero, pin.AddrOfPinnedObject(), IntPtr.Zero);
                if (status != 0) throw new Win32Exception((int)status, "set staging ACL");
            } finally { pin.Free(); }
        } finally { LocalFree(descriptor); }
    }

    private static string UserObjectName(IntPtr handle) {
        var name = new StringBuilder(256);
        uint needed;
        Check(GetUserObjectInformationW(handle, 2, name, (uint)(name.Capacity * sizeof(char)), out needed), "read desktop or station name");
        return name.ToString();
    }

    private static void SetLowIntegrity(IntPtr handle, int kind, string sddl) {
        IntPtr descriptor;
        Check(ConvertStringSecurityDescriptorToSecurityDescriptor(sddl, 1, out descriptor, IntPtr.Zero), "create integrity descriptor");
        try {
            IntPtr sacl;
            bool present, defaulted;
            Check(GetSecurityDescriptorSacl(descriptor, out present, out sacl, out defaulted) && present && sacl != IntPtr.Zero, "get integrity label");
            uint result = SetSecurityInfo(handle, kind, 0x10, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, sacl);
            if (result != 0) throw new Win32Exception((int)result, "set integrity label (" + result + ")");
        } finally { LocalFree(descriptor); }
    }

    private static void LabelDesktop(IntPtr desktop) {
        SetLowIntegrity(desktop, 7, "S:(ML;;NW;;;LW)");
        IntPtr actual, actualDescriptor;
        uint status = GetSecurityInfo(desktop, 7, 0x10, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out actual, out actualDescriptor);
        if (status != 0) throw new Win32Exception((int)status, "read desktop label");
        try {
            if (actual == IntPtr.Zero || Marshal.ReadInt16(actual, 4) != 1 || Marshal.ReadByte(actual, 8) != 0x11 ||
                new SecurityIdentifier(IntPtr.Add(actual, 16)).Value != "S-1-16-4096")
                throw new InvalidOperationException("Desktop integrity did not apply.");
        } finally { LocalFree(actualDescriptor); }
    }

    private static void WithPrivateDesktop(string name, Action<string> run) {
        uint thread = GetCurrentThreadId();
        IntPtr original = GetThreadDesktop(thread);
        Check(original != IntPtr.Zero, "read worker desktop");
        IntPtr desktop = CreateDesktopW(name, IntPtr.Zero, IntPtr.Zero, 0, 0xA0003, IntPtr.Zero);
        Check(desktop != IntPtr.Zero, "create interpreter desktop");
        try {
            if (GetThreadDesktop(thread) != original) Check(SetThreadDesktop(original), "restore worker desktop");
            if (UserObjectName(GetThreadDesktop(thread)) == name) throw new InvalidOperationException("Worker joined interpreter desktop.");
            LabelDesktop(desktop);
            run(UserObjectName(GetProcessWindowStation()) + "\\" + name);
        } finally { Check(CloseDesktop(desktop), "close interpreter desktop"); }

        IntPtr opened = OpenDesktopW(name, 0, false, 1);
        int error = Marshal.GetLastWin32Error();
        if (opened != IntPtr.Zero) Check(CloseDesktop(opened), "close reopened interpreter desktop");
        if (opened != IntPtr.Zero || error != 2) throw new InvalidOperationException("Interpreter desktop did not close.");
    }
}
