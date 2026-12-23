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

  static func load(from defaults: UserDefaults) -> [Self] {
    guard let data = defaults.data(forKey: "savedAccounts") else { return [] }
    do {
      return try JSONDecoder().decode([Self].self, from: data)
    } catch {
      Log.background.failure("Loading saved accounts", error)
      return []
    }
  }

  static func save(_ accounts: [Self], to defaults: UserDefaults) {
    do {
      defaults.set(try JSONEncoder().encode(accounts), forKey: "savedAccounts")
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
