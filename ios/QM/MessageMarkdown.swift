import Highlightr
import MarkdownUI
import SwiftUI

extension EnvironmentValues {
  @Entry var qmConversationLinks: ConversationLinks? = nil
}

struct ConversationLink: Hashable {
  let id: String
  let sequence: Int?
}

@MainActor @Observable final class ConversationLinks {
  var opened: ConversationLink?
  var jump: Int?

  func open(_ link: ConversationLink, from current: String?) {
    if link.id == current {
      jump = link.sequence
    } else {
      opened = link
    }
  }
}

enum MessageLink {
  case file(DeliveredFile)
  case workspaceFile(String)
  case conversation(String, sequence: Int?)
  case mention(String)

  static let sandboxWorkspace = "sandbox:/home/sprite/workspace/"

  static func resolve(_ url: URL, baseURL: URL, files: [DeliveredFile]) -> MessageLink? {
    if let file = FilePreviewResource.attachment(url, baseURL: baseURL, files: files) {
      return .file(file)
    }
    switch url.scheme?.lowercased() {
    case "qm-mention":
      return url.absoluteString.dropFirst("qm-mention:".count).removingPercentEncoding.map {
        .mention($0)
      }
    case "sandbox":
      guard url.absoluteString.hasPrefix(sandboxWorkspace),
        let name = url.absoluteString.split(separator: "/").last?.removingPercentEncoding,
        !name.isEmpty
      else { return nil }
      return files.first { $0.name == name && FilePreviewResource.path(for: $0.artifactId) != nil }
        .map { MessageLink.file($0) } ?? .workspaceFile(name)
    default: break
    }
    guard APIClient.sameOrigin(url, baseURL), url.user == nil, url.password == nil else {
      return nil
    }
    let base = baseURL.path(percentEncoded: true).split(separator: "/")
    let path = url.path(percentEncoded: true).split(separator: "/")
    guard path.starts(with: base) else { return nil }
    let segments = path.dropFirst(base.count).map { String($0).removingPercentEncoding ?? "" }
    let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
    let parameter = { (name: String) in query.first { $0.name == name }?.value }
    switch segments.first ?? "" {
    case "s", "c", "sessions":
      guard segments.count == 2, !segments[1].isEmpty else { return nil }
      let sequence = parameter("seq").flatMap {
        $0.allSatisfy { ("0"..."9").contains($0) } ? Int($0) : nil
      }
      return .conversation(segments[1], sequence: sequence)
    case "files":
      guard segments.count <= 2,
        let id = segments.count == 2 && !segments[1].isEmpty ? segments[1] : parameter("file"),
        FilePreviewResource.path(for: id) != nil
      else { return nil }
      return .file(DeliveredFile(name: files.first { $0.artifactId == id }?.name, artifactId: id))
    default:
      return nil
    }
  }
}

struct MessageMarkdown: View {
  let text: String
  let client: APIClient
  var files: [DeliveredFile] = []
  var textScale: Double = 1
  var textColor: Color? = nil
  @State private var copiedCode: String?
  @State private var expandedCode: Set<String> = []
  @State private var preview: FilePreviewResource?
  @State private var mention: String?
  @Environment(\.qmConversationLinks) private var conversationLinks
  @Environment(\.qmSessionID) private var sessionID
  @Environment(\.colorScheme) private var colorScheme

  var body: some View {
    Markdown(MessageMath.markdown(text), baseURL: client.baseURL)
      .markdownImageProvider(WorkspaceMarkdownImages(client: client, files: files))
      .markdownInlineImageProvider(WorkspaceInlineImages(client: client, files: files))
      .markdownCodeSyntaxHighlighter(MessageCodeHighlighter(dark: colorScheme == .dark))
      .id(files.map { "\($0.name ?? ""):\($0.artifactId ?? "")" }.sorted())
      .markdownTextStyle(\.text) {
        ForegroundColor(textColor ?? QMTheme.ink)
        BackgroundColor(.clear)
        FontSize(.em(textScale))
      }
      .markdownBlockStyle(\.codeBlock) { configuration in
        if configuration.language?.lowercased() == "draft" {
          NativeDraftCard(text: configuration.content).markdownMargin(top: 0, bottom: 16)
        } else {
          codeBlock(configuration)
        }
      }
      .markdownBlockStyle(\.table) { configuration in
        ScrollView(.horizontal) {
          configuration.label
            .fixedSize(horizontal: true, vertical: true)
            .markdownTableBorderStyle(.init(.insideHorizontalBorders, color: QMTheme.border))
            .markdownTableBackgroundStyle(.alternatingRows(.clear, .clear))
        }
        .markdownMargin(top: 0, bottom: 16)
      }
      .markdownBlockStyle(\.tableCell) { configuration in
        configuration.label
          .markdownTextStyle {
            if configuration.row == 0 { FontWeight(.semibold) }
            BackgroundColor(nil)
          }
          .fixedSize(horizontal: false, vertical: true)
          .padding(.vertical, 10)
          .padding(.leading, configuration.column == 0 ? 0 : 12)
          .padding(.trailing, 12)
          .relativeLineSpacing(.em(0.25))
      }
      .markdownTheme(.gitHub)
      .textSelection(.enabled)
      .task(id: copiedCode) {
        guard copiedCode != nil else { return }
        do {
          try await Task.sleep(for: .seconds(2))
          copiedCode = nil
        } catch {}
      }
      .environment(
        \.openURL,
        OpenURLAction { url in
          switch MessageLink.resolve(url, baseURL: client.baseURL, files: files) {
          case .file(let file):
            preview = .file(file)
          case .workspaceFile(let name):
            preview = .workspaceFile(name)
          case .mention(let principal):
            mention = principal
          case .conversation(let id, let sequence):
            guard let conversationLinks else { return .systemAction }
            conversationLinks.open(.init(id: id, sequence: sequence), from: sessionID)
          case nil:
            return ["https", "http", "mailto"].contains(url.scheme?.lowercased() ?? "")
              ? .systemAction : .discarded
          }
          return .handled
        }
      )
      .sheet(
        isPresented: Binding(get: { preview != nil }, set: { if !$0 { preview = nil } })
      ) {
        if let preview { FilePreviewSheet(resource: preview, client: client) }
      }
      .sheet(
        isPresented: Binding(get: { mention != nil }, set: { if !$0 { mention = nil } })
      ) {
        if let mention { NativeMentionCard(principalID: mention, client: client) }
      }
  }

  private func codeBlock(_ configuration: CodeBlockConfiguration) -> some View {
    let plain = [nil, "text"].contains(configuration.language?.lowercased())
    let collapsible = plain && configuration.content.split(separator: "\n").count > 4
    let collapsed = collapsible && !expandedCode.contains(configuration.content)
    return VStack(alignment: .leading, spacing: 0) {
      HStack {
        Text(configuration.language ?? "Code").font(.caption).foregroundStyle(.secondary)
        Spacer()
        if collapsible {
          Button(collapsed ? "Show more" : "Show less") {
            if collapsed {
              expandedCode.insert(configuration.content)
            } else {
              expandedCode.remove(configuration.content)
            }
          }
          .font(.caption).buttonStyle(.borderless).frame(minHeight: 44)
        }
        Button {
          UIPasteboard.general.string = configuration.content
          copiedCode = configuration.content
        } label: {
          Label(
            copiedCode == configuration.content ? "Copied" : "Copy code",
            systemImage: copiedCode == configuration.content ? "checkmark" : "doc.on.doc")
        }
        .font(.caption).buttonStyle(.borderless).frame(minHeight: 44)
      }.padding(.horizontal, 12).padding(.vertical, 2)
      ScrollView(.horizontal) {
        configuration.label
          .relativeLineSpacing(.em(0.2))
          .markdownTextStyle {
            FontFamilyVariant(.monospaced)
            FontSize(.em(0.85))
          }
          .padding(12)
      }
      .frame(maxHeight: collapsed ? 76 : nil, alignment: .top)
      .clipped()
    }
    .background(QMTheme.surface, in: RoundedRectangle(cornerRadius: 10))
    .markdownMargin(top: 0, bottom: 16)
  }
}

struct MessageCodeHighlighter: CodeSyntaxHighlighter {
  let dark: Bool

  @MainActor private static let light = highlighter(theme: "github")
  @MainActor private static let night = highlighter(theme: "github-dark")
  @MainActor private static let cache = NSCache<NSString, NSAttributedString>()

  @MainActor private static func highlighter(theme: String) -> Highlightr? {
    let highlighter = Highlightr()
    highlighter?.setTheme(to: theme)
    return highlighter
  }

  @MainActor private static func highlighted(_ code: String, language: String, dark: Bool)
    -> AttributedString?
  {
    let key = "\(dark):\(language):\(code)" as NSString
    guard
      let highlighted = cache.object(forKey: key)
        ?? (dark ? night : light)?.highlight(code, as: language),
      var attributed = try? AttributedString(highlighted, including: \.uiKit)
    else { return nil }
    cache.setObject(highlighted, forKey: key)
    for run in attributed.runs {
      attributed[run.range].swiftUI.foregroundColor = run.uiKit.foregroundColor.map(
        Color.init(uiColor:))
      attributed[run.range].uiKit.font = nil
      attributed[run.range].uiKit.backgroundColor = nil
    }
    return attributed
  }

  func highlightCode(_ code: String, language: String?) -> Text {
    guard let language = language?.lowercased(), !language.isEmpty else { return Text(code) }
    let dark = dark
    let attributed = MainActor.assumeIsolated {
      Self.highlighted(code, language: language, dark: dark)
    }
    return attributed.map(Text.init) ?? Text(code)
  }
}

struct NativeDraftCard: View {
  let text: String
  @State private var copied = false

  private var draft: String {
    String(text.reversed().drop { $0.isNewline }.reversed())
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack {
        Text("Draft").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
        Spacer()
        Button {
          UIPasteboard.general.string = draft
          copied = true
        } label: {
          Label(copied ? "Copied" : "Copy draft", systemImage: copied ? "checkmark" : "doc.on.doc")
        }
        .font(.caption).buttonStyle(.borderless).frame(minHeight: 44)
      }
      .padding(.horizontal, 12)
      Divider()
      Text(draft)
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
    }
    .background(QMTheme.paper, in: RoundedRectangle(cornerRadius: 10))
    .overlay { RoundedRectangle(cornerRadius: 10).strokeBorder(QMTheme.border) }
    .task(id: copied) {
      guard copied else { return }
      do {
        try await Task.sleep(for: .seconds(2))
        copied = false
      } catch {}
    }
  }
}
