import Foundation
import Security

struct SessionVault {
  let account: String

  private static var service: [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "org.qm.portal-session",
    ]
  }

  private var query: [String: Any] {
    Self.service.merging([kSecAttrAccount as String: account]) { $1 }
  }

  static func accounts() -> [String] {
    var request = service
    request[kSecReturnAttributes as String] = true
    request[kSecMatchLimit as String] = kSecMatchLimitAll
    var result: CFTypeRef?
    guard SecItemCopyMatching(request as CFDictionary, &result) == errSecSuccess,
      let items = result as? [[String: Any]]
    else { return [] }
    let modified = { (item: [String: Any]) in
      item[kSecAttrModificationDate as String] as? Date ?? .distantPast
    }
    return items.sorted { modified($0) > modified($1) }
      .compactMap { $0[kSecAttrAccount as String] as? String }
  }

  func read() -> String? {
    var request = query
    request[kSecReturnData as String] = true
    request[kSecMatchLimit as String] = kSecMatchLimitOne
    var result: CFTypeRef?
    guard SecItemCopyMatching(request as CFDictionary, &result) == errSecSuccess,
      let data = result as? Data
    else { return nil }
    return String(data: data, encoding: .utf8)
  }

  func write(_ token: String) throws {
    let data = Data(token.utf8)
    let status = SecItemUpdate(
      query as CFDictionary, [kSecValueData as String: data] as CFDictionary)
    if status == errSecItemNotFound {
      var request = query
      request[kSecValueData as String] = data
      request[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
      guard SecItemAdd(request as CFDictionary, nil) == errSecSuccess else {
        throw QMError.message("Could not securely save your session.")
      }
    } else if status != errSecSuccess {
      throw QMError.message("Could not securely update your session.")
    }
  }

  func delete() { SecItemDelete(query as CFDictionary) }
}
