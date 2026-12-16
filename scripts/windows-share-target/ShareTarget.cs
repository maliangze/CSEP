using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Threading;
using Windows.ApplicationModel;
using Windows.ApplicationModel.Activation;
using Windows.ApplicationModel.DataTransfer;
using Windows.ApplicationModel.DataTransfer.ShareTarget;
using Windows.Storage;

[assembly: System.Reflection.AssemblyTitle("宇彤枢云")]

internal static class ShareTarget
{
    private const int MaxArchive = 90 * 1024 * 1024;
    private const string PipePrefix = "YuanjiAI.WechatShare.v1.";
    private const string InvalidArchive = "未收到有效的微信聊天记录。请从微信重新分享。";
    private const string DeliveryFailed = "宇彤枢云未接收本次分享。请检查客户端是否已安装，或登录后重新分享。";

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
        var dispatcher = Dispatcher.CurrentDispatcher;
        using (var watchdog = new Timer(_ => dispatcher.BeginInvoke(new Action(() =>
        {
            ReportError(operation, failure);
            dispatcher.BeginInvokeShutdown(DispatcherPriority.Send);
        })), null, TimeSpan.FromSeconds(45), Timeout.InfiniteTimeSpan))
        {
            try
            {
                var activation = AppInstance.GetActivatedEventArgs() as IShareTargetActivatedEventArgs;
                if (activation == null) return;
                operation = activation.ShareOperation;
                operation.ReportStarted();
                if (!operation.Data.Contains(StandardDataFormats.StorageItems)) { ReportError(operation, failure); return; }
                var items = await operation.Data.GetStorageItemsAsync().AsTask();
                var file = items.Count == 1 ? items[0] as StorageFile : null;
                if (file == null || !string.Equals(file.FileType, ".zip", StringComparison.OrdinalIgnoreCase)) { ReportError(operation, failure); return; }
                using (var source = await file.OpenStreamForReadAsync())
                {
                    var length = source.CanSeek ? source.Length : 0;
                    if (length < 22 || length > MaxArchive) { ReportError(operation, failure); return; }
                    failure = DeliveryFailed;
                    if (!await Deliver(source, (int)length)) { ReportError(operation, failure); return; }
                }
                operation.ReportCompleted();
            }
            catch (Exception) { ReportError(operation, failure); }
        }
    }

    private static async Task<bool> Deliver(Stream source, int length)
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
            using (var launched = Process.Start(new ProcessStartInfo("yuanji-wechat-share://receive/" + id) { UseShellExecute = true })) { }
            await Task.Factory.FromAsync(pipe.BeginWaitForConnection, pipe.EndWaitForConnection, null);
            var header = BitConverter.GetBytes(length);
            await pipe.WriteAsync(header, 0, header.Length);
            var buffer = new byte[65536];
            try
            {
                while (length != 0)
                {
                    var read = await source.ReadAsync(buffer, 0, Math.Min(length, buffer.Length));
                    if (read == 0) return false;
                    await pipe.WriteAsync(buffer, 0, read);
                    length -= read;
                }
            }
            finally { Array.Clear(buffer, 0, buffer.Length); }
            var status = new byte[1];
            return await pipe.ReadAsync(status, 0, 1) == 1 && status[0] == 1;
        }
    }

    private static void ReportError(ShareOperation operation, string message)
    {
        try { if (operation != null) operation.ReportError(message); }
        catch (Exception) { }
    }
}
