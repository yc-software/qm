import SwiftUI

@main
struct PickerHost: App {
  @State private var model: ChatModel?
  @State private var presented = false
  @State private var failure = ""

  var body: some Scene {
    WindowGroup {
      Group {
        if let model {
          Button("Pick: \(model.runtimeLabel)") { presented = true }
            .accessibilityIdentifier("picker")
            .modelPicker(isPresented: $presented, model: model)
        } else {
          Text(failure.isEmpty ? "Loading" : failure)
        }
      }
      .tint(QMTheme.ink)
      .task {
        guard model == nil else { return }
        guard let fixture = ProcessInfo.processInfo.environment["PICKER_FIXTURE"] else {
          failure = "Missing local test session"
          return
        }
        let client = APIClient(baseURL: URL(string: "http://127.0.0.1:18570")!)
        do {
          try client.saveSession(fixture)
        } catch {
          failure = "Local test keychain unavailable"
          return
        }
        let chat = ChatModel(
          conversation: .draft(user: "alice"), client: client, user: "alice", knownSession: false)
        await chat.loadRuntime()
        model = chat
      }
    }
  }
}
