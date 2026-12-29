import AppKit
import CryptoKit
import Foundation
import Security

struct Handoff: Codable {
  let url: String
  let token: String?
  let company: String?
}

struct Release {
  let url: URL
  let sha256: String
  let size: Int64
}

enum InstallError: LocalizedError {
  case message(String)
  var errorDescription: String? {
    if case .message(let text) = self { return text }
    return nil
  }
}

let appName = "QM"
let bundleIdentifier = "com.qm.desktop"
let defaultFeed = "https://github.com/yc-software/qm/releases/download/desktop-updates/RELEASES.json"
let downloadPath = "/api/desktop/download"

func run(_ tool: String, _ arguments: [String]) throws -> (status: Int32, output: Data, error: String) {
  let process = Process()
  process.executableURL = URL(fileURLWithPath: tool)
  process.arguments = arguments
  let output = Pipe()
  let error = Pipe()
  process.standardOutput = output
  process.standardError = error
  try process.run()
  var message = Data()
  let reading = DispatchGroup()
  reading.enter()
  DispatchQueue.global().async {
    message = error.fileHandleForReading.readDataToEndOfFile()
    reading.leave()
  }
  let data = output.fileHandleForReading.readDataToEndOfFile()
  reading.wait()
  process.waitUntilExit()
  return (process.terminationStatus, data, String(decoding: message, as: UTF8.self))
}

func checked(_ tool: String, _ arguments: [String], failure: String) throws {
  let result = try run(tool, arguments)
  guard result.status == 0 else {
    NSLog("%@ exited %d: %@", tool, result.status, result.error)
    throw InstallError.message(failure)
  }
}

func originalBundleURL() -> URL {
  let url = Bundle.main.bundleURL
  guard let security = dlopen("/System/Library/Frameworks/Security.framework/Security", RTLD_NOW),
    let symbol = dlsym(security, "SecTranslocateCreateOriginalPathForURL")
  else { return url }
  typealias Original = @convention(c) (CFURL, UnsafeMutablePointer<Unmanaged<CFError>?>?) -> Unmanaged<CFURL>?
  let original = unsafeBitCast(symbol, to: Original.self)
  return original(url as CFURL, nil)?.takeRetainedValue() as URL? ?? url
}

func mountedImage(containing path: String) -> (image: String, mountPoint: String)? {
  guard let info = try? run("/usr/bin/hdiutil", ["info", "-plist"]), info.status == 0,
    let plist = try? PropertyListSerialization.propertyList(from: info.output, format: nil) as? [String: Any],
    let images = plist["images"] as? [[String: Any]]
  else { return nil }
  for image in images {
    guard let imagePath = image["image-path"] as? String,
      let entities = image["system-entities"] as? [[String: Any]]
    else { continue }
    for entity in entities {
      if let mountPoint = entity["mount-point"] as? String, path.hasPrefix(mountPoint + "/") {
        return (imagePath, mountPoint)
      }
    }
  }
  return nil
}

func whereFroms(_ path: String) -> [String] {
  let name = "com.apple.metadata:kMDItemWhereFroms"
  let length = getxattr(path, name, nil, 0, 0, 0)
  guard length > 0 else { return [] }
  var data = Data(count: length)
  let read = data.withUnsafeMutableBytes { getxattr(path, name, $0.baseAddress, length, 0, 0) }
  guard read == length,
    let sources = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String]
  else { return [] }
  return sources
}

func handoff(from sources: [String]) -> Handoff? {
  for source in sources {
    guard var parts = URLComponents(string: source), let host = parts.host else { continue }
    let local = ["localhost", "127.0.0.1", "[::1]", "::1"].contains(host)
    guard parts.scheme == "https" || (parts.scheme == "http" && local),
      parts.user == nil, parts.password == nil, parts.path.hasSuffix(downloadPath)
    else { continue }
    let token = parts.queryItems?.first { $0.name == "install" }?.value
    let company = parts.queryItems?.first { $0.name == "company" }?.value
    parts.path = String(parts.path.dropLast(downloadPath.count)) + "/"
    parts.query = nil
    parts.fragment = nil
    guard let workspace = parts.url?.absoluteString else { continue }
    return Handoff(
      url: workspace, token: token?.isEmpty == false ? token : nil, company: company?.isEmpty == false ? company : nil)
  }
  return nil
}

func teamIdentifier(of bundle: URL) throws -> String? {
  var code: SecStaticCode?
  var info: CFDictionary?
  let created = SecStaticCodeCreateWithPath(bundle as CFURL, [], &code)
  guard created == errSecSuccess, let code else {
    NSLog("Couldn't read the signature of %@: %d", bundle.path, created)
    throw InstallError.message("Couldn't check who signed \(bundle.lastPathComponent).")
  }
  let copied = SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation), &info)
  guard copied == errSecSuccess, let details = info as? [String: Any] else {
    NSLog("Couldn't read the signing information of %@: %d", bundle.path, copied)
    throw InstallError.message("Couldn't check who signed \(bundle.lastPathComponent).")
  }
  return details[kSecCodeInfoTeamIdentifier as String] as? String
}

func sha256(of file: URL) throws -> String {
  let handle = try FileHandle(forReadingFrom: file)
  defer { try? handle.close() }
  var hash = SHA256()
  while let chunk = try handle.read(upToCount: 4 << 20), !chunk.isEmpty { hash.update(data: chunk) }
  return hash.finalize().map { String(format: "%02x", $0) }.joined()
}

func currentRelease() async throws -> Release {
  let feed = URL(string: defaultFeed)!
  let unavailable = { (reason: String) -> InstallError in
    NSLog("Release feed %@ is unusable: %@", feed.absoluteString, reason)
    return InstallError.message("Couldn't find the current version of \(appName).")
  }
  let (data, response) = try await URLSession.shared.data(from: feed)
  let status = (response as? HTTPURLResponse)?.statusCode ?? 0
  guard status == 200 else { throw unavailable("HTTP \(status)") }
  guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
    throw unavailable("not a JSON object")
  }
  guard let current = json["currentRelease"] as? String else { throw unavailable("no currentRelease") }
  guard let releases = json["releases"] as? [[String: Any]],
    let update = releases.first(where: { $0["version"] as? String == current })?["updateTo"] as? [String: Any]
  else { throw unavailable("no release entry for \(current)") }
  guard let address = update["url"] as? String, let url = URL(string: address) else {
    throw unavailable("no url for \(current)")
  }
  guard let digest = update["sha256"] as? String else { throw unavailable("no sha256 for \(current)") }
  return Release(url: url, sha256: digest.lowercased(), size: (update["size"] as? NSNumber)?.int64Value ?? 0)
}

final class Download: NSObject, URLSessionDownloadDelegate {
  private var continuation: CheckedContinuation<URL, Error>?
  private let progress: (Int64, Int64, TimeInterval) -> Void
  private let started = Date()
  private var folder: URL?

  init(progress: @escaping (Int64, Int64, TimeInterval) -> Void) { self.progress = progress }

  func fetch(_ url: URL, into folder: URL) async throws -> URL {
    let session = URLSession(configuration: .ephemeral, delegate: self, delegateQueue: nil)
    defer { session.finishTasksAndInvalidate() }
    return try await withCheckedThrowingContinuation { continuation in
      self.continuation = continuation
      self.folder = folder
      session.downloadTask(with: url).resume()
    }
  }

  func urlSession(
    _ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData _: Int64,
    totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64
  ) {
    progress(totalBytesWritten, totalBytesExpectedToWrite, Date().timeIntervalSince(started))
  }

  func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
    let status = (downloadTask.response as? HTTPURLResponse)?.statusCode ?? 0
    guard status == 200, let folder else {
      continuation?.resume(throwing: InstallError.message("The download failed (HTTP \(status))."))
      continuation = nil
      return
    }
    let destination = folder.appendingPathComponent("QM.zip")
    do {
      try FileManager.default.moveItem(at: location, to: destination)
      continuation?.resume(returning: destination)
    } catch {
      continuation?.resume(throwing: error)
    }
    continuation = nil
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    guard let error else { return }
    continuation?.resume(throwing: error)
    continuation = nil
  }
}

func offMain<T>(_ work: @escaping () throws -> T) async throws -> T {
  try await Task.detached { try work() }.value
}

func unpack(_ archive: URL, into staging: URL, expecting digest: String) throws -> URL {
  guard try sha256(of: archive) == digest else { throw InstallError.message("The download was damaged. Try again.") }
  try checked("/usr/bin/ditto", ["-x", "-k", archive.path, staging.path], failure: "Couldn't open the download.")
  let app = staging.appendingPathComponent("\(appName).app")
  try checked(
    "/usr/bin/codesign", ["--verify", "--deep", "--strict", app.path],
    failure: "The downloaded app isn't signed correctly.")
  guard let team = try teamIdentifier(of: Bundle.main.bundleURL) else {
    throw InstallError.message("This installer isn't signed by a developer.")
  }
  guard let downloaded = try teamIdentifier(of: app) else {
    throw InstallError.message("The downloaded app isn't signed by a developer.")
  }
  guard downloaded == team else {
    throw InstallError.message("The downloaded app isn't from the same developer as this installer.")
  }
  return app
}

func stage(_ app: URL) throws -> URL {
  let files = FileManager.default
  var folder = URL(fileURLWithPath: "/Applications")
  if !files.isWritableFile(atPath: folder.path) {
    folder = files.homeDirectoryForCurrentUser.appendingPathComponent("Applications")
    try files.createDirectory(at: folder, withIntermediateDirectories: true)
  }
  let incoming = folder.appendingPathComponent(".\(appName)-\(UUID().uuidString).app")
  do {
    try checked("/usr/bin/ditto", [app.path, incoming.path], failure: "Couldn't copy \(appName) into \(folder.path).")
  } catch {
    discard(incoming)
    throw error
  }
  return incoming
}

func discard(_ item: URL) {
  do {
    if FileManager.default.fileExists(atPath: item.path) { try FileManager.default.removeItem(at: item) }
  } catch {
    NSLog("Couldn't remove %@: %@", item.path, error.localizedDescription)
  }
}

func promote(_ incoming: URL) throws -> URL {
  let files = FileManager.default
  let destination = incoming.deletingLastPathComponent().appendingPathComponent("\(appName).app")
  let previous = incoming.deletingLastPathComponent().appendingPathComponent(".\(appName)-previous-\(UUID().uuidString).app")
  let replacing = files.fileExists(atPath: destination.path)
  do {
    if replacing { try files.moveItem(at: destination, to: previous) }
  } catch {
    discard(incoming)
    throw error
  }
  do {
    try files.moveItem(at: incoming, to: destination)
  } catch {
    if replacing {
      do { try files.moveItem(at: previous, to: destination) } catch {
        NSLog("Couldn't restore the previous %@ from %@: %@", appName, previous.path, error.localizedDescription)
      }
    }
    discard(incoming)
    throw error
  }
  if replacing {
    do { try files.trashItem(at: previous, resultingItemURL: nil) } catch { discard(previous) }
  }
  _ = try? checked("/usr/bin/xattr", ["-dr", "com.apple.quarantine", destination.path], failure: "")
  return destination
}

@MainActor
final class Installer: NSObject, NSApplicationDelegate {
  let contentWidth: CGFloat = 384
  let window = NSWindow(
    contentRect: NSRect(x: 0, y: 0, width: 440, height: 150), styleMask: [.titled], backing: .buffered, defer: false)
  let title = NSTextField(labelWithString: "Installing \(appName)…")
  let detail = NSTextField(labelWithString: "Preparing…")
  let bar = NSProgressIndicator()
  let button = NSButton(title: "Install", target: nil, action: nil)
  var image: (image: String, mountPoint: String)?
  var workspace: Handoff?
  var stopWaiting = false

  func applicationDidFinishLaunching(_ notification: Notification) {
    let source = originalBundleURL()
    image = mountedImage(containing: source.path)
    workspace = handoff(from: image.map { whereFroms($0.image) } ?? whereFroms(source.path))
    window.title = "Install \(appName)"
    title.font = .systemFont(ofSize: 15, weight: .semibold)
    detail.textColor = .secondaryLabelColor
    detail.font = .monospacedDigitSystemFont(ofSize: 12, weight: .regular)
    for label in [title, detail] {
      label.lineBreakMode = .byWordWrapping
      label.maximumNumberOfLines = 0
      label.preferredMaxLayoutWidth = contentWidth
    }
    bar.isIndeterminate = false
    bar.minValue = 0
    bar.maxValue = 1
    button.bezelStyle = .rounded
    button.keyEquivalent = "\r"
    button.target = self
    button.action = #selector(start)
    let stack = NSStackView(views: [title, bar, detail, button])
    stack.orientation = .vertical
    stack.alignment = .leading
    stack.spacing = 12
    stack.edgeInsets = NSEdgeInsets(top: 28, left: 28, bottom: 28, right: 28)
    bar.widthAnchor.constraint(equalToConstant: contentWidth).isActive = true
    window.contentView = stack
    window.center()
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    if let host = workspace.flatMap({ URL(string: $0.url)?.host }) {
      title.stringValue = "Install \(appName) for \(host)"
      detail.stringValue = "\(appName) will connect to \(host). Continue only if you downloaded this installer there."
      bar.isHidden = true
    } else {
      start()
    }
  }

  @objc func start() {
    button.isHidden = true
    bar.isHidden = false
    title.stringValue = workspace.flatMap({ URL(string: $0.url)?.host }).map { "Installing \(appName) for \($0)…" }
      ?? "Installing \(appName)…"
    detail.stringValue = "Preparing…"
    Task { await install() }
  }

  func show(_ written: Int64, _ total: Int64, _ elapsed: TimeInterval) {
    let mb = 1_048_576.0
    bar.doubleValue = total > 0 ? Double(written) / Double(total) : 0
    let rate = elapsed > 0 ? Double(written) / mb / elapsed : 0
    detail.stringValue = String(
      format: "%.1f MB of %.1f MB — %.1f MB/s", Double(written) / mb, Double(max(total, 0)) / mb, rate)
  }

  func install() async {
    var staging: URL?
    var incoming: URL?
    var stopped: [URL] = []
    var savedHandoff: URL?
    do {
      let folder = try FileManager.default.url(
        for: .itemReplacementDirectory, in: .userDomainMask, appropriateFor: URL(fileURLWithPath: "/Applications"),
        create: true)
      staging = folder
      let release = try await currentRelease()
      let download = Download { written, total, elapsed in
        Task { @MainActor in self.show(written, total > 0 ? total : release.size, elapsed) }
      }
      let archive = try await download.fetch(release.url, into: folder)
      detail.stringValue = "Verifying…"
      let app = try await offMain { try unpack(archive, into: folder, expecting: release.sha256) }
      detail.stringValue = "Moving \(appName) to Applications…"
      let staged = try await offMain { try stage(app) }
      incoming = staged
      if let workspace {
        do { savedHandoff = try save(workspace) } catch {
          NSLog("Couldn't save the workspace for %@: %@", appName, String(describing: error))
          throw InstallError.message("Couldn't save the workspace for \(appName).")
        }
      }
      stopped = try await quitRunning()
      let installed = try await offMain { try promote(staged) }
      incoming = nil
      detail.stringValue = "Opening \(appName)…"
      let configuration = NSWorkspace.OpenConfiguration()
      configuration.activates = true
      _ = try await NSWorkspace.shared.openApplication(at: installed, configuration: configuration)
      try? FileManager.default.removeItem(at: folder)
      cleanUp()
      NSApp.terminate(nil)
    } catch {
      NSLog("Installing %@ failed: %@", appName, String(describing: error))
      if let savedHandoff { discard(savedHandoff) }
      if let incoming { discard(incoming) }
      if let staging { discard(staging) }
      for app in stopped {
        NSWorkspace.shared.openApplication(at: app, configuration: NSWorkspace.OpenConfiguration()) { _, _ in }
      }
      fail(error.localizedDescription)
    }
  }

  func quitRunning() async throws -> [URL] {
    let running = NSRunningApplication.runningApplications(withBundleIdentifier: bundleIdentifier)
    guard !running.isEmpty else { return [] }
    let ask = NSAlert()
    ask.messageText = "Quit \(appName) to finish installing?"
    ask.informativeText = "\(appName) is open. If it's recording a meeting, finish the meeting first."
    ask.addButton(withTitle: "Quit \(appName) and Install")
    ask.addButton(withTitle: "Cancel")
    guard ask.runModal() == .alertFirstButtonReturn else {
      throw InstallError.message("\(appName) is still open. Quit it, then open the installer again.")
    }
    detail.stringValue = "Waiting for \(appName) to quit…"
    button.title = "Cancel"
    button.keyEquivalent = "\u{1b}"
    button.action = #selector(cancelWaiting)
    button.isHidden = false
    defer { button.isHidden = true }
    var stopped: [URL] = []
    for app in running {
      app.terminate()
      while !app.isTerminated {
        guard !stopWaiting else {
          throw InstallError.message("\(appName) is still open. Quit it, then open the installer again.")
        }
        try await Task.sleep(nanoseconds: 100_000_000)
      }
      if let bundle = app.bundleURL { stopped.append(bundle) }
    }
    return stopped
  }

  @objc func cancelWaiting() { stopWaiting = true }

  func save(_ workspace: Handoff) throws -> URL {
    let support = try FileManager.default.url(
      for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true
    ).appendingPathComponent(appName)
    try FileManager.default.createDirectory(at: support, withIntermediateDirectories: true)
    let file = support.appendingPathComponent("install.json")
    try JSONEncoder().encode(workspace).write(to: file, options: [.atomic])
    try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
    return file
  }

  func cleanUp() {
    guard let image else { return }
    try? FileManager.default.trashItem(at: URL(fileURLWithPath: image.image), resultingItemURL: nil)
    let detach = Process()
    detach.executableURL = URL(fileURLWithPath: "/bin/sh")
    detach.arguments = [
      "-c", "sleep 2; /usr/bin/hdiutil detach -quiet \"$0\" || /usr/bin/hdiutil detach -force -quiet \"$0\"",
      image.mountPoint,
    ]
    try? detach.run()
  }

  func fail(_ message: String) {
    let alert = NSAlert()
    alert.messageText = "\(appName) couldn't be installed"
    alert.informativeText = message
    alert.addButton(withTitle: "Quit")
    alert.addButton(withTitle: "Download Manually")
    if alert.runModal() == .alertSecondButtonReturn {
      NSWorkspace.shared.open(URL(string: "https://github.com/yc-software/qm/releases")!)
    }
    NSApp.terminate(nil)
  }
}

@main
enum InstallQM {
  @MainActor static func main() {
    let application = NSApplication.shared
    let delegate = Installer()
    application.delegate = delegate
    application.setActivationPolicy(.regular)
    application.run()
  }
}
