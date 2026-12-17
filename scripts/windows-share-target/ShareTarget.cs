using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Threading;
using Windows.ApplicationModel;
using Windows.ApplicationModel.Activation;
using Windows.ApplicationModel.DataTransfer;
using Windows.ApplicationModel.DataTransfer.ShareTarget;
using Windows.Storage;

[assembly: System.Reflection.AssemblyTitle("元机AI")]

internal static class ShareTarget
{
    private const int MaxArchive = 90 * 1024 * 1024;
    private const string PipePrefix = "YuanjiAI.WechatShare.v1.";
    private const string InvalidArchive = "未收到有效的微信聊天记录。请从微信重新分享。";
    private const string DeliveryFailed = "元机AI未接收本次分享。请检查客户端是否已安装，或登录后重新分享。";
    private const int MaxJournalBytes = 64 * 1024;

    private enum Stage
    {
        Started, ShareActivated, NotShareActivation, NoStorageItems, StorageItemsReceived,
        NotSingleZip, InvalidStreamLength, ArchiveStreamReady, PipeReady, LaunchRequested,
        ClientConnected, ArchiveSent, ArchiveReadIncomplete, ClientRejected, AckMissingOrInvalid,
        ClientAccepted, Completed
    }

    private enum Outcome { Progress, Rejected, Exception, Timeout }

    private static void Record(Stage stage, Outcome outcome = Outcome.Progress)
    {
        try
        {
            var root = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (string.IsNullOrEmpty(root)) return;
            var directory = Path.Combine(root, "YuanjiAI", "WechatShareDiagnostics");
            Directory.CreateDirectory(directory);
            var line = Encoding.UTF8.GetBytes(DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture)
                + " " + stage + " " + outcome + "\n");
            using (var log = new FileStream(Path.Combine(directory, "receiver.log"), FileMode.OpenOrCreate, FileAccess.Write, FileShare.Read))
            {
                if (log.Length + line.Length > MaxJournalBytes) log.SetLength(0);
                log.Seek(0, SeekOrigin.End);
                log.Write(line, 0, line.Length);
            }
        }
        catch (Exception) { /* Diagnostics must not block the share operation. */ }
    }

    [STAThread]
    private static void Main()
    {
        var dispatcher = Dispatcher.CurrentDispatcher;
        dispatcher.BeginInvoke(new Action(async () =>
        {
            try { await Receive(); }
            finally { dispatcher.BeginInvokeShutdown(DispatcherPriority.Background); }
        }));
        Dispatcher.Run();
    }

    private static async Task Receive()
    {
        ShareOperation operation = null;
        string failure = InvalidArchive;
        var stage = Stage.Started;
        Action<Stage> advance = next => { stage = next; Record(stage); };
        Record(stage);
        var dispatcher = Dispatcher.CurrentDispatcher;
        using (var watchdog = new Timer(_ => dispatcher.BeginInvoke(new Action(() =>
        {
            Record(stage, Outcome.Timeout);
            ReportError(operation, failure);
            dispatcher.BeginInvokeShutdown(DispatcherPriority.Send);
        })), null, TimeSpan.FromSeconds(45), Timeout.InfiniteTimeSpan))
        {
            try
            {
                var activation = AppInstance.GetActivatedEventArgs() as IShareTargetActivatedEventArgs;
                if (activation == null) { Record(Stage.NotShareActivation, Outcome.Rejected); return; }
                operation = activation.ShareOperation;
                advance(Stage.ShareActivated);
                operation.ReportStarted();
                if (!operation.Data.Contains(StandardDataFormats.StorageItems)) { Record(Stage.NoStorageItems, Outcome.Rejected); ReportError(operation, failure); return; }
                var items = await operation.Data.GetStorageItemsAsync().AsTask();
                advance(Stage.StorageItemsReceived);
                var file = items.Count == 1 ? items[0] as StorageFile : null;
                if (file == null || !string.Equals(file.FileType, ".zip", StringComparison.OrdinalIgnoreCase)) { Record(Stage.NotSingleZip, Outcome.Rejected); ReportError(operation, failure); return; }
                using (var source = await file.OpenStreamForReadAsync())
                {
                    var length = source.CanSeek ? source.Length : 0;
                    if (length < 22 || length > MaxArchive) { Record(Stage.InvalidStreamLength, Outcome.Rejected); ReportError(operation, failure); return; }
                    advance(Stage.ArchiveStreamReady);
                    failure = DeliveryFailed;
                    if (!await Deliver(source, (int)length, advance)) { ReportError(operation, failure); return; }
                }
                operation.ReportCompleted();
                advance(Stage.Completed);
            }
            catch (Exception) { Record(stage, Outcome.Exception); ReportError(operation, failure); }
        }
    }

    private static async Task<bool> Deliver(Stream source, int length, Action<Stage> advance)
    {
        string id = Guid.NewGuid().ToString("N");
        var acl = new PipeSecurity();
        using (var identity = WindowsIdentity.GetCurrent())
        {
            acl.SetAccessRuleProtection(true, false);
            acl.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid, null), PipeAccessRights.FullControl, AccessControlType.Deny));
            acl.AddAccessRule(new PipeAccessRule(identity.User, PipeAccessRights.FullControl, AccessControlType.Allow));
        }
        using (var pipe = new NamedPipeServerStream(PipePrefix + id, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 65536, 65536, acl))
        {
            advance(Stage.PipeReady);
            using (var launched = Process.Start(new ProcessStartInfo("yuanji-wechat-share://receive/" + id) { UseShellExecute = true })) { }
            advance(Stage.LaunchRequested);
            await Task.Factory.FromAsync(pipe.BeginWaitForConnection, pipe.EndWaitForConnection, null);
            advance(Stage.ClientConnected);
            var header = BitConverter.GetBytes(length);
            await pipe.WriteAsync(header, 0, header.Length);
            var buffer = new byte[65536];
            try
            {
                while (length != 0)
                {
                    var read = await source.ReadAsync(buffer, 0, Math.Min(length, buffer.Length));
                    if (read == 0) { Record(Stage.ArchiveReadIncomplete, Outcome.Rejected); return false; }
                    await pipe.WriteAsync(buffer, 0, read);
                    length -= read;
                }
            }
            finally { Array.Clear(buffer, 0, buffer.Length); }
            advance(Stage.ArchiveSent);
            var status = new byte[1];
            var count = await pipe.ReadAsync(status, 0, 1);
            if (count == 1 && status[0] == 1) { advance(Stage.ClientAccepted); return true; }
            Record(count == 1 && status[0] == 0 ? Stage.ClientRejected : Stage.AckMissingOrInvalid, Outcome.Rejected);
            return false;
        }
    }

    private static void ReportError(ShareOperation operation, string message)
    {
        try { if (operation != null) operation.ReportError(message); }
        catch (Exception) { }
    }
}
