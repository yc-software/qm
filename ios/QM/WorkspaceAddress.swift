import Foundation
import Network

enum WorkspaceAddress {
  static func url(_ raw: String) -> URL? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    let input = withScheme(trimmed)
    guard var parts = URLComponents(string: input) else { return nil }
    parts.scheme = parts.scheme?.lowercased()
    parts.host = parts.host?.lowercased()
    if ["/ios", "/ios/"].contains(parts.path) { parts.path = "" }
    guard let candidate = parts.url, allowed(candidate) else { return nil }
    parts.path = ""
    if (parts.scheme == "https" && parts.port == 443)
      || (parts.scheme == "http" && parts.port == 80)
    {
      parts.port = nil
    }
    return parts.url
  }

  static func allowed(_ url: URL) -> Bool {
    guard url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
      url.path.isEmpty || url.path == "/", let host = url.host, !host.isEmpty,
      host != DemoWorkspace.origin.host
    else { return false }
    if url.scheme == "https" { return true }
    #if DEBUG
      return url.scheme == "http" && isLocalDevelopmentHost(host)
    #else
      return false
    #endif
  }

  static var hint: String {
    #if DEBUG
      "Use HTTPS for hosted workspaces; local development addresses may use HTTP."
    #else
      "Enter only the address, like qm.example.com."
    #endif
  }

  private static func withScheme(_ input: String) -> String {
    guard !input.contains("://") else { return input }
    return "https://\(input)"
  }

  private static func isLocalDevelopmentHost(_ rawHost: String) -> Bool {
    let host = rawHost.lowercased().trimmingCharacters(
      in: CharacterSet(charactersIn: "[]"))
    if host == "localhost" || host == "::1" || host.hasSuffix(".local") { return true }
    if let address = IPv6Address(host) {
      let bytes = address.rawValue
      return address == .loopback || bytes[0] & 0xfe == 0xfc
        || (bytes[0] == 0xfe && bytes[1] & 0xc0 == 0x80)
    }
    guard let address = IPv4Address(host) else { return false }
    let octets = address.rawValue
    return octets[0] == 10 || octets[0] == 127
      || (octets[0] == 172 && (16...31).contains(octets[1]))
      || (octets[0] == 192 && octets[1] == 168)
      || (octets[0] == 169 && octets[1] == 254)
  }
}
