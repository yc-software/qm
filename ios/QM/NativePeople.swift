import SwiftUI

struct DirectoryPerson: Decodable, Sendable {
  let principalId: String
  let displayName: String?
  let avatarUrl: String?

  var avatar: URL? {
    avatarUrl.flatMap(URL.init(string:)).flatMap { $0.scheme == "https" ? $0 : nil }
  }
}

@MainActor enum DirectoryPeople {
  private struct Matches: Decodable { let matches: [DirectoryPerson] }
  private static var lookups: [String: Task<DirectoryPerson?, Never>] = [:]

  static func person(_ principalID: String, client: APIClient) async -> DirectoryPerson? {
    let lookup =
      lookups[principalID]
      ?? Task { [client] in
        do {
          let found: Matches = try await client.fetch(
            "api/directory/resolve", query: [.init(name: "q", value: principalID)])
          return found.matches.first { $0.principalId == principalID }
        } catch {
          Log.background.failure("Directory person", error)
          return nil
        }
      }
    lookups[principalID] = lookup
    return await lookup.value
  }
}

struct NativePersonAvatar: View {
  let key: String
  let name: String
  let url: URL?
  var size: CGFloat = 36
  @Environment(\.colorScheme) private var colorScheme

  static func initials(_ name: String) -> String {
    let base = (name.split(separator: "@").first.map(String.init) ?? name)
      .trimmingCharacters(in: .whitespaces)
    let parts = base.split { ".-_ ".contains($0) }
    let two =
      parts.count >= 2 ? "\(parts[0].prefix(1))\(parts[1].prefix(1))" : String(base.prefix(2))
    return (two.isEmpty ? "?" : two).uppercased()
  }

  static func hue(_ key: String) -> Double {
    Double(key.utf16.reduce(0) { ($0 * 31 + Int($1)) % 360 }) / 360
  }

  var body: some View {
    let hue = Self.hue(key)
    let dark = colorScheme == .dark
    Group {
      if let url {
        AsyncImage(url: url) { image in
          image.resizable().scaledToFill()
        } placeholder: {
          Color(hue: hue, saturation: dark ? 0.4 : 0.2, brightness: dark ? 0.38 : 0.93)
        }
      } else {
        Text(Self.initials(name))
          .font(.system(size: size * 0.38, weight: .semibold))
          .foregroundStyle(
            Color(hue: hue, saturation: dark ? 0.15 : 0.6, brightness: dark ? 0.92 : 0.42)
          )
          .frame(width: size, height: size)
          .background(Color(hue: hue, saturation: dark ? 0.4 : 0.2, brightness: dark ? 0.38 : 0.93))
      }
    }
    .frame(width: size, height: size)
    .clipShape(RoundedRectangle(cornerRadius: size * 0.22))
    .accessibilityHidden(true)
  }
}

struct NativeMentionCard: View {
  let principalID: String
  let client: APIClient
  @State private var person: DirectoryPerson?

  private var name: String {
    person?.displayName?.isEmpty == false
      ? person!.displayName!
      : principalID.split(separator: "@").first.map(String.init) ?? principalID
  }

  var body: some View {
    HStack(spacing: 14) {
      NativePersonAvatar(key: principalID, name: name, url: person?.avatar, size: 48)
      VStack(alignment: .leading, spacing: 4) {
        Text(name).font(.headline)
        Text(principalID).font(.subheadline).foregroundStyle(.secondary).textSelection(.enabled)
      }
      Spacer(minLength: 0)
    }
    .padding(20)
    .presentationDetents([.height(120)])
    .task { person = await DirectoryPeople.person(principalID, client: client) }
  }
}
