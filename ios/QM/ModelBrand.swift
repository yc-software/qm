import SwiftUI

enum ModelBrand {
  static func provider(_ id: String, _ configuration: RuntimeConfiguration) -> String {
    let metadata = configuration.modelCatalog[id]
    return metadata?.brand ?? metadata?.provider ?? "other"
  }

  static func label(_ id: String, _ configuration: RuntimeConfiguration) -> String {
    configuration.modelCatalog[id]?.label ?? id
  }

  static func presetLabel(_ id: String, _ configuration: RuntimeConfiguration) -> String {
    let preset = configuration.presetModel(id)
    return label(configuration.modelCatalog[preset] == nil ? id : preset, configuration)
  }

  static func groupName(_ provider: String) -> String {
    switch provider {
    case "qm:gateway": "Gateway"
    case "anthropic": "Anthropic"
    case "openai", "openai-codex": "OpenAI"
    case "openrouter": "OpenRouter"
    default:
      provider.split(whereSeparator: { $0 == "-" || $0 == "_" })
        .map { $0.prefix(1).uppercased() + $0.dropFirst() }.joined(separator: " ")
    }
  }

  static func order(_ provider: String) -> Int {
    switch provider {
    case "anthropic": 0
    case "openai", "openai-codex": 1
    case "google": 2
    default: 3
    }
  }

  static func newestFirst(_ ids: [String], _ configuration: RuntimeConfiguration) -> (
    ids: [String], latest: Int
  ) {
    let latest = { (id: String) in configuration.modelCatalog[id]?.latest == true }
    let rank = { (id: String) in
      (latest(id) ? 0 : 1, configuration.modelCatalog[id]?.releaseOrder ?? Int.max)
    }
    let sorted = ids.sorted { rank($0) < rank($1) }
    return (sorted, sorted.filter(latest).count)
  }
}

struct ModelLogo: View {
  let provider: String
  var size: CGFloat = 28

  var body: some View {
    Group {
      switch provider {
      case "anthropic":
        NativeServiceLogo(service: "claude", size: size * 0.6)
          .foregroundStyle(Color(red: 0.85, green: 0.47, blue: 0.34))
      case "openai", "openai-codex": NativeServiceLogo(service: "openai", size: size * 0.6)
      default:
        Image(systemName: "sparkle").resizable().scaledToFit().padding(size * 0.2)
          .foregroundStyle(.secondary)
      }
    }
    .frame(width: size, height: size)
    .background(QMTheme.ink.opacity(0.06), in: RoundedRectangle(cornerRadius: size * 0.28))
    .accessibilityHidden(true)
  }
}
