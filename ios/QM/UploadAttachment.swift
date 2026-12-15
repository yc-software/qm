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
  /// How many picked files upload at once. Each starts as soon as it is prepared and a slot is
  /// free. On a weak cellular uplink, eleven simultaneous uploads split the bandwidth so thinly
  /// that eight hit the request timeout; three at a time finished all of them.
  static let parallelUploads = 3
  /// How many picked items are read at once. Each is a photo-library fetch (from iCloud when
  /// the original isn't on the phone) and a decode of up to 48 MP; read one by one, six photos
  /// took 13 s to reach the server though they compacted to 634 KB in all. A 48 MP decode
  /// needs about 190 MB (4 bytes a pixel), so three at once stay well inside the app's limit.
  static let parallelReads = 3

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

  static func read(_ url: URL, name suppliedName: String? = nil) throws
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
      mimetype: values.contentType?.preferredMIMEType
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
  /// From the photo library or the camera; `photo` is false for a video.
  case media(name: String, photo: Bool = false, load: @Sendable () async throws -> URL)

  static func photos(_ items: [PhotosPickerItem], date: Date = Date()) -> [AttachmentSource] {
    items.enumerated().map { ordinal, item in
      let video = item.supportedContentTypes.contains { $0.conforms(to: .movie) }
      return .media(name: mediaName(video: video, ordinal: ordinal, date: date), photo: !video) {
        guard let picked = try await item.loadTransferable(type: PickedMedia.self) else {
          throw QMError.message("This item could not be loaded from the photo library.")
        }
        return picked.url
      }
    }
  }

  static func camera(_ image: UIImage?, date: Date = Date()) -> AttachmentSource {
    .media(name: mediaName(video: false, ordinal: 0, date: date), photo: true) {
      guard let jpeg = image?.jpegData(compressionQuality: 0.9) else {
        throw QMError.message("The photo could not be read. Take it again.")
      }
      let url = PickedMedia.scratch("jpeg")
      try jpeg.write(to: url, options: .completeFileProtection)
      return url
    }
  }

  static func pastedImages(_ pasteboard: UIPasteboard, date: Date = Date()) -> [AttachmentSource] {
    guard pasteboard.hasImages else { return [] }
    let kept: [UTType] = [.png, .jpeg, .gif, .webP]
    let images = (0..<pasteboard.numberOfItems).compactMap { index -> (Data?, UTType)? in
      let item = IndexSet(integer: index)
      let types = (pasteboard.types(forItemSet: item)?.first ?? []).compactMap(UTType.init)
        .filter { $0.conforms(to: .image) }
      guard let type = types.first(where: kept.contains) ?? types.first else { return nil }
      return (pasteboard.data(forPasteboardType: type.identifier, inItemSet: item)?.first, type)
    }
    return images.enumerated().map { ordinal, image in
      .media(name: mediaName(video: false, ordinal: ordinal, date: date)) {
        let (data, type) = image
        let original = kept.contains(type)
        guard
          let bytes = original
            ? data : data.flatMap(UIImage.init(data:))?.jpegData(compressionQuality: 0.9)
        else { throw QMError.message("The pasted image could not be read. Copy it again.") }
        let url = PickedMedia.scratch(
          (original ? type : .jpeg).preferredFilenameExtension ?? "jpeg")
        try bytes.write(to: url, options: .completeFileProtection)
        return url
      }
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
    case .media(_, let photo, _): return photo
    }
  }

  var name: String {
    switch self {
    case .file(let url): return url.lastPathComponent
    case .image(let provider): return provider.suggestedName ?? "Pasted image"
    case .media(let name, _, _): return name
    }
  }

  func prepare() async throws -> PreparedAttachment {
    switch self {
    case .file(let url):
      return try await AttachmentUpload.prepare(url)
    case .media(let name, _, let load):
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
      return try await withCheckedThrowingContinuation {
        (continuation: CheckedContinuation<PreparedAttachment, Error>) in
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
                returning: try AttachmentUpload.read(url, name: name))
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
      // Originals: `.compatible` had iOS convert each full-size HEIC photo to a full-size JPEG
      // (and HEVC video to H.264) before `ImageCompaction` shrank it to 1568 px anyway.
      preferredItemEncoding: .current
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
      if let queued {
        if error == nil {
          await send(text: queued.text)
        }
        if self.queued != nil {
          self.queued = nil
          if draft.isEmpty { draft = queued.text }
          saveDraft()
        }
      }
    }
  }

  func cancelAttachmentUpload() {
    attachmentUploadTask?.cancel()
    attachmentUploadTask = nil
    if let queued, draft.isEmpty { draft = queued.text }
    queued = nil
    uploading = false
    uploadingName = nil
    pendingUploads = []
  }

  /// Reads each picked item on the device, showing a photo's thumbnail as soon as it's read,
  /// and uploads what has been read, at most `AttachmentUpload.parallelUploads` at once.
  /// Reading runs ahead of the uploads, so the composer fills in at local speed, the way the
  /// web composer shows a picked image before its upload finishes. The uploaded files join the
  /// draft together, in picked order, replacing their tiles.
  func uploadAttachments(_ sources: [AttachmentSource]) async {
    guard !conversation.isSubagent, !Task.isCancelled, !sending, !uploading else { return }
    uploading = true
    let pending = sources.map {
      PendingUpload(id: UUID(), name: $0.name, showsAsTile: $0.showsAsTile)
    }
    pendingUploads = pending
    defer {
      if !Task.isCancelled {
        uploading = false
        uploadingName = nil
        pendingUploads = []
      }
    }
    error = nil
    let generation = client.generation
    let cacheGeneration = AttachmentCache.generation
    let account = attachmentAccount
    let client = client

    let (read, reading) = AsyncStream.makeStream(of: (Int, PreparedAttachment).self)
    let reader = Task { () -> (failures: [String], reachedLimit: Bool) in
      defer { reading.finish() }
      var failures: [String] = []
      var hashes = Set(attachments.compactMap(\.localSHA))
      var accepted = 0
      // Items are read `parallelReads` at a time and handled in picked order.
      var reads: [Int: Task<PreparedAttachment, Error>] = [:]
      defer {
        for read in reads.values { read.cancel() }
      }
      for (index, source) in sources.enumerated() {
        for ahead in index..<min(index + AttachmentUpload.parallelReads, sources.count)
        where reads[ahead] == nil {
          let next = sources[ahead]
          reads[ahead] = Task { try await next.prepare() }
        }
        guard !Task.isCancelled, generation == client.generation else { break }
        guard attachments.count + accepted < AttachmentUpload.maximumFiles else {
          let unread = Set(pending[index...].map(\.id))
          pendingUploads.removeAll { unread.contains($0.id) }
          return (failures, true)
        }
        uploadingName = source.name
        let file: PreparedAttachment
        guard let read = reads.removeValue(forKey: index) else { break }
        do {
          file = try await withTaskCancellationHandler {
            try await read.value
          } onCancel: {
            read.cancel()
          }
        } catch {
          guard !Task.isCancelled else { break }
          Log.images.failure("Preparing \(source.name)", error)
          failures.append("\(source.name): \(error.localizedDescription)")
          pendingUploads.removeAll { $0.id == pending[index].id }
          continue
        }
        guard hashes.insert(file.sha).inserted else {
          pendingUploads.removeAll { $0.id == pending[index].id }
          continue
        }
        accepted += 1
        if let slot = pendingUploads.firstIndex(where: { $0.id == pending[index].id }) {
          pendingUploads[slot].name = file.name
          pendingUploads[slot].sha = file.sha
        }
        reading.yield((index, file))
        if pending[index].showsAsTile, let preview = await DraftImageThumbnail.decode(file),
          let slot = pendingUploads.firstIndex(where: { $0.id == pending[index].id })
        {
          pendingUploads[slot].preview = preview
        }
      }
      return (failures, false)
    }

    var uploaded: [Int: (file: PreparedAttachment, result: Result<UploadedBlob, Error>)] = [:]
    await withTaskCancellationHandler {
      await withTaskGroup(of: (Int, PreparedAttachment, Result<UploadedBlob, Error>).self) {
        group in
        var running = 0
        for await (index, file) in read {
          if running == AttachmentUpload.parallelUploads, let done = await group.next() {
            uploaded[done.0] = (done.1, done.2)
            running -= 1
          }
          running += 1
          group.addTask {
            do {
              // The local copy (for drafts, retries and the sent message) is written while the
              // upload runs.
              async let cached: Void = Task.detached {
                try AttachmentCache.write(file, account: account, generation: cacheGeneration)
              }.value
              let blob = try await client.upload(file)
              try await cached
              return (index, file, .success(blob))
            } catch {
              return (index, file, .failure(error))
            }
          }
        }
        for await done in group { uploaded[done.0] = (done.1, done.2) }
      }
    } onCancel: {
      reader.cancel()
    }
    let (failures, reachedLimit) = await reader.value
    guard !Task.isCancelled, generation == client.generation else { return }

    var errors = failures
    var added = false
    for index in uploaded.keys.sorted() {
      guard let upload = uploaded[index] else { continue }
      let file = upload.file
      do {
        let blob = try upload.result.get()
        guard !blob.blobId.isEmpty, blob.sizeBytes == file.size else {
          throw QMError.message(
            "The server could not confirm this upload. Try attaching the file again.")
        }
        if !attachments.contains(where: { $0.blobId == blob.blobId }) {
          attachments.append(
            UploadAttachment(
              name: file.name, mimetype: file.mimetype, sizeBytes: blob.sizeBytes,
              blobId: blob.blobId, localSHA: file.sha, uploadedAt: Date().timeIntervalSince1970))
          added = true
        }
      } catch {
        Log.images.failure("Uploading \(file.name)", error)
        errors.append("\(file.name): \(error.localizedDescription)")
      }
    }
    if added { saveDraft() }
    if reachedLimit {
      errors.append("Up to 10 files can be attached. Remove an attachment before adding more.")
    }
    if !errors.isEmpty { error = errors.joined(separator: "\n") }
  }
}

/// A picked item on its way into the draft. `sha` is set once it has been read on the
/// device, and `preview` once a photo's thumbnail is decoded.
struct PendingUpload: Identifiable {
  let id: UUID
  /// The picked item's name, then the prepared file's (with its extension) once it is read.
  var name: String
  /// Photos show as tiles in the composer and in a message sent before they finish.
  let showsAsTile: Bool
  var sha: String?
  var preview: CGImage?
}

/// Shrinks photos before upload. The server downscales every image it hands to a model to
/// `MAX_VISION_IMAGE_DIMENSION` (1568 px on the long side, src/core/image-downscale.ts), so
/// pixels past that are uploaded only to be thrown away; 1568 px also covers the largest inline
/// render (360 pt at 3x). A photo over that size, or in a format the server can't read (HEIC),
/// is re-encoded as a JPEG at `quality`, which brings a 4–8 MB camera photo to a few hundred KB.
/// It runs for everything picked from the photo library or the camera (photos, screenshots,
/// saved images) and every pasted or dropped image; files picked from Files are left alone, as
/// are GIFs and multi-frame images. Screenshots follow the same rule: a 13 pt text screenshot
/// shrunk to 1568 px and saved at libjpeg quality 80, a notch below `quality`, was transcribed
/// word for word (200 of 200) by the model, the same as the lossless PNG. Images with
/// transparency stay PNG. Location and other metadata are not copied.
enum ImageCompaction {
  static let maximumPixels = 1568
  /// ImageIO's JPEG quality. At 0.5 its quantization tables (6 to 18 for luminance, measured)
  /// match libjpeg quality 80 to 85, the usual setting for sharp web photos; 0.7 is nearly
  /// lossless (2 to 8) and made a 1568 px photo about twice the size (383 KB against ~190 KB).
  static let quality = 0.5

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
    let longSide = max(width, height)
    let hasAlpha = properties[kCGImagePropertyHasAlpha] as? Bool ?? false
    // Within the limit a JPEG is kept as it is, and any other opaque image (a PNG photo or
    // mockup is several times larger) is re-encoded as JPEG; transparency stays PNG.
    let opaqueNonJPEG = !hasAlpha && !type.conforms(to: .jpeg)
    guard longSide > maximumPixels || opaqueNonJPEG else { return nil }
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
    // A PNG already within the limit is re-encoded only to save bytes; keep it when the
    // re-encode isn't smaller (a flat screenshot can be). Other formats, such as HEIC, are
    // always converted because the server can't read them.
    if longSide <= maximumPixels, type.conforms(to: .png), size(of: destinationURL) >= size(of: url)
    {
      try? FileManager.default.removeItem(at: destinationURL)
      return nil
    }
    return destinationURL
  }

  private static func size(of url: URL) -> Int {
    (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? .max
  }
}
