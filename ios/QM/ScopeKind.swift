enum ScopeKind: String {
  case personal, group, channel, team, org, persona

  init?(scopeId: String) {
    self.init(rawValue: String(scopeId.prefix { $0 != ":" }))
  }

  static func ref(_ scopeId: String) -> String {
    String(scopeId.drop { $0 != ":" }.dropFirst())
  }
}
