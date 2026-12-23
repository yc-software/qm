import SwiftUI

struct SavedAccount: Codable, Identifiable, Equatable {
  let id: String
  let origin: URL
  var user: String?
  var name: String?
  var company: String?

  var title: String { company ?? origin.host() ?? origin.absoluteString }
  var detail: String {
    [name ?? user, origin.host()].compactMap { $0 }.joined(separator: " · ")
  }
}

@MainActor @Observable
final class SavedAccounts {
  private static let listKey = "savedAccounts"
  private static let originKey = "workspaceOrigin"
  private static let accountKey = "workspaceAccount"
  private static let managedKey = "managedWorkspace"

  private(set) var all: [SavedAccount]
  private let defaults: UserDefaults
  private let configuredURL: String?

  init(defaults: UserDefaults, configuredURL: String? = nil) {
    self.defaults = defaults
    self.configuredURL = configuredURL
    all = Self.load(from: defaults)
  }

  var selected: SavedAccount? { Self.selected(in: defaults, configuredURL: configuredURL) }

  static func selected(in defaults: UserDefaults, configuredURL: String? = nil) -> SavedAccount? {
    let raw =
      defaults.string(forKey: originKey) ?? configuredURL
      ?? (Bundle.main.object(forInfoDictionaryKey: "QMBaseURL") as? String ?? "")
    guard let url = WorkspaceAddress.url(raw) ?? signedInWorkspace(defaults: defaults) else {
      return nil
    }
    let account = defaults.string(forKey: accountKey).flatMap {
      $0.hasPrefix(url.absoluteString + "#") ? $0 : nil
    }
    return SavedAccount(id: account ?? url.absoluteString, origin: url)
  }

  private static func signedInWorkspace(defaults: UserDefaults) -> URL? {
    let workspace = SessionVault.accounts().lazy.compactMap(WorkspaceAddress.url).first
    if let workspace { defaults.set(workspace.absoluteString, forKey: originKey) }
    return workspace
  }

  func select(_ id: String, at origin: URL) {
    defaults.set(origin.absoluteString, forKey: Self.originKey)
    defaults.set(id, forKey: Self.accountKey)
  }

  func remember(_ id: String, at origin: URL, identity: Identity?) {
    var account = all.first { $0.id == id } ?? SavedAccount(id: id, origin: origin)
    var remembered = all
    if let identity {
      account.user = identity.user
      account.name = identity.displayName
      account.company = identity.companyName
      remembered.removeAll { other in
        guard other.id != id, other.origin == account.origin, other.user == identity.user
        else { return false }
        SessionVault(account: other.id).delete()
        return true
      }
    }
    if let index = remembered.firstIndex(where: { $0.id == id }) {
      remembered[index] = account
    } else {
      remembered.append(account)
    }
    save(remembered)
  }

  func remove(_ id: String) { save(all.filter { $0.id != id }) }

  var managedAddress: String? {
    defaults.dictionary(forKey: "com.apple.configuration.managed")?["WorkspaceURL"] as? String
  }

  var managedWorkspace: URL? { managedAddress.flatMap(WorkspaceAddress.url) }

  var managedAddressChanged: Bool { managedAddress != defaults.string(forKey: Self.managedKey) }

  func acceptManagedAddress() { defaults.set(managedAddress, forKey: Self.managedKey) }

  private static func load(from defaults: UserDefaults) -> [SavedAccount] {
    guard let data = defaults.data(forKey: listKey) else { return [] }
    do {
      return try JSONDecoder().decode([SavedAccount].self, from: data)
    } catch {
      Log.background.failure("Loading saved accounts", error)
      return []
    }
  }

  private func save(_ next: [SavedAccount]) {
    guard next != all else { return }
    all = next
    do {
      defaults.set(try JSONEncoder().encode(next), forKey: Self.listKey)
    } catch {
      Log.background.failure("Saving accounts", error)
    }
  }
}

struct SavedAccountList: View {
  let model: AppModel
  let onSwitch: () -> Void
  @State private var signingOut: SavedAccount?
  @State private var error: String?

  private var canAddAccount: Bool {
    model.client?.hasSession == true && !model.exploringDemo
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      Text("Your workspaces").font(.headline)
      VStack(spacing: 0) {
        ForEach(model.accounts) { account in
          row(account)
          if account != model.accounts.last || canAddAccount {
            Divider().padding(.leading, 14)
          }
        }
        if canAddAccount {
          Button {
            error = nil
            Task {
              do {
                if try await model.addAccount() { onSwitch() }
              } catch { self.error = error.localizedDescription }
            }
          } label: {
            Label("Add another account here", systemImage: "person.badge.plus")
              .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
              .padding(.horizontal, 14)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .disabled(model.loading)
          .accessibilityIdentifier("addAccount")
        }
      }
      .background(QMTheme.surface, in: RoundedRectangle(cornerRadius: 8))
      if let error {
        Label(error, systemImage: "exclamationmark.circle.fill")
          .font(.footnote).foregroundStyle(.red)
      }
    }
    .confirmationDialog(
      "Sign out of \(signingOut?.title ?? "QM")?",
      isPresented: Binding(get: { signingOut != nil }, set: { if !$0 { signingOut = nil } }),
      titleVisibility: .visible, presenting: signingOut
    ) { account in
      Button("Sign out", role: .destructive) { model.signOut(account) }
    } message: { account in
      Text(
        "Signing out clears unsent drafts for \(account.name ?? account.user ?? "this account") on this device."
      )
    }
  }

  private func row(_ account: SavedAccount) -> some View {
    let current = account.id == model.client?.vault.account
    return HStack(spacing: 0) {
      Button {
        model.switchAccount(account)
        onSwitch()
      } label: {
        HStack {
          VStack(alignment: .leading, spacing: 2) {
            Text(account.title).fontWeight(.medium)
            Text(account.detail).font(.footnote).foregroundStyle(.secondary)
          }
          .lineLimit(1)
          Spacer(minLength: 8)
          if current { Image(systemName: "checkmark").accessibilityHidden(true) }
        }
        .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
        .padding(.leading, 14)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityAddTraits(current ? .isSelected : [])
      Menu {
        Button("Sign out", role: .destructive) { signingOut = account }
      } label: {
        Image(systemName: "ellipsis").frame(width: 44, height: 44)
      }
      .accessibilityLabel("Options for \(account.title), \(account.detail)")
    }
  }
}
