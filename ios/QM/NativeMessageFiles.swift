import AVFoundation
import SwiftUI
import WebKit

enum MessageFileKind: Equatable {
  case image, video, audio, html, file

  private static let renderableImages: Set<String> = [
    "image/png", "image/jpeg", "image/jpg", "image/pjpeg", "image/gif", "image/webp", "image/avif",
    "image/bmp", "image/apng", "image/x-icon", "image/vnd.microsoft.icon", "image/x-ms-bmp",
  ]
  private static let videoExtensions: Set<String> = ["mp4", "m4v", "mov", "webm", "ogv"]
  private static let audioExtensions: Set<String> = [
    "mp3", "m4a", "aac", "wav", "oga", "ogg", "opus", "flac",
  ]

  init(_ file: DeliveredFile) {
    let mime =
      (file.mimetype ?? "").split(separator: ";").first?
      .trimmingCharacters(in: .whitespaces).lowercased() ?? ""
    let name = (file.name ?? "").lowercased()
    let fileExtension = name.contains(".") ? String(name.split(separator: ".").last ?? "") : ""
    let untyped = mime.isEmpty || mime == "application/octet-stream"
    self =
      if FilePreviewResource.path(for: file.artifactId) == nil {
        .file
      } else if Self.renderableImages.contains(mime) {
        .image
      } else if mime.hasPrefix("video/") || untyped && Self.videoExtensions.contains(fileExtension)
      {
        .video
      } else if mime.hasPrefix("audio/") || untyped && Self.audioExtensions.contains(fileExtension)
      {
        .audio
      } else if mime == "text/html" || ["html", "htm"].contains(fileExtension) {
        .html
      } else {
        .file
      }
  }

  static func caption(_ file: DeliveredFile) -> String {
    let type = FilePreviewResource.typeDescription(file.name)
    guard let size = file.sizeBytes else { return type }
    return "\(type) · \(Int64(size).formatted(.byteCount(style: .file)))"
  }
}

struct NativeMessageFiles: View {
  let files: [DeliveredFile]
  let client: APIClient

  private func matching(_ kind: MessageFileKind) -> [DeliveredFile] {
    files.filter { MessageFileKind($0) == kind }
  }

  var body: some View {
    let images = matching(.image)
    VStack(alignment: .leading, spacing: 8) {
      if images.count == 1, let image = images.first {
        attachmentImage(image).frame(maxHeight: 460, alignment: .leading)
      } else if !images.isEmpty {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 120), spacing: 6)], spacing: 6) {
          ForEach(Array(images.enumerated()), id: \.offset) { _, image in
            attachmentImage(image).frame(height: 140)
          }
        }
      }
      ForEach(Array(matching(.video).enumerated()), id: \.offset) { _, file in
        NativeVideoAttachment(file: file, client: client)
      }
      ForEach(Array(matching(.audio).enumerated()), id: \.offset) { _, file in
        NativeAudioAttachment(file: file, client: client)
      }
      ForEach(Array(matching(.html).enumerated()), id: \.offset) { _, file in
        NativeHTMLPreview(file: file, client: client)
      }
      ForEach(Array(matching(.file).enumerated()), id: \.offset) { _, file in
        FileAttachmentView(file: file, client: client)
      }
    }
  }

  private func attachmentImage(_ file: DeliveredFile) -> some View {
    WorkspaceMarkdownImage(
      url: FilePreviewResource.path(for: file.artifactId).map { client.url($0) },
      client: client, files: [file]
    )
    .clipShape(RoundedRectangle(cornerRadius: 10))
  }
}

private struct NativeVideoAttachment: View {
  let file: DeliveredFile
  let client: APIClient
  @State private var showingPreview = false

  var body: some View {
    Button {
      showingPreview = true
    } label: {
      ZStack(alignment: .bottomLeading) {
        Color.black.opacity(0.85)
        Image(systemName: "play.fill").font(.title).foregroundStyle(.white)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
        Text(file.name ?? "Video").font(.caption).foregroundStyle(.white).lineLimit(1).padding(10)
      }
      .aspectRatio(16 / 9, contentMode: .fit)
      .frame(maxWidth: 420)
      .clipShape(RoundedRectangle(cornerRadius: 10))
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Play \(file.name ?? "video")")
    .sheet(isPresented: $showingPreview) { FilePreviewSheet(file: file, client: client) }
  }
}

private struct NativeAudioAttachment: View {
  let file: DeliveredFile
  let client: APIClient
  @State private var local: TemporaryPreviewFile?
  @State private var player: AVPlayer?
  @State private var playing = false
  @State private var loading = false
  @State private var error: String?

  var body: some View {
    HStack(spacing: 12) {
      Button {
        Task { await toggle() }
      } label: {
        Image(systemName: playing ? "pause.fill" : "play.fill")
          .font(.title3).frame(width: 44, height: 44)
          .modifier(NativeLoadingPulse(active: loading))
      }
      .buttonStyle(.borderless)
      .disabled(loading)
      .accessibilityLabel(playing ? "Pause" : "Play")
      VStack(alignment: .leading, spacing: 3) {
        Text(file.name ?? "Audio").font(.subheadline).lineLimit(1)
        if let error {
          Text(error).font(.caption).foregroundStyle(.red)
        } else if let player {
          TimelineView(.periodic(from: .now, by: 0.5)) { _ in
            Text(elapsed(player)).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
          }
        } else {
          Text(MessageFileKind.caption(file)).font(.caption).foregroundStyle(.secondary)
        }
      }
      Spacer(minLength: 0)
    }
    .padding(.horizontal, 6).padding(.vertical, 4)
    .background(QMTheme.surface, in: RoundedRectangle(cornerRadius: 12))
    .onReceive(NotificationCenter.default.publisher(for: AVPlayerItem.didPlayToEndTimeNotification))
    { notification in
      guard let item = notification.object as? AVPlayerItem, item == player?.currentItem else {
        return
      }
      playing = false
      player?.seek(to: .zero)
    }
    .onDisappear {
      player?.pause()
      playing = false
    }
  }

  private func elapsed(_ player: AVPlayer) -> String {
    let format = Duration.TimeFormatStyle(pattern: .minuteSecond)
    let current = Duration.seconds(max(0, player.currentTime().seconds.rounded(.down)))
    guard let total = player.currentItem?.duration.seconds, total.isFinite else {
      return current.formatted(format)
    }
    return "\(current.formatted(format)) / \(Duration.seconds(total.rounded()).formatted(format))"
  }

  private func toggle() async {
    if playing {
      player?.pause()
      playing = false
      return
    }
    if player == nil {
      loading = true
      defer { loading = false }
      do {
        let loaded = try await FilePreviewResource.file(file).load(client: client)
        local = loaded
        player = AVPlayer(url: loaded.url)
        error = nil
      } catch is CancellationError {
        return
      } catch {
        self.error = error.localizedDescription
        return
      }
    }
    player?.play()
    playing = true
  }
}

struct NativeHTMLPreview: View {
  let file: DeliveredFile
  let client: APIClient
  var title: String? = nil
  @State private var page: TemporaryPreviewFile?
  @State private var error: String?
  @State private var seen = false
  @State private var expanded = false

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 8) {
        Label(title ?? file.name ?? "HTML file", systemImage: "globe")
          .font(.subheadline.weight(.medium)).lineLimit(1)
        Spacer(minLength: 4)
        Button("Expand") { expanded = true }.font(.caption).buttonStyle(.borderless)
          .frame(minHeight: 44)
      }
      .padding(.horizontal, 12)
      Divider()
      Group {
        if let page {
          NativeHTMLView(file: page.url)
        } else if let error {
          Label(error, systemImage: "exclamationmark.triangle").font(.caption)
            .foregroundStyle(.secondary).padding(12)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        } else {
          ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        }
      }
      .containerRelativeFrame(.vertical) { height, _ in min(max(height * 0.56, 240), 480) }
    }
    .background(QMTheme.surface)
    .clipShape(RoundedRectangle(cornerRadius: 12))
    .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(QMTheme.border) }
    .onScrollVisibilityChange(threshold: 0.01) { visible in
      if visible { seen = true }
    }
    .task(id: seen) {
      guard seen, page == nil else { return }
      do {
        page = try await FilePreviewResource.file(file).load(client: client)
      } catch is CancellationError {
      } catch {
        self.error = error.localizedDescription
      }
    }
    .sheet(isPresented: $expanded) { FilePreviewSheet(file: file, client: client) }
  }
}

private struct NativeHTMLView: UIViewRepresentable {
  let file: URL

  func makeUIView(context: Context) -> WKWebView {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .nonPersistent()
    let view = WKWebView(frame: .zero, configuration: configuration)
    view.isOpaque = false
    view.loadFileURL(file, allowingReadAccessTo: file)
    return view
  }

  func updateUIView(_ view: WKWebView, context: Context) {}
}
