import SwiftUI

struct ChatMember: Codable, Equatable, Identifiable {
  let principalId: String
  let displayName: String
  var type: String? = nil
  var id: String { principalId }
}

struct ChatRoom: Decodable {
  let members: [ChatMember]
  let canAdd: Bool
}

struct SavedMentions: Codable {
  var known: [ChatMember] = []
  var waiting: [ChatMember] = []
}

private struct ChatRoomResponse: Decodable { let chat: ChatRoom }
private struct MemberMatches: Decodable { let matches: [ChatMember]? }

enum NativeMentionText {
  private static let openers: Set<Character> = ["(", "[", "{", "\"", "'"]

  private static func opens(_ character: Character?) -> Bool {
    guard let character else { return true }
    return character.isWhitespace || openers.contains(character)
  }

  private static func isWordCharacter(_ character: Character?) -> Bool {
    guard let character else { return false }
    return character == "_" || character.isLetter || character.isNumber
  }

  static func query(in draft: String) -> String? {
    var start = draft.endIndex
    while start > draft.startIndex {
      let previous = draft[draft.index(before: start)]
      guard isWordCharacter(previous) || previous == "." || previous == "-" else { break }
      start = draft.index(before: start)
    }
    guard start > draft.startIndex else { return nil }
    let sign = draft.index(before: start)
    guard draft[sign] == "@",
      opens(sign > draft.startIndex ? draft[draft.index(before: sign)] : nil)
    else { return nil }
    return String(draft[start...])
  }

  static func inserting(_ label: String, into draft: String) -> String {
    guard let query = query(in: draft) else { return draft + "@\(label) " }
    return String(draft.dropLast(query.count + 1)) + "@\(label) "
  }

  static func mentions(in text: String, labels: some Sequence<String>) -> [(
    range: Range<String.Index>, label: String
  )] {
    let longestFirst = labels.sorted { $0.count > $1.count }
    var found: [(range: Range<String.Index>, label: String)] = []
    var from = text.startIndex
    while let sign = text[from...].firstIndex(of: "@") {
      let rest = text[text.index(after: sign)...]
      let label =
        opens(sign > text.startIndex ? text[text.index(before: sign)] : nil)
        ? longestFirst.first {
          rest.hasPrefix($0) && !isWordCharacter(rest.dropFirst($0.count).first)
        }
        : nil
      guard let label else {
        from = rest.startIndex
        continue
      }
      let end = text.index(rest.startIndex, offsetBy: label.count)
      found.append((sign..<end, label))
      from = end
    }
    return found
  }

  static func wire(_ text: String, people: [String: ChatMember]) -> String {
    var wired = ""
    var from = text.startIndex
    for mention in mentions(in: text, labels: people.keys) {
      guard let person = people[mention.label] else { continue }
      let label = String(mention.label.filter { !"<>|\n".contains($0) })
      wired += text[from..<mention.range.lowerBound] + "<@\(person.principalId)|\(label)>"
      from = mention.range.upperBound
    }
    return wired + text[from...]
  }

  static func names(_ people: [ChatMember]) -> String {
    ListFormatter.localizedString(byJoining: people.map(\.displayName))
  }
}

@MainActor
@Observable
final class NativeMentionModel {
  let client: APIClient
  let user: String
  private(set) var room: ChatRoom?
  private var known: [String: ChatMember] = [:]
  private(set) var waiting: [ChatMember] = []
  private var declined = Set<String>()
  private var suggested: [ChatMember]?

  init(client: APIClient, user: String) {
    self.client = client
    self.user = user
  }

  var saved: SavedMentions? {
    known.isEmpty && waiting.isEmpty
      ? nil : SavedMentions(known: Array(known.values), waiting: waiting)
  }

  func restore(_ saved: SavedMentions?) {
    known = Dictionary((saved?.known ?? []).map { ($0.displayName, $0) }) { $1 }
    waiting = saved?.waiting ?? []
  }

  func load(_ conversation: Conversation, knownSession: Bool) async {
    guard knownSession else {
      room =
        ScopeKind(scopeId: conversation.scopeId) == .personal
        ? ChatRoom(members: [ChatMember(principalId: user, displayName: user)], canAdd: true)
        : nil
      return
    }
    do {
      let response: ChatRoomResponse = try await client.fetch(
        "api/sessions/\(conversation.id)/participants")
      room = response.chat
    } catch {
      room = nil
      Log.background.failure("Loading chat members", error)
    }
  }

  func suggestions(for query: String) async throws -> [ChatMember] {
    guard let room else { return [] }
    let typed = " " + query.trimmingCharacters(in: .whitespaces).lowercased()
    if suggested == nil {
      let response: MemberMatches = try await client.fetch(
        "api/directory/suggested", query: [.init(name: "limit", value: "\(8 + room.members.count)")]
      )
      suggested = response.matches ?? []
    }
    var found: [ChatMember] = []
    if typed.count > 1 {
      let response: MemberMatches = try await client.fetch(
        "api/directory/resolve", query: [.init(name: "q", value: String(typed.dropFirst()))])
      found = (response.matches ?? []).filter { $0.type == "internal" }
    }
    var labels = Set<String>()
    return (room.members + (suggested ?? []) + found).filter { person in
      let named = " \(person.displayName) \(person.principalId)".lowercased()
      return person.principalId != user && named.contains(typed)
        && labels.insert(person.displayName).inserted
    }
  }

  func isMember(_ person: ChatMember) -> Bool {
    room?.members.contains { $0.principalId == person.principalId } == true
  }

  func pick(_ person: ChatMember) { known[person.displayName] = person }

  func pending(_ draft: String) -> [ChatMember] {
    guard let room, room.canAdd, !known.isEmpty else { return [] }
    var skipped = Set(room.members.map(\.principalId)).union(declined)
    return NativeMentionText.mentions(in: draft, labels: known.keys).compactMap { mention in
      guard let person = known[mention.label], skipped.insert(person.principalId).inserted else {
        return nil
      }
      return person
    }
  }

  func wire(_ text: String) -> String {
    known.isEmpty ? text : NativeMentionText.wire(text, people: known)
  }

  func decline(_ people: [ChatMember]) { declined.formUnion(people.map(\.principalId)) }

  func adding(_ people: [ChatMember], to sessionID: String?) async -> String? {
    guard !people.isEmpty else { return nil }
    guard let sessionID else {
      waiting = people
      return nil
    }
    return await add(people, to: sessionID)
  }

  func forgetWaiting() { waiting = [] }

  func addWaiting(to sessionID: String?) async -> String? {
    let people = waiting
    guard let sessionID else {
      return "Couldn’t add \(NativeMentionText.names(people)) yet."
    }
    let failure = await add(people, to: sessionID)
    if failure == nil { waiting = [] }
    return failure
  }

  private func add(_ people: [ChatMember], to sessionID: String) async -> String? {
    let ids = people.map(\.principalId)
    do {
      let response: ChatRoomResponse = try await client.fetch(
        "api/sessions/\(sessionID)/participants", body: ["memberIds": ids, "audience": ids])
      room = response.chat
      declined = []
      return nil
    } catch {
      return "Couldn’t add \(NativeMentionText.names(people)). \(error.localizedDescription)"
    }
  }
}

struct NativeMentionSuggestions: View {
  let model: NativeMentionModel
  @Binding var draft: String
  @State private var matches: [ChatMember] = []

  private var query: String? { model.room == nil ? nil : NativeMentionText.query(in: draft) }

  var body: some View {
    VStack(spacing: 0) {
      if query != nil, !matches.isEmpty {
        ScrollView {
          VStack(spacing: 0) {
            ForEach(matches) { person in
              Button {
                model.pick(person)
                draft = NativeMentionText.inserting(person.displayName, into: draft)
              } label: {
                HStack(spacing: 10) {
                  Image(systemName: "person.crop.circle")
                  VStack(alignment: .leading, spacing: 3) {
                    Text(person.displayName).font(.subheadline.weight(.medium))
                    if person.principalId.contains("@") {
                      Text(person.principalId.prefix { $0 != "@" }).font(.caption)
                        .foregroundStyle(.secondary)
                    }
                  }
                  Spacer(minLength: 0)
                  if !model.isMember(person) {
                    Text("Not in this chat").font(.caption).foregroundStyle(.secondary)
                  }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(12).contentShape(Rectangle())
              }
              .buttonStyle(.plain)
            }
          }
        }
        .frame(maxHeight: 180)
        .composerStripChrome()
        .padding(.bottom, 10)
      }
    }
    .task(id: query) {
      guard let query else {
        matches = []
        return
      }
      do {
        try await Task.sleep(for: .milliseconds(150))
        matches = try await model.suggestions(for: query)
      } catch is CancellationError {
      } catch {
        matches = []
        Log.background.failure("Searching people to mention", error)
      }
    }
  }
}
