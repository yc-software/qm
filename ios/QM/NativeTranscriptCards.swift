import SwiftUI

struct NativeTranscriptCards: View {
  let message: ChatMessage
  let client: APIClient

  var body: some View {
    ForEach(message.connections, id: \.url) { link in
      if let url = URL(string: link.url) {
        card(service: link.service, name: link.title, detail: "Authorize access") {
          Link("Connect", destination: url).primaryConnectionAction()
        }
      }
    }
    ForEach(message.setups, id: \.callId) { setup in
      switch setup.kind {
      case "apps":
        card(
          service: setup.toolkit,
          name: setup.toolkit.isEmpty ? "Connect an app" : "Connect \(setup.toolkit)",
          detail: "Authorize access"
        ) {
          NavigationLink("Connect") { NativeConnectedApps(client: client, query: setup.toolkit) }
            .primaryConnectionAction()
        }
      case "link_slack":
        card(service: "slack", name: "Link your Slack account", detail: "Authorize access") {
          NavigationLink("Connect") { NativeSlackAccountView(client: client) }
            .primaryConnectionAction()
        }
      default:
        card(service: "slack", name: "Add QM to Slack", detail: "Opens in your browser") {
          Link(
            "Add to Slack",
            destination: client.url(
              "settings/slack-settings", query: [.init(name: "slack", value: "setup")])
          )
          .primaryConnectionAction()
        }
      }
    }
    if message.modelBudget == true {
      card(service: "", name: "Connect your own AI account", detail: "Keep running on your plan") {
        NavigationLink("Connect") { NativeModelAccountsView(client: client) }
          .primaryConnectionAction()
      }
    }
  }

  private func card<Actions: View>(
    service: String, name: String, detail: String, @ViewBuilder actions: () -> Actions
  ) -> some View {
    NativeConnectionRow(service: service, name: name, detail: detail, actions: actions)
      .padding()
      .background(QMTheme.surface, in: RoundedRectangle(cornerRadius: 12))
  }
}
