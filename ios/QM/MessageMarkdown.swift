import MarkdownUI
import SwiftUI

struct MessageMarkdown: View {
  let text: String
  let client: APIClient
  var files: [DeliveredFile] = []
  var textScale: Double = 1
  var textColor: Color? = nil
  var streaming = false
  @State private var preview: FilePreviewResource?
  @State private var mention: String?
  @Environment(\.qmConversationLinks) private var conversationLinks
  @Environment(\.qmSessionID) private var sessionID
  @Environment(\.colorScheme) private var colorScheme

  var body: some View {
    Markdown(streaming ? text : MessageMath.markdown(text), baseURL: client.baseURL)
      .markdownImageProvider(WorkspaceMarkdownImages(client: client, files: files))
      .markdownInlineImageProvider(WorkspaceInlineImages(client: client, files: files))
      .markdownCodeSyntaxHighlighter(
        MessageCodeHighlighter(dark: colorScheme == .dark, enabled: !streaming)
      )
      .id(files.map { "\($0.name ?? ""):\($0.artifactId ?? "")" }.sorted())
      .markdownTextStyle(\.text) {
        ForegroundColor(textColor ?? QMTheme.ink)
        BackgroundColor(.clear)
        FontSize(.em(textScale))
      }
      .markdownBlockStyle(\.codeBlock) { configuration in
        Group {
          if configuration.language?.lowercased() == "draft" {
            NativeDraftCard(text: configuration.content)
          } else {
            NativeCodeBlock(configuration: configuration)
          }
        }
        .streamSolid()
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
      .modifier(StreamFadeEffect(active: streaming, length: text.utf8.count))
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
}
