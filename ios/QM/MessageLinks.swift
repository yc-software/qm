import Foundation
import Observation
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
        MessageLink.mention($0)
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
