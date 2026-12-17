import SwiftUI
import UniformTypeIdentifiers

struct DroppedFile: Transferable {
  let name: String
  let url: URL

  static var transferRepresentation: some TransferRepresentation {
    FileRepresentation(importedContentType: .item) { try DroppedFile(copying: $0.file) }
  }

  init(copying file: URL) throws {
    guard try file.resourceValues(forKeys: [.isDirectoryKey]).isDirectory == true else {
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
      do {
        image = try await Task.detached(priority: .utility) {
          let prepared = try AttachmentCache.read(account: account, sha: sha)
          return UIImage(contentsOfFile: prepared.url.path)?.preparingThumbnail(
            of: CGSize(width: 84, height: 84))
        }.value
      } catch {
        Log.background.failure("Loading attachment thumbnail", error)
      }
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
    do {
      text = try await Task.detached(priority: .userInitiated) {
        let prepared = try AttachmentCache.read(account: account, sha: sha)
        return try String(contentsOf: prepared.url, encoding: .utf8)
      }.value
    } catch {
      Log.background.failure("Loading pasted text", error)
      failed = true
    }
  }
}

struct AttachmentStrip: View {
  let model: ChatModel
  @Binding var composerFocused: Bool
  @Binding var previewing: UploadAttachment?

  var body: some View {
    ScrollView(.horizontal) {
      HStack {
        ForEach(model.attachments) { attachment in
          HStack(spacing: 8) {
            Button {
              composerFocused = false
              previewing = attachment
            } label: {
              HStack(spacing: 8) {
                AttachmentThumbnail(attachment: attachment, account: model.attachmentAccount)
                Text(attachment.label).lineLimit(1)
              }
              .frame(minHeight: 44)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(
              attachment.pastedCharacters == nil
                ? "Preview \(attachment.name)" : "View pasted text")
            Button {
              model.attachments.removeAll { $0.id == attachment.id }
            } label: {
              Image(systemName: "xmark.circle.fill")
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
            }.accessibilityLabel("Remove \(attachment.name)")
              .disabled(model.sending)
          }
          .font(.footnote).padding(.leading, 12).padding(.trailing, 4)
          .frame(minHeight: 44).background(QMTheme.surface, in: Capsule())
        }
      }
    }
    .padding(.bottom, 10)
  }
}
