import Highlightr
import MarkdownUI
import SwiftUI

struct MessageCodeHighlighter: CodeSyntaxHighlighter {
  let dark: Bool
  let enabled: Bool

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
    guard enabled, let language = language?.lowercased(), !language.isEmpty else {
      return Text(code)
    }
    let dark = dark
    let attributed = MainActor.assumeIsolated {
      Self.highlighted(code, language: language, dark: dark)
    }
    return attributed.map(Text.init) ?? Text(code)
  }
}

struct NativeCopyButton: View {
  let title: String
  let text: String
  @State private var copied = false

  var body: some View {
    Button {
      UIPasteboard.general.string = text
      copied = true
    } label: {
      Label(copied ? "Copied" : title, systemImage: copied ? "checkmark" : "doc.on.doc")
    }
    .font(.caption).buttonStyle(.borderless).frame(minHeight: 44)
    .task(id: copied) {
      guard copied else { return }
      do {
        try await Task.sleep(for: .seconds(2))
        copied = false
      } catch {}
    }
  }
}

private struct NativeBlockCard<Content: View>: View {
  let label: String
  let copyTitle: String
  let copyText: String
  var collapse: Binding<Bool>? = nil
  @ViewBuilder let content: Content

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack {
        Text(label).font(.caption).foregroundStyle(.secondary)
        Spacer()
        if let collapse {
          Button(collapse.wrappedValue ? "Show more" : "Show less") {
            collapse.wrappedValue.toggle()
          }
          .font(.caption).buttonStyle(.borderless).frame(minHeight: 44)
        }
        NativeCopyButton(title: copyTitle, text: copyText)
      }
      .padding(.horizontal, 12).padding(.vertical, 2)
      content
    }
    .background(QMTheme.surface, in: RoundedRectangle(cornerRadius: 12))
    .markdownMargin(top: 0, bottom: 16)
  }
}

struct NativeCodeBlock: View {
  static let collapsedHeight: CGFloat = 76
  let configuration: CodeBlockConfiguration
  @State private var height: CGFloat = 0
  @State private var collapsed = true

  private var collapsible: Bool {
    [nil, "text"].contains(configuration.language?.lowercased())
      && height > Self.collapsedHeight
  }

  var body: some View {
    NativeBlockCard(
      label: configuration.language ?? "Code", copyTitle: "Copy code",
      copyText: configuration.content, collapse: collapsible ? $collapsed : nil
    ) {
      ScrollView(.horizontal) {
        configuration.label
          .relativeLineSpacing(.em(0.2))
          .markdownTextStyle {
            FontFamilyVariant(.monospaced)
            FontSize(.em(0.85))
          }
          .padding(12)
          .onGeometryChange(for: CGFloat.self) {
            $0.size.height
          } action: {
            height = $0
          }
      }
      .frame(maxHeight: collapsible && collapsed ? Self.collapsedHeight : nil, alignment: .top)
      .clipped()
    }
  }
}

struct NativeDraftCard: View {
  let text: String

  private var draft: String {
    String(text.reversed().drop { $0.isNewline }.reversed())
  }

  var body: some View {
    NativeBlockCard(label: "Draft", copyTitle: "Copy draft", copyText: draft) {
      Text(draft)
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
    }
  }
}
