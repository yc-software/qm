import Foundation
import Security

struct SessionVault {
  let account: String
  private static let service = "org.qm.portal-session"

  private var query: [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: Self.service,
      kSecAttrAccount as String: account,
    ]
  }

  static func accounts() -> [String] {
    let request: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecReturnAttributes as String: true,
      kSecMatchLimit as String: kSecMatchLimitAll,
    ]
    var result: CFTypeRef?
    let status = SecItemCopyMatching(request as CFDictionary, &result)
    guard status == errSecSuccess, let items = result as? [[String: Any]] else {
      if status != errSecItemNotFound {
        Log.background.error("Listing saved workspace sessions failed: \(status, privacy: .public)")
      }
      return []
    }
    return items.compactMap { $0[kSecAttrAccount as String] as? String }
  }

  private func copy(_ returning: CFString, _ action: String) -> CFTypeRef? {
    var request = query
    request[returning as String] = true
    request[kSecMatchLimit as String] = kSecMatchLimitOne
    var result: CFTypeRef?
    let status = SecItemCopyMatching(request as CFDictionary, &result)
    if status != errSecSuccess && status != errSecItemNotFound {
      Log.background.error("\(action, privacy: .public) failed: \(status, privacy: .public)")
    }
    return result
  }

  func read() -> String? {
    (copy(kSecReturnData, "Reading the session") as? Data).flatMap {
      String(data: $0, encoding: .utf8)
    }
  }

  func write(_ token: String) throws {
    let data = Data(token.utf8)
    var status = SecItemUpdate(
      query as CFDictionary, [kSecValueData as String: data] as CFDictionary)
    if status == errSecItemNotFound {
      var request = query
      request[kSecValueData as String] = data
      request[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
      status = SecItemAdd(request as CFDictionary, nil)
    }
    guard status == errSecSuccess else {
      Log.background.error("Saving the session failed: \(status, privacy: .public)")
      throw QMError.message("Could not securely save your session.")
    }
  }

  func user() -> String? {
    let attributes = copy(kSecReturnAttributes, "Reading the session's user") as? [String: Any]
    return (attributes?[kSecAttrGeneric as String] as? Data).flatMap {
      String(data: $0, encoding: .utf8)
    }
  }

  func setUser(_ user: String) {
    let status = SecItemUpdate(
      query as CFDictionary, [kSecAttrGeneric as String: Data(user.utf8)] as CFDictionary)
    if status != errSecSuccess {
      Log.background.error("Recording the session's user failed: \(status, privacy: .public)")
    }
  }

  func delete() { SecItemDelete(query as CFDictionary) }
}
