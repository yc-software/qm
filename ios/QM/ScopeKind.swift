enum ScopeKind: String {
  case personal, group, channel

  init?(scopeId: String) {
    self.init(rawValue: String(scopeId.prefix { $0 != ":" }))
  }
}
