import SwiftUI

struct NativeAppPin: Decodable, Identifiable {
  let id: String
  let appId: String?
  let seed: String?
  let title: String
  let state: String
  let manage: Bool
  let app: NativeApp?
  var icon: String {
    switch seed {
    case "calendar": "calendar"
    case "todos": "checklist"
    default: "app"
    }
  }
  var unavailableReason: String? {
    switch state {
    case "no_access": "You no longer have access to this app. Ask its owner to share it again."
    case "archived":
      manage ? "Archived — restore it from Apps to use it again." : "Its owner archived this app."
    default: nil
    }
  }
}

struct NativeAppPinList: Decodable {
  let limit: Int
  let pins: [NativeAppPin]
  let error: String?
  let message: String?
}

@MainActor @Observable
final class AppPinsModel {
  let client: APIClient
  var pins: [NativeAppPin] = []
  var limit = 4
  var error: String?
  var busy = false
  var replacing: (appId: String, title: String)?
  init(client: APIClient) { self.client = client }
  func pin(for appId: String) -> NativeAppPin? {
    pins.first { $0.appId == appId || $0.id == appId }
  }
  func load() async {
    do {
      apply(try await client.fetch("api/app-pins"))
    } catch {
      if !Task.isCancelled { Log.background.failure("Loading pinned apps", error) }
    }
  }
  func toggle(appId: String, title: String) async {
    if let pin = pin(for: appId) {
      await perform("Couldn't unpin that app.") {
        try await self.client.fetch("api/app-pins/\(pin.id.apiComponent)", method: "DELETE")
      }
    } else {
      await pin(appId: appId, title: title)
    }
  }
  func replace(_ pin: NativeAppPin) async {
    guard let target = replacing else { return }
    replacing = nil
    await perform("Couldn't replace that pin.") {
      try await self.client.fetch("api/app-pins/\(pin.id.apiComponent)", method: "DELETE")
    }
    if error == nil { await self.pin(appId: target.appId, title: target.title) }
  }
  func move(_ pin: NativeAppPin, by offset: Int) async {
    var order = pins.map(\.id)
    guard let at = order.firstIndex(of: pin.id), order.indices.contains(at + offset) else { return }
    order.swapAt(at, at + offset)
    await perform("Couldn't reorder your pins.") {
      try await self.client.fetch("api/app-pins", body: ["order": order], method: "PUT")
    }
  }
  private func pin(appId: String, title: String) async {
    await perform("Couldn't pin that app.") {
      let result: NativeAppPinList = try await self.client.fetch(
        "api/app-pins/\(appId.apiComponent)", method: "PUT", accepting: [409])
      if result.error == "pin_limit" {
        self.replacing = (appId, title)
      } else if let message = result.message ?? result.error {
        throw QMError.message(message)
      }
      return result
    }
  }
  private func perform(_ fallback: String, _ work: () async throws -> NativeAppPinList) async {
    guard !busy else { return }
    busy = true
    defer { busy = false }
    do {
      apply(try await work())
    } catch {
      self.error = "\(fallback) \(error.localizedDescription)"
    }
  }
  private func apply(_ list: NativeAppPinList) {
    limit = list.limit
    pins = list.pins
    if list.error == nil { error = nil }
  }
}

extension View {
  func appPinReplacement(_ model: AppPinsModel) -> some View {
    confirmationDialog(
      "Replace a pin with \(model.replacing?.title ?? "")?",
      isPresented: Binding(
        get: { model.replacing != nil }, set: { if !$0 { model.replacing = nil } }),
      titleVisibility: .visible
    ) {
      ForEach(model.pins) { pin in
        Button("Replace \(pin.title)") { Task { await model.replace(pin) } }
      }
    } message: {
      Text("You can pin \(model.limit) apps. Choose one to replace.")
    }
  }
}

struct NativePinnedApps: View {
  let model: AppPinsModel
  @Environment(\.openURL) private var openURL
  @State private var reason: String?
  var body: some View {
    if !model.pins.isEmpty {
      Section {
        ForEach(model.pins) { pin in
          Button {
            if let unavailable = pin.unavailableReason {
              reason = unavailable
            } else if let url = pin.app?.url(base: model.client.baseURL) {
              openURL(url)
            } else {
              reason = "\(pin.title) is still being set up. Try again in a moment."
            }
          } label: {
            NativeWorkspaceTile(title: pin.title, icon: pin.icon)
              .opacity(pin.unavailableReason == nil ? 1 : 0.5)
          }
          .buttonStyle(.plain)
          .contextMenu {
            if pin.id != model.pins.first?.id {
              Button("Move earlier", systemImage: "arrow.left") {
                Task { await model.move(pin, by: -1) }
              }
            }
            if pin.id != model.pins.last?.id {
              Button("Move later", systemImage: "arrow.right") {
                Task { await model.move(pin, by: 1) }
              }
            }
            Button("Unpin", systemImage: "pin.slash", role: .destructive) {
              Task { await model.toggle(appId: pin.appId ?? pin.id, title: pin.title) }
            }
          }
        }
      } header: {
        NativeWorkspaceSectionHeader(title: "Pinned")
      } footer: {
        if let error = model.error { Text(error).font(.caption).foregroundStyle(.red) }
      }
      .alert(
        "Can't open this app",
        isPresented: Binding(get: { reason != nil }, set: { if !$0 { reason = nil } })
      ) {
        Button("OK", role: .cancel) {}
      } message: {
        Text(reason ?? "")
      }
    }
  }
}
