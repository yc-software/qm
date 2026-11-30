import CryptoKit
import Foundation
import ImageIO
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers
import os

struct UploadedBlob: Codable, Sendable {
  let blobId: String
  let sizeBytes: Int
}

struct UploadAttachment: Codable, Identifiable, Sendable, Equatable {
  let name: String
  let mimetype: String
  let sizeBytes: Int
  let blobId: String
  var localSHA: String? = nil
  var uploadedAt: Double? = nil
  var id: String { blobId }
}

enum AttachmentCache {
  private static let state = OSAllocatedUnfairLock(initialState: UUID())

  static var generation: UUID { state.withLock { $0 } }

  static func write(_ prepared: PreparedAttachment, account: String, generation: UUID) throws {
    defer { withExtendedLifetime(prepared) {} }
    try validateSHA(prepared.sha)
    let staging = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: staging) }
    try FileManager.default.copyItem(at: prepared.url, to: staging)
    try FileManager.default.setAttributes(
      [.protectionKey: FileProtectionType.complete], ofItemAtPath: staging.path)
    try state.withLock { current in
      guard current == generation else { throw CancellationError() }
      var folder = try directory(account: account)
      try FileManager.default.createDirectory(
        at: folder, withIntermediateDirectories: true,
        attributes: [.protectionKey: FileProtectionType.complete])
      var values = URLResourceValues()
      values.isExcludedFromBackup = true
      try folder.setResourceValues(values)
      let file = folder.appendingPathComponent(prepared.sha, isDirectory: false)
      if FileManager.default.fileExists(atPath: file.path) {
        _ = try FileManager.default.replaceItemAt(file, withItemAt: staging)
      } else {
        try FileManager.default.moveItem(at: staging, to: file)
      }
    }
  }

  static func read(account: String, sha: String) throws -> PreparedAttachment {
    try validateSHA(sha)
    let prepared = try AttachmentUpload.read(
      try directory(account: account).appendingPathComponent(sha))
    guard prepared.sha == sha else {
      throw QMError.message("The saved attachment is damaged. Attach the file again.")
    }
    return prepared
  }

  static func removeAccount(account: String) throws {
    let removed = try state.withLock { current -> URL? in
      current = UUID()
      let folder = try directory(account: account)
      guard FileManager.default.fileExists(atPath: folder.path) else { return nil }
      let removed = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
      try FileManager.default.moveItem(at: folder, to: removed)
      return removed
    }
    if let removed { try FileManager.default.removeItem(at: removed) }
  }

  static func prune(account: String, keeping: Set<String>) throws {
    try state.withLock { _ in
      for sha in keeping { try validateSHA(sha) }
      let folder = try directory(account: account)
      guard FileManager.default.fileExists(atPath: folder.path) else { return }
      for file in try FileManager.default.contentsOfDirectory(
        at: folder,
        includingPropertiesForKeys: [.isRegularFileKey, .isSymbolicLinkKey])
      {
        let sha = file.lastPathComponent
        guard (try? validateSHA(sha)) != nil, !keeping.contains(sha) else { continue }
        let values = try file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
        if values.isRegularFile == true && values.isSymbolicLink != true {
          try FileManager.default.removeItem(at: file)
        }
      }
    }
  }

  static func directory(account: String) throws -> URL {
    try FileManager.default.url(
      for: .applicationSupportDirectory, in: .userDomainMask,
      appropriateFor: nil, create: true
    )
    .appendingPathComponent("QMAttachments", isDirectory: true)
    .appendingPathComponent(digest(Data(account.utf8)), isDirectory: true)
  }

  private static func validateSHA(_ sha: String) throws {
    guard sha.utf8.count == 64,
      sha.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) })
    else {
      throw QMError.message("The attachment reference is invalid. Attach the file again.")
    }
  }

  private static func digest(_ data: Data) -> String {
    SHA256.hash(data: data).hex
  }
}

final class PreparedAttachment: Sendable {
  let name: String
  let mimetype: String
  let url: URL
  let size: Int
  let sha: String

  fileprivate init(name: String, mimetype: String, url: URL, size: Int, sha: String) {
    self.name = name
    self.mimetype = mimetype
    self.url = url
    self.size = size
    self.sha = sha
  }

  deinit { try? FileManager.default.removeItem(at: url) }
}

enum AttachmentUpload {
  static let maximumBytes = 1_000_000_000
  static let maximumFiles = 10
  /// How many picked files upload at once; each starts as soon as it is prepared and a slot
  /// is free.
  static let parallelUploads = 3

  static func validate(size: Int, name: String) throws {
    guard size > 0 else {
      throw QMError.message("\(name) is empty. Choose a file with content.")
    }
    guard size <= maximumBytes else {
      throw QMError.message(
        "Files up to 1 GB can be attached.")
    }
  }

  static func prepare(_ url: URL, name: String? = nil) async throws -> PreparedAttachment {
    let worker = Task.detached(priority: .userInitiated) { try read(url, name: name) }
    return try await withTaskCancellationHandler {
      try await worker.value
    } onCancel: {
      worker.cancel()
    }
  }

  static func read(_ url: URL, name suppliedName: String? = nil, type: UTType? = nil) throws
    -> PreparedAttachment
  {
    try Task.checkCancellation()
    guard url.isFileURL else { throw QMError.message("Choose a file from Files.") }
    let scoped = url.startAccessingSecurityScopedResource()
    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
    let values = try url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .contentTypeKey])
    let name = suppliedName ?? url.lastPathComponent
    guard values.isRegularFile == true else {
      throw QMError.message("\(name) is not a regular file. Choose a document instead.")
    }
    if let size = values.fileSize { try validate(size: size, name: name) }
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    var staging = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    guard
      FileManager.default.createFile(
        atPath: staging.path, contents: nil,
        attributes: [.protectionKey: FileProtectionType.complete])
    else { throw QMError.message("Could not prepare this attachment on the device.") }
    var retained = false
    defer { if !retained { try? FileManager.default.removeItem(at: staging) } }
    var resources = URLResourceValues()
    resources.isExcludedFromBackup = true
    try staging.setResourceValues(resources)
    let output = try FileHandle(forWritingTo: staging)
    defer { try? output.close() }
    var size = 0
    var hash = SHA256()
    while let chunk = try handle.read(upToCount: 1_048_576), !chunk.isEmpty {
      try Task.checkCancellation()
      guard chunk.count <= maximumBytes - size else {
        throw QMError.message(
          "Files up to 1 GB can be attached.")
      }
      try output.write(contentsOf: chunk)
      size += chunk.count
      hash.update(data: chunk)
    }
    try validate(size: size, name: name)
    try output.close()
    retained = true
    return PreparedAttachment(
      name: name,
      mimetype: type?.preferredMIMEType ?? values.contentType?.preferredMIMEType
        ?? UTType(filenameExtension: url.pathExtension)?.preferredMIMEType
        ?? "application/octet-stream",
      url: staging, size: size,
      sha: hash.finalize().hex)
  }
}

struct PickedMedia: Transferable {
  let url: URL

  static var transferRepresentation: some TransferRepresentation {
    FileRepresentation(importedContentType: .movie) { try PickedMedia(copying: $0.file) }
    FileRepresentation(importedContentType: .image) { try PickedMedia(copying: $0.file) }
  }

  static func scratch(_ suffix: String) -> URL {
    FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
      .appendingPathExtension(suffix)
  }

  init(copying file: URL) throws {
    url = Self.scratch(file.pathExtension.lowercased())
    try FileManager.default.copyItem(at: file, to: url)
  }
}

@MainActor enum AttachmentSource {
  case file(URL)
  case image(NSItemProvider)
  case media(name: String, load: @Sendable () async throws -> URL)

  static func photos(_ items: [PhotosPickerItem], date: Date = Date()) -> [AttachmentSource] {
    items.enumerated().map { ordinal, item in
      let video = item.supportedContentTypes.contains { $0.conforms(to: .movie) }
      return .media(name: mediaName(video: video, ordinal: ordinal, date: date)) {
        guard let picked = try await item.loadTransferable(type: PickedMedia.self) else {
          throw QMError.message("This item could not be loaded from the photo library.")
        }
        return picked.url
      }
    }
  }

  static func camera(_ image: UIImage?, date: Date = Date()) -> AttachmentSource {
    .media(name: mediaName(video: false, ordinal: 0, date: date)) {
      guard let jpeg = image?.jpegData(compressionQuality: 0.9) else {
        throw QMError.message("The photo could not be read. Take it again.")
      }
      let url = PickedMedia.scratch("jpeg")
      try jpeg.write(to: url, options: .completeFileProtection)
      return url
    }
  }

  nonisolated static func mediaName(video: Bool, ordinal: Int, date: Date) -> String {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.dateFormat = "yyyy-MM-dd HH.mm.ss"
    let name = (video ? "Video " : "Photo ") + formatter.string(from: date)
    return ordinal > 0 ? "\(name) (\(ordinal + 1))" : name
  }

  /// Photos and pasted images become thumbnails, so they get a same-sized placeholder tile
  /// while uploading instead of a filename row.
  var showsAsTile: Bool {
    switch self {
    case .file: return false
    case .image: return true
    case .media(let name, _): return name.hasPrefix("Photo ")
    }
  }

  var name: String {
    switch self {
    case .file(let url): return url.lastPathComponent
    case .image(let provider): return provider.suggestedName ?? "Pasted image"
    case .media(let name, _): return name
    }
  }

  func prepare() async throws -> PreparedAttachment {
    switch self {
    case .file(let url):
      return try await AttachmentUpload.prepare(url)
    case .media(let name, let load):
      let url = try await load()
      defer { try? FileManager.default.removeItem(at: url) }
      let source = url
      if let compacted = await Task.detached(
        priority: .userInitiated,
        operation: {
          ImageCompaction.compact(source)
        }
      ).value {
        defer { try? FileManager.default.removeItem(at: compacted) }
        return try await AttachmentUpload.prepare(
          compacted, name: "\(name).\(compacted.pathExtension)")
      }
      let suffix = url.pathExtension
      return try await AttachmentUpload.prepare(
        url, name: suffix.isEmpty ? name : "\(name).\(suffix)")
    case .image(let provider):
      guard
        let type = provider.registeredTypeIdentifiers.compactMap(UTType.init)
          .first(where: { $0.conforms(to: .image) })
      else { throw QMError.message("The clipboard does not contain a supported image.") }
      var filename = FilePreviewResource.filename(provider.suggestedName ?? "Pasted image")
      if URL(fileURLWithPath: filename).pathExtension.isEmpty,
        let suffix = type.preferredFilenameExtension
      {
        filename += ".\(suffix)"
      }
      let name = filename
      return try await withCheckedThrowingContinuation { continuation in
        provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, error in
          do {
            guard let url else {
              throw error ?? QMError.message("The image could not be read. Copy it and try again.")
            }
            if let compacted = ImageCompaction.compact(url) {
              defer { try? FileManager.default.removeItem(at: compacted) }
              let base = (name as NSString).deletingPathExtension
              continuation.resume(
                returning: try AttachmentUpload.read(
                  compacted, name: "\(base).\(compacted.pathExtension)"))
            } else {
              continuation.resume(
                returning: try AttachmentUpload.read(url, name: name, type: type))
            }
          } catch {
            continuation.resume(throwing: error)
          }
        }
      }
    }
  }
}

struct AttachmentPicker: View {
  let uploading: Bool
  @Binding var error: String?
  let onSelect: ([AttachmentSource]) -> Void
  @State private var showingOptions = false
  @State private var pending: Option?
  @State private var showingImporter = false
  @State private var showingPhotos = false
  @State private var showingCamera = false
  @State private var photoSelection: [PhotosPickerItem] = []

  private enum Option { case camera, photos, files }

  var body: some View {
    Button {
      showingOptions = true
    } label: {
      Image(systemName: "plus")
        .font(.system(size: 15, weight: .medium))
        .foregroundStyle(QMTheme.ink)
        .frame(width: 32, height: 32)
        .background(QMTheme.ink.opacity(0.08), in: Circle())
        .frame(width: 44, height: 44)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .sensoryFeedback(.impact(weight: .light), trigger: showingOptions) { _, new in new }
    .popover(isPresented: $showingOptions, arrowEdge: .bottom) {
      options
        .presentationCompactAdaptation(.popover)
        // Open the chosen picker only once the popover is gone, so the two presentations never
        // overlap (UIKit drops a presentation requested while another is still on screen).
        .onDisappear(perform: openPending)
    }
    .accessibilityLabel(uploading ? "Uploading attachments" : "Attach files")
    .disabled(uploading)
    .photosPicker(
      isPresented: $showingPhotos, selection: $photoSelection,
      maxSelectionCount: AttachmentUpload.maximumFiles, matching: .any(of: [.images, .videos]),
      preferredItemEncoding: .compatible
    )
    .onChange(of: photoSelection) { _, items in
      guard !items.isEmpty else { return }
      photoSelection = []
      guard !uploading else { return }
      onSelect(AttachmentSource.photos(items))
    }
    .fullScreenCover(isPresented: $showingCamera) {
      CameraPicker(onSelect: onSelect) { showingCamera = false }.ignoresSafeArea()
    }
    .fileImporter(
      isPresented: $showingImporter, allowedContentTypes: [.item], allowsMultipleSelection: true
    ) {
      result in
      switch result {
      case .success(let urls):
        guard !urls.isEmpty, !uploading else { return }
        onSelect(urls.map(AttachmentSource.file))
      case .failure(let failure):
        let nsError = failure as NSError
        if nsError.domain != NSCocoaErrorDomain || nsError.code != NSUserCancelledError {
          error = failure.localizedDescription
        }
      }
    }
  }
}

extension AttachmentPicker {
  fileprivate var options: some View {
    VStack(alignment: .leading, spacing: 4) {
      if UIImagePickerController.isSourceTypeAvailable(.camera) {
        row("Camera", systemImage: "camera") { choose(.camera) }
      }
      row("Photos", systemImage: "photo") { choose(.photos) }
      row("Files", systemImage: "paperclip") { choose(.files) }
    }
    .padding(.vertical, 12)
    .frame(minWidth: 240, alignment: .leading)
  }

  private func openPending() {
    guard let option = pending else { return }
    pending = nil
    switch option {
    case .camera: showingCamera = true
    case .photos: showingPhotos = true
    case .files: showingImporter = true
    }
  }

  private func choose(_ option: Option) {
    pending = option
    showingOptions = false
  }

  private func row(_ title: String, systemImage: String, action: @escaping () -> Void)
    -> some View
  {
    Button(action: action) {
      HStack(spacing: 16) {
        Image(systemName: systemImage)
          .font(.title3)
          .frame(width: 48, height: 48)
          .background(QMTheme.ink.opacity(0.08), in: Circle())
        Text(title)
          .font(.title3)
        Spacer(minLength: 0)
      }
      .foregroundStyle(QMTheme.ink)
      .padding(.horizontal, 16)
      .padding(.vertical, 6)
      .contentShape(Rectangle())
    }
    .buttonStyle(AttachmentRowStyle())
  }
}

/// Dims and presses a row down a touch so each option feels like a physical key.
private struct AttachmentRowStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .scaleEffect(configuration.isPressed ? 0.97 : 1)
      .opacity(configuration.isPressed ? 0.75 : 1)
      .animation(.spring(duration: 0.2), value: configuration.isPressed)
  }
}

struct CameraPicker: UIViewControllerRepresentable {
  let onSelect: ([AttachmentSource]) -> Void
  let dismiss: () -> Void

  func makeUIViewController(context: Context) -> UIImagePickerController {
    let controller = UIImagePickerController()
    controller.sourceType = .camera
    controller.delegate = context.coordinator
    return controller
  }

  func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}

  func makeCoordinator() -> Coordinator { Coordinator(picker: self) }

  final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate
  {
    let picker: CameraPicker

    init(picker: CameraPicker) { self.picker = picker }

    func imagePickerController(
      _ controller: UIImagePickerController,
      didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
    ) {
      picker.onSelect([.camera(info[.originalImage] as? UIImage)])
      picker.dismiss()
    }

    func imagePickerControllerDidCancel(_ controller: UIImagePickerController) {
      picker.dismiss()
    }
  }
}

extension ChatModel {
  func addAttachments(_ sources: [AttachmentSource]) {
    guard !conversation.isSubagent, attachmentUploadTask == nil, !sending, !uploading,
      !sources.isEmpty
    else { return }
    attachmentUploadTask = Task {
      await uploadAttachments(sources)
      guard !Task.isCancelled else { return }
      attachmentUploadTask = nil
      // Send was tapped while photos were still uploading: send now. If one failed, put the
      // message back in the composer so the person sees the error before it goes.
      if let outgoing {
        if error == nil {
          await send(text: outgoing.text)
        }
        if self.outgoing != nil {
          self.outgoing = nil
          if draft.isEmpty { draft = outgoing.text }
          saveDraft()
        }
      }
    }
  }

  func cancelAttachmentUpload() {
    attachmentUploadTask?.cancel()
    attachmentUploadTask = nil
    if let outgoing, draft.isEmpty { draft = outgoing.text }
    outgoing = nil
    uploading = false
    uploadingName = nil
    pendingImages = []
  }

  /// Reads every picked item on the device first, showing each photo's thumbnail as soon as
  /// it's read, then uploads them in order. The composer fills in at local speed, the way the
  /// web composer shows a picked image before its upload finishes; sending still waits for
  /// the uploads.
  func uploadAttachments(_ sources: [AttachmentSource]) async {
    guard !conversation.isSubagent, !Task.isCancelled, !sending, !uploading else { return }
    uploading = true
    let tiles: [UUID?] = sources.map { $0.showsAsTile ? UUID() : nil }
    pendingImages = tiles.compactMap { $0.map { PendingImage(id: $0) } }
    defer {
      if !Task.isCancelled {
        uploading = false
        uploadingName = nil
        pendingImages = []
      }
    }
    error = nil
    let generation = client.generation
    let cacheGeneration = AttachmentCache.generation
    let account = attachmentAccount
    var failures: [String] = []
    var ready: [(name: String, prepared: PreparedAttachment, tile: UUID?)] = []
    // Each upload starts the moment its file is prepared, alongside the next file's
    // preparation and every other upload; results still land in picked order.
    var uploads: [Task<UploadedBlob, Error>] = []
    defer {
      if Task.isCancelled || generation != client.generation {
        for upload in uploads { upload.cancel() }
      }
    }
    var reachedLimit = false
    func dropTile(_ tile: UUID?) {
      if let tile { pendingImages.removeAll { $0.id == tile } }
    }
    let client = client
    let gate = UploadGate(slots: AttachmentUpload.parallelUploads)

    for (source, tile) in zip(sources, tiles) {
      do {
        try Task.checkCancellation()
        guard generation == client.generation else { return }
        guard attachments.count + ready.count < AttachmentUpload.maximumFiles else {
          reachedLimit = true
          break
        }
        uploadingName = source.name
        let prepared = try await source.prepare()
        try Task.checkCancellation()
        guard generation == client.generation else { return }
        if attachments.contains(where: { $0.localSHA == prepared.sha })
          || ready.contains(where: { $0.prepared.sha == prepared.sha })
        {
          dropTile(tile)
          continue
        }
        uploads.append(
          Task {
            // The local copy (for drafts and retries) is written while the upload runs.
            let cache = Task.detached {
              try AttachmentCache.write(prepared, account: account, generation: cacheGeneration)
            }
            await gate.acquire()
            defer { Task { await gate.release() } }
            try Task.checkCancellation()
            let blob = try await client.upload(prepared)
            try await cache.value
            return blob
          })
        ready.append((source.name, prepared, tile))
        if let tile, let preview = await DraftImageThumbnail.decode(prepared) {
          try Task.checkCancellation()
          if let index = pendingImages.firstIndex(where: { $0.id == tile }) {
            pendingImages[index].name = prepared.name
            pendingImages[index].preview = preview
          }
        }
      } catch is CancellationError {
        return
      } catch {
        guard generation == client.generation else { return }
        dropTile(tile)
        failures.append("\(source.name): \(error.localizedDescription)")
      }
    }
    if reachedLimit {
      let kept = Set(ready.compactMap { $0.tile })
      pendingImages.removeAll { !kept.contains($0.id) }
    }

    let running = uploads
    for (item, upload) in uploads.enumerated() {
      let (name, prepared, tile) = ready[item]
      uploadingName = name
      let result = await withTaskCancellationHandler {
        await upload.result
      } onCancel: {
        for upload in running { upload.cancel() }
      }
      guard !Task.isCancelled, generation == client.generation else { return }
      // The attachment replaces its tile in the same main-actor turn, so the strip doesn't
      // shift when an upload lands.
      defer { dropTile(tile) }
      do {
        let blob = try result.get()
        guard !blob.blobId.isEmpty, blob.sizeBytes == prepared.size else {
          throw QMError.message(
            "The server could not confirm this upload. Try attaching the file again.")
        }
        if !attachments.contains(where: { $0.blobId == blob.blobId }) {
          attachments.append(
            UploadAttachment(
              name: prepared.name, mimetype: prepared.mimetype,
              sizeBytes: blob.sizeBytes, blobId: blob.blobId, localSHA: prepared.sha,
              uploadedAt: Date().timeIntervalSince1970))
          saveDraft()
        }
      } catch {
        failures.append("\(name): \(error.localizedDescription)")
      }
    }
    if Task.isCancelled || generation != client.generation { return }
    if reachedLimit {
      failures.append("Up to 10 files can be attached. Remove an attachment before adding more.")
    }
    if !Task.isCancelled, !failures.isEmpty { error = failures.joined(separator: "\n") }
  }
}

/// Lets a few uploads run at once. Starting every upload together splits a weak cellular
/// uplink so thinly that each request stalls past its timeout.
actor UploadGate {
  private var available: Int
  private var waiters: [CheckedContinuation<Void, Never>] = []

  init(slots: Int) { available = slots }

  func acquire() async {
    if available > 0 {
      available -= 1
      return
    }
    await withCheckedContinuation { waiters.append($0) }
  }

  func release() {
    if waiters.isEmpty { available += 1 } else { waiters.removeFirst().resume() }
  }
}

/// A picked photo on its way into the composer: `preview` is nil until the photo has been
/// read on the device.
struct PendingImage: Identifiable {
  let id: UUID
  var name: String?
  var preview: CGImage?
}

/// Shrinks photos before upload. Attachments are read by vision models, which downscale
/// anything past about 2048 px on the long side (OpenAI fits images inside 2048×2048 and
/// Anthropic's limit is lower), so extra pixels only add upload time on a phone connection.
/// A photo over 2048 px, over 1.5 MB, or in a format other than JPEG/PNG (HEIC) is re-encoded
/// as a JPEG at quality 0.82, which brings a typical 4–8 MB camera photo to a few hundred KB.
/// Images with transparency stay PNG; GIFs, multi-frame images and files picked from Files are
/// left alone. Location and other metadata are not copied.
enum ImageCompaction {
  /// Camera photos: small enough to upload in a moment on cellular, still plenty for a model
  /// to read a scene.
  static let maximumPixels = 1280
  static let quality = 0.65
  /// Screenshots (PNG) keep more pixels so small text stays legible.
  static let screenshotPixels = 2048
  static let screenshotQuality = 0.75
  static let compactAboveBytes = 300_000

  static func compact(_ url: URL) -> URL? {
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
      CGImageSourceGetCount(source) == 1,
      let typeID = CGImageSourceGetType(source) as String?,
      let type = UTType(typeID), type.conforms(to: .image), !type.conforms(to: .gif),
      let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
      let width = properties[kCGImagePropertyPixelWidth] as? Int,
      let height = properties[kCGImagePropertyPixelHeight] as? Int,
      width > 0, height > 0
    else { return nil }
    let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
    let longSide = max(width, height)
    let hasAlpha = properties[kCGImagePropertyHasAlpha] as? Bool ?? false
    let plainFormat = type.conforms(to: .jpeg) || type.conforms(to: .png)
    let screenshot = type.conforms(to: .png)
    let maximumPixels = screenshot ? screenshotPixels : maximumPixels
    let quality = screenshot ? screenshotQuality : quality
    if hasAlpha {
      guard longSide > maximumPixels else { return nil }
    } else {
      guard longSide > maximumPixels || size > compactAboveBytes || !plainFormat else {
        return nil
      }
    }
    guard
      let image = CGImageSourceCreateThumbnailAtIndex(
        source, 0,
        [
          kCGImageSourceCreateThumbnailFromImageAlways: true,
          kCGImageSourceCreateThumbnailWithTransform: true,
          kCGImageSourceThumbnailMaxPixelSize: min(longSide, maximumPixels),
        ] as CFDictionary)
    else {
      Log.images.error("Compacting photo failed: could not decode it")
      return nil
    }
    let output: UTType = hasAlpha ? .png : .jpeg
    let destinationURL = PickedMedia.scratch(output == .png ? "png" : "jpg")
    guard
      let destination = CGImageDestinationCreateWithURL(
        destinationURL as CFURL, output.identifier as CFString, 1, nil)
    else {
      Log.images.error("Compacting photo failed: no encoder")
      return nil
    }
    CGImageDestinationAddImage(
      destination, image,
      (hasAlpha
        ? [CFString: Double]() : [kCGImageDestinationLossyCompressionQuality: quality])
        as CFDictionary)
    guard CGImageDestinationFinalize(destination) else {
      Log.images.error("Compacting photo failed: encoding did not finish")
      try? FileManager.default.removeItem(at: destinationURL)
      return nil
    }
    let compactedSize =
      (try? destinationURL.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? .max
    if plainFormat, longSide <= maximumPixels, compactedSize >= size {
      try? FileManager.default.removeItem(at: destinationURL)
      return nil
    }
    return destinationURL
  }
}
