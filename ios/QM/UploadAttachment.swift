import CryptoKit
import Foundation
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
  var pastedCharacters: Int? = nil
  var id: String { blobId }
  var isImage: Bool { mimetype.hasPrefix("image/") }

  var label: String {
    guard let count = pastedCharacters else { return name }
    let thousands = Double(count) / 1000
    let shown =
      count < 1000
      ? "\(count)"
      : thousands < 9.95
        ? String(format: "%.1fk", thousands) : "\(Int(thousands.rounded()))k"
    return "Pasted text · \(shown) chars"
  }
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
  case media(name: String, load: @Sendable () async throws -> URL)
  case pasted(String, name: String)

  static func pastedText(_ text: String, besides names: [String]) -> AttachmentSource {
    let name =
      (1...AttachmentUpload.maximumFiles + 1).lazy
      .map { $0 == 1 ? "pasted-text.txt" : "pasted-text-\($0).txt" }
      .first { !names.contains($0) } ?? "pasted-text.txt"
    return .pasted(text, name: name)
  }

  var pastedCharacters: Int? {
    guard case .pasted(let text, _) = self else { return nil }
    return text.utf16.count
  }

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

  var name: String {
    switch self {
    case .file(let url): return url.lastPathComponent
    case .media(let name, _), .pasted(_, let name): return name
    }
  }

  func prepare() async throws -> PreparedAttachment {
    switch self {
    case .file(let url):
      return try await AttachmentUpload.prepare(url)
    case .media(let name, let load):
      let url = try await load()
      defer { try? FileManager.default.removeItem(at: url) }
      let suffix = url.pathExtension
      return try await AttachmentUpload.prepare(
        url, name: suffix.isEmpty ? name : "\(name).\(suffix)")
    case .pasted(let text, let name):
      let url = PickedMedia.scratch("txt")
      defer { try? FileManager.default.removeItem(at: url) }
      try Data(text.utf8).write(to: url, options: .completeFileProtection)
      return try await AttachmentUpload.prepare(url, name: name)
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

struct DroppedFile: Transferable {
  let name: String
  let url: URL

  static var transferRepresentation: some TransferRepresentation {
    FileRepresentation(importedContentType: .item) { try DroppedFile(copying: $0.file) }
  }

  init(copying file: URL) throws {
    guard (try? file.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true else {
      name = file.deletingPathExtension().lastPathComponent
      url = PickedMedia.scratch(file.pathExtension)
      try FileManager.default.copyItem(at: file, to: url)
      return
    }
    name = file.lastPathComponent
    url = PickedMedia.scratch("zip")
    var failure: NSError?
    var copied: Result<Void, any Error> = .success(())
    NSFileCoordinator().coordinate(readingItemAt: file, options: .forUploading, error: &failure) {
      [url] zip in copied = Result { try FileManager.default.copyItem(at: zip, to: url) }
    }
    if let failure { throw failure }
    try copied.get()
  }

  @MainActor var source: AttachmentSource { .media(name: name) { [url] in url } }
}

struct AttachmentDrop: ViewModifier {
  let enabled: Bool
  let onSelect: ([AttachmentSource]) -> Void
  @State private var targeted = false

  func body(content: Content) -> some View {
    content
      .dropDestination(for: DroppedFile.self) { files, _ in
        guard enabled, !files.isEmpty else {
          for file in files { try? FileManager.default.removeItem(at: file.url) }
          return false
        }
        onSelect(files.map(\.source))
        return true
      } isTargeted: {
        targeted = enabled && $0
      }
      .overlay {
        if targeted {
          Text("Drop files or folders to attach")
            .font(.headline)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(QMTheme.paper.opacity(0.9))
            .overlay {
              RoundedRectangle(cornerRadius: 16)
                .strokeBorder(QMTheme.ink.opacity(0.4), style: StrokeStyle(lineWidth: 2, dash: [8]))
                .padding(12)
            }
            .allowsHitTesting(false)
        }
      }
  }
}

struct AttachmentThumbnail: View {
  let attachment: UploadAttachment
  let account: String
  @State private var image: UIImage?

  var body: some View {
    Group {
      if let image {
        Image(uiImage: image).resizable().scaledToFill()
      } else {
        Image(
          systemName: attachment.isImage
            ? "photo" : attachment.pastedCharacters == nil ? "doc" : "doc.text")
      }
    }
    .frame(width: 28, height: 28)
    .clipShape(RoundedRectangle(cornerRadius: 6))
    .accessibilityHidden(true)
    .task(id: attachment.localSHA) {
      guard attachment.isImage, let sha = attachment.localSHA else { return }
      let account = account
      image = try? await Task.detached(priority: .utility) {
        let prepared = try AttachmentCache.read(account: account, sha: sha)
        return UIImage(contentsOfFile: prepared.url.path)?.preparingThumbnail(
          of: CGSize(width: 84, height: 84))
      }.value
    }
  }
}

struct PastedTextSheet: View {
  let attachment: UploadAttachment
  let account: String
  let onInsert: (String) -> Void
  let onRemove: () -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var text: String?
  @State private var failed = false

  var body: some View {
    NavigationStack {
      Group {
        if let text {
          ScrollView {
            Text(text).textSelection(.enabled)
              .frame(maxWidth: .infinity, alignment: .leading).padding(20)
          }
        } else if failed {
          ContentUnavailableView(
            "Couldn’t open the pasted text", systemImage: "doc.text",
            description: Text("Remove it and paste the text again."))
        } else {
          ProgressView()
        }
      }
      .navigationTitle("Pasted text")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
        ToolbarItemGroup(placement: .bottomBar) {
          Button("Remove", role: .destructive) {
            onRemove()
            dismiss()
          }
          Spacer()
          Button("Insert into message") {
            if let text { onInsert(text) }
            dismiss()
          }
          .disabled(text == nil)
        }
      }
      .task { await load() }
    }
  }

  private func load() async {
    guard let sha = attachment.localSHA else {
      failed = true
      return
    }
    let account = account
    text = try? await Task.detached(priority: .userInitiated) {
      let prepared = try AttachmentCache.read(account: account, sha: sha)
      return try String(contentsOf: prepared.url, encoding: .utf8)
    }.value
    failed = text == nil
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
  var acceptsAttachments: Bool {
    !conversation.isSubagent && attachmentUploadTask == nil && !sending && !uploading
      && attachments.count < AttachmentUpload.maximumFiles
  }

  func addPastedText(_ text: String) {
    addAttachments([.pastedText(text, besides: attachments.map(\.name))])
  }

  func addAttachments(_ sources: [AttachmentSource]) {
    guard !conversation.isSubagent, attachmentUploadTask == nil, !sending, !uploading,
      !sources.isEmpty
    else { return }
    attachmentUploadTask = Task {
      await uploadAttachments(sources)
      if !Task.isCancelled { attachmentUploadTask = nil }
    }
  }

  func cancelAttachmentUpload() {
    attachmentUploadTask?.cancel()
    attachmentUploadTask = nil
    uploading = false
    uploadingName = nil
  }

  func uploadAttachments(_ sources: [AttachmentSource]) async {
    guard !conversation.isSubagent, !Task.isCancelled, !sending, !uploading else { return }
    uploading = true
    defer {
      if !Task.isCancelled {
        uploading = false
        uploadingName = nil
      }
    }
    error = nil
    let generation = client.generation
    let cacheGeneration = AttachmentCache.generation
    let account = attachmentAccount
    var failures: [String] = []
    for source in sources {
      do {
        try Task.checkCancellation()
        guard generation == client.generation else { break }
        guard attachments.count < AttachmentUpload.maximumFiles else {
          failures.append(
            "Up to 10 files can be attached. Remove an attachment before adding more.")
          break
        }
        uploadingName = source.name
        let prepared = try await source.prepare()
        try Task.checkCancellation()
        guard generation == client.generation else { break }
        if attachments.contains(where: { $0.localSHA == prepared.sha }) { continue }
        try await Task.detached {
          try AttachmentCache.write(prepared, account: account, generation: cacheGeneration)
        }.value
        try Task.checkCancellation()
        guard generation == client.generation else { break }
        let blob = try await client.upload(prepared)
        try Task.checkCancellation()
        guard generation == client.generation else { break }
        guard !blob.blobId.isEmpty, blob.sizeBytes == prepared.size else {
          throw QMError.message(
            "The server could not confirm this upload. Try attaching the file again.")
        }
        if !attachments.contains(where: { $0.blobId == blob.blobId }) {
          attachments.append(
            UploadAttachment(
              name: prepared.name, mimetype: prepared.mimetype,
              sizeBytes: blob.sizeBytes, blobId: blob.blobId, localSHA: prepared.sha,
              uploadedAt: Date().timeIntervalSince1970,
              pastedCharacters: source.pastedCharacters))
          saveDraft()
        }
      } catch is CancellationError {
        break
      } catch {
        guard generation == client.generation else { break }
        failures.append("\(source.name): \(error.localizedDescription)")
      }
    }
    if !Task.isCancelled, !failures.isEmpty { error = failures.joined(separator: "\n") }
  }
}
