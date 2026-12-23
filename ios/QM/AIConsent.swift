import SwiftUI

struct AudioRecipients: Codable, Hashable {
  static let standard = Self(dictation: ["OpenAI"], live: ["OpenAI"])
  var dictation: [String]
  var live: [String]

  func added(to agreed: Self) -> [String] {
    Set(dictation).subtracting(agreed.dictation)
      .union(Set(live).subtracting(agreed.live)).sorted()
  }

  var disclosure: String? {
    var sentences: [String] = []
    if !live.isEmpty {
      sentences.append(
        "in Talk to QM, your audio goes from this device to \(Self.either(live)), which transcribes it and speaks replies."
      )
    }
    if !dictation.isEmpty {
      sentences.append(
        "\(live.isEmpty ? "dictation" : "Dictation") audio is sent through your workspace to \(Self.either(dictation)) for transcription when you finish recording; canceling sends nothing."
      )
    }
    if dictation.count > 1 { sentences.append("You choose which in Settings > Voice models.") }
    return sentences.isEmpty ? nil : sentences.joined(separator: " ")
  }

  static func either(_ names: [String]) -> String {
    names.formatted(.list(type: .or).locale(Locale(identifier: "en_US")))
  }
}

struct AIConsent: RawRepresentable, Equatable {
  static let key = "aiDataSharingWorkspaceAudioV2"
  static let policyURL = URL(
    string: "https://github.com/yc-software/qm/blob/main/ios/PRIVACY.md#ai-providers")!

  private var agreements: [String: AudioRecipients] = [:]

  init() {}

  init(rawValue: String) {
    for line in rawValue.split(separator: "\n") {
      guard var agreement = URLComponents(string: String(line)) else { continue }
      let named = agreement.queryItems
      agreement.queryItems = nil
      guard let workspace = agreement.string else { continue }
      func recipients(_ use: String) -> [String] {
        (named ?? []).filter { $0.name == use }.compactMap(\.value)
      }
      agreements[workspace] =
        named == nil
        ? .standard : AudioRecipients(dictation: recipients("dictation"), live: recipients("live"))
    }
  }

  var rawValue: String {
    agreements.map { workspace, recipients in
      guard recipients != .standard, var agreement = URLComponents(string: workspace) else {
        return workspace
      }
      agreement.queryItems =
        recipients.dictation.map { URLQueryItem(name: "dictation", value: $0) }
        + recipients.live.map { URLQueryItem(name: "live", value: $0) }
      return agreement.string ?? workspace
    }.sorted().joined(separator: "\n")
  }

  func agreement(in workspace: URL) -> AudioRecipients? { agreements[workspace.absoluteString] }

  subscript(workspace: URL, recipients: AudioRecipients = .standard) -> Bool {
    get { agreement(in: workspace).map { recipients.added(to: $0).isEmpty } ?? false }
    set { agreements[workspace.absoluteString] = newValue ? recipients : nil }
  }

  static func saved(in defaults: UserDefaults) -> Self {
    Self(rawValue: defaults.string(forKey: key) ?? "")
  }
}

struct AIConsentDetails: View {
  let recipients: AudioRecipients
  var added: [String] = []
  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      if !added.isEmpty {
        Text("**New:** your voice can now also go to \(AudioRecipients.either(added)).")
      }
      Text(
        "QM answers you with AI models run by other companies. Before you use it, here is what they receive."
      )
      Label {
        Text(
          "**What is sent:** the messages you send, files and photos you attach, and content QM reads from apps you connect, such as Slack, Gmail or GitHub, while it works on your request."
        )
      } icon: {
        Image(systemName: "doc.text")
      }
      Label {
        Text(
          "**Who receives it:** your QM workspace sends it to the provider of the model you choose: Anthropic (Claude) or OpenAI (GPT), or another provider your workspace's operator has set up. The model picker shows which."
        )
      } icon: {
        Image(systemName: "building.2")
      }
      if let voice = recipients.disclosure {
        Label {
          Text("**Your voice:** \(voice)")
        } icon: {
          Image(systemName: "waveform")
        }
      }
      Label {
        Text(
          "**What for:** only to answer your requests and do the work you ask for. QM has no ads or tracking."
        )
      } icon: {
        Image(systemName: "checkmark.shield")
      }
      Link(destination: AIConsent.policyURL) {
        Text("Read the privacy policy").multilineTextAlignment(.leading)
      }
    }
    .labelStyle(AIConsentLabelStyle())
  }
}

private struct AIConsentLabelStyle: LabelStyle {
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @ScaledMetric private var iconWidth = 20.0
  func makeBody(configuration: Configuration) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      if !dynamicTypeSize.isAccessibilitySize {
        configuration.icon.frame(width: iconWidth).accessibilityHidden(true)
      }
      configuration.title
    }
  }
}

struct AIConsentScreen: View {
  @AppStorage(AIConsent.key) private var consent = AIConsent()
  @State private var declined = false
  let workspace: URL
  let recipients: AudioRecipients
  let signOut: () -> Void
  var body: some View {
    NavigationStack {
      ScrollView {
        Group {
          if declined {
            Text(
              "QM needs your agreement to share data with AI providers before you can use it in this workspace."
            )
          } else {
            AIConsentDetails(
              recipients: recipients,
              added: consent.agreement(in: workspace).map(recipients.added) ?? [])
          }
        }
        .padding(24).frame(maxWidth: 560, alignment: .leading).frame(maxWidth: .infinity)
      }
      .id(declined)
      .safeAreaInset(edge: .bottom) {
        VStack(spacing: 8) {
          Button {
            if declined { declined = false } else { consent[workspace, recipients] = true }
          } label: {
            Text(declined ? "Review" : "Agree").frame(maxWidth: .infinity)
          }
          .qmProminentButton().controlSize(.large)
          Button(role: declined ? .destructive : nil) {
            if declined { signOut() } else { declined = true }
          } label: {
            Text(declined ? "Sign out" : "Not now").frame(maxWidth: .infinity, minHeight: 44)
              .contentShape(Rectangle())
          }
        }
        .padding(.horizontal, 24).padding(.vertical, 12).frame(maxWidth: 560)
        .frame(maxWidth: .infinity).background(QMTheme.paper)
        .background(alignment: .top) {
          LinearGradient(
            colors: [QMTheme.paper.opacity(0), QMTheme.paper], startPoint: .top, endPoint: .bottom
          )
          .frame(height: 32).offset(y: -32).allowsHitTesting(false)
        }
      }
      .scrollIndicatorsFlash(onAppear: true)
      .background(QMTheme.paper)
      .navigationTitle("Sharing data with AI")
      .navigationBarTitleDisplayMode(.inline)
    }
  }
}

struct AIConsentSettings: View {
  @AppStorage(AIConsent.key) private var consent = AIConsent()
  let workspace: URL
  let recipients: AudioRecipients
  var body: some View {
    QMForm {
      Section { AIConsentDetails(recipients: recipients) }
      Section {
        Toggle(
          "Share with AI providers",
          isOn: $consent[workspace, recipients])
      } footer: {
        Text("Turning this off closes QM in this workspace until you agree again.")
      }
    }
    .navigationTitle("AI data sharing").scrollContentBackground(.hidden).background(QMTheme.paper)
  }
}
