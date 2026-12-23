import SwiftUI

@MainActor @Observable
final class SteerPreference {
  private static let key = "always-steer"
  private let client: APIClient
  private let cacheKey: String
  private var changed = false
  private(set) var enabled: Bool
  private(set) var error: String?

  init(client: APIClient, user: String) {
    self.client = client
    cacheKey = "\(Self.key):\(client.baseURL.absoluteString)\(user)"
    enabled = UserDefaults.standard.bool(forKey: cacheKey)
  }

  func load() async {
    struct Record: Decodable { let value: Bool? }
    do {
      let record: Record = try await client.fetch(
        "api/ui-state", query: [.init(name: "key", value: Self.key)])
      guard !changed, !Task.isCancelled else { return }
      apply(record.value ?? false)
    } catch {
      Log.background.failure("Loading the steer preference", error)
    }
  }

  func save(_ value: Bool) async {
    struct Receipt: Decodable { let ok: Bool }
    let previous = enabled
    changed = true
    apply(value)
    error = nil
    do {
      let _: Receipt = try await client.fetch(
        "api/ui-state",
        body: [
          "key": Self.key, "value": value,
          "updatedAt": Int(Date().timeIntervalSince1970 * 1000),
        ], method: "PUT")
    } catch {
      if enabled == value { apply(previous) }
      self.error = "Could not save this setting: \(error.localizedDescription)"
    }
  }

  private func apply(_ value: Bool) {
    enabled = value
    UserDefaults.standard.set(value, forKey: cacheKey)
  }
}
