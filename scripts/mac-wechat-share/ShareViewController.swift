import AppKit
import Darwin
import Foundation
import UniformTypeIdentifiers

@objc(YuanjiAIWechatShareViewController)
final class ShareViewController: NSViewController {
    private var started = false

    override func loadView() {
        view = NSView(frame: NSRect(x: 0, y: 0, width: 1, height: 1))
        view.alphaValue = 0
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        guard !started, let context = extensionContext else { return }
        started = true
        Task { await receive(context) }
    }

    @MainActor
    private func receive(_ context: NSExtensionContext) async {
        do {
            let providers = context.inputItems
                .compactMap { $0 as? NSExtensionItem }
                .flatMap { $0.attachments ?? [] }
            guard providers.count == 1, let provider = providers.first else {
                throw ShareError.zipMissing
            }
            let data = try await Self.loadZip(from: provider)
            let identifier = UUID().uuidString.lowercased().replacingOccurrences(of: "-", with: "")
            let inbox = try Self.privateInbox()
            removeExpiredFiles(in: inbox)
            let destination = inbox.appendingPathComponent("\(identifier).zip")
            var delivered = false
            defer { if !delivered { try? FileManager.default.removeItem(at: destination) } }
            try data.write(to: destination, options: .atomic)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: destination.path)
            let app = Bundle.main.bundleURL.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            guard app.pathExtension == "app", let link = URL(string: "yuanji-wechat-share://receive/\(identifier)") else { throw ShareError.activationFailed }
            let configuration = NSWorkspace.OpenConfiguration()
            configuration.addsToRecentItems = false
            delivered = await withCheckedContinuation { continuation in
                NSWorkspace.shared.open([link], withApplicationAt: app, configuration: configuration) { running, error in
                    continuation.resume(returning: running != nil && error == nil)
                }
            }
            guard delivered else { throw ShareError.activationFailed }
            context.completeRequest(returningItems: nil, completionHandler: nil)
        } catch {
            context.cancelRequest(withError: (error as? ShareError ?? .unavailable) as NSError)
        }
    }

    private static func privateInbox() throws -> URL {
        // Foundation's home directory may be redirected to the extension sandbox.
        guard let user = getpwuid(getuid()), let home = user.pointee.pw_dir else { throw ShareError.unavailable }
        let parent = URL(fileURLWithPath: String(cString: home), isDirectory: true)
            .appendingPathComponent("Library/Application Support/YuanjiAI/WechatShare", isDirectory: true)
        try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true)
        let inbox = parent.appendingPathComponent("Inbox", isDirectory: true)
        if mkdir(inbox.path, 0o700) != 0 && errno != EEXIST { throw ShareError.unavailable }
        var info = stat()
        guard lstat(inbox.path, &info) == 0, info.st_mode & S_IFMT == S_IFDIR,
              info.st_uid == getuid(), info.st_mode & 0o077 == 0 else { throw ShareError.unavailable }
        return inbox
    }

    private static func loadZip(from provider: NSItemProvider) async throws -> Data {
        if provider.hasItemConformingToTypeIdentifier(UTType.zip.identifier) {
            let result: Result<Data, Error> = await withCheckedContinuation { continuation in
                provider.loadFileRepresentation(forTypeIdentifier: UTType.zip.identifier) { url, _ in
                    continuation.resume(returning: Result { try readZip(url) })
                }
            }
            if case .failure(ShareError.zipMissing) = result,
               provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
                // Some hosts advertise a ZIP but deliver only a file URL.
            } else { return try result.get() }
        }
        guard provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) else { throw ShareError.zipMissing }
        return try await withCheckedThrowingContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, _ in
                continuation.resume(with: Result { try readZip(item as? URL) })
            }
        }
    }

    private static func readZip(_ url: URL?) throws -> Data {
        guard let url, url.isFileURL else { throw ShareError.zipMissing }
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let fd = open(url.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        guard fd >= 0 else { throw ShareError.unavailable }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? handle.close() }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_size >= 22 else { throw ShareError.invalidZip }
        guard info.st_size <= 90 * 1024 * 1024 else { throw ShareError.tooLarge }
        let size = Int(info.st_size)
        let data = try handle.read(upToCount: size + 1) ?? Data()
        guard data.count == size, data.starts(with: [0x50, 0x4b, 0x03, 0x04]) else { throw ShareError.invalidZip }
        return data
    }

    private func removeExpiredFiles(in directory: URL) {
        let cutoff = Date().addingTimeInterval(-120)
        guard let files = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.contentModificationDateKey]) else { return }
        for file in files where file.lastPathComponent.range(of: "^[a-f0-9]{32}\\.zip$", options: .regularExpression) != nil {
            if let modified = try? file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate, modified < cutoff {
                try? FileManager.default.removeItem(at: file)
            }
        }
    }
}

private enum ShareError: LocalizedError {
    case zipMissing, invalidZip, tooLarge, activationFailed, unavailable
    var errorDescription: String? {
        switch self {
        case .zipMissing: return "微信没有提供聊天归档 ZIP。请使用“合并转发”后重试。"
        case .invalidZip: return "收到的文件不是有效或可处理的 ZIP。"
        case .tooLarge: return "微信聊天归档超过 90 MiB，请减少消息数量后重试。"
        case .activationFailed: return "无法打开宇彤枢云。"
        case .unavailable: return "无法在本机暂存微信聊天归档。"
        }
    }
}
