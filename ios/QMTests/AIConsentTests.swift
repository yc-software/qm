import SwiftUI
import XCTest

@testable import QM

@MainActor
final class AIConsentTests: XCTestCase {
  private let both = AudioRecipients(dictation: ["OpenAI", "ElevenLabs"], live: ["OpenAI"])
  private let scribeOnly = AudioRecipients(dictation: ["ElevenLabs"], live: [])

  func testTheDisclosureNamesExactlyWhoHearsYouInThisWorkspace() throws {
    let talk =
      "in Talk to QM, your audio goes from this device to OpenAI, which transcribes it and speaks replies."
    XCTAssertEqual(
      AudioRecipients.standard.disclosure,
      "\(talk) Dictation audio is sent through your workspace to OpenAI for transcription when you finish recording; canceling sends nothing."
    )
    XCTAssertEqual(
      both.disclosure,
      "\(talk) Dictation audio is sent through your workspace to OpenAI or ElevenLabs for transcription when you finish recording; canceling sends nothing. You choose which in Settings > Voice models."
    )
    XCTAssertEqual(
      scribeOnly.disclosure,
      "dictation audio is sent through your workspace to ElevenLabs for transcription when you finish recording; canceling sends nothing."
    )
    XCTAssertNil(AudioRecipients(dictation: [], live: []).disclosure)

    func me(_ json: String) throws -> AudioRecipients {
      try JSONDecoder().decode(Identity.self, from: Data(json.utf8)).recipients
    }
    XCTAssertEqual(try me(#"{"user":"alice"}"#), .standard)
    XCTAssertEqual(
      try me(#"{"user":"alice","audioRecipients":{"dictation":["ElevenLabs"],"live":[]}}"#),
      scribeOnly)
  }

  func testAnAgreementCoversOnlyTheRecipientsItNamed() throws {
    let workspace = try XCTUnwrap(URL(string: "https://acme.example:8443"))
    let silent = AudioRecipients(dictation: [], live: [])
    func saved(_ agreed: AudioRecipients) -> AIConsent {
      var consent = AIConsent()
      consent[workspace, agreed] = true
      return AIConsent(rawValue: consent.rawValue)
    }
    for (agreed, covered, uncovered) in [
      (AudioRecipients.standard, [silent], [both, scribeOnly]),
      (both, [.standard, scribeOnly, silent], []),
      (scribeOnly, [silent], [.standard, both]),
      (silent, [], [.standard, both, scribeOnly]),
    ] {
      let consent = saved(agreed)
      XCTAssertEqual(consent.agreement(in: workspace), agreed)
      for recipients in covered + [agreed] { XCTAssertTrue(consent[workspace, recipients]) }
      for recipients in uncovered { XCTAssertFalse(consent[workspace, recipients]) }
    }
    XCTAssertEqual(both.added(to: .standard), ["ElevenLabs"])
    XCTAssertEqual(saved(.standard).rawValue, "https://acme.example:8443")
  }

  func testANewRecipientIsAskedAboutBeforeAnyRecordingReachesIt() async throws {
    let server = NativeRouteProtocol.Server()
    server.reply("GET /me", #"{"user":"alice"}"#)
    server.reply("GET /api/sessions", #"{"sessions":[]}"#)
    server.reply("GET /api/contexts", #"{"contexts":[]}"#)
    server.reply("POST /api/dictation", #"{"text":"Hello"}"#)
    let model = AppModel(
      defaults: UserDefaults(suiteName: UUID().uuidString)!,
      configuredURL: "https://\(server.host)", configuration: server.configuration)
    let client = try XCTUnwrap(model.client)
    try client.saveSession("test")
    UserDefaults.standard.set(client.baseURL.absoluteString, forKey: AIConsent.key)
    defer {
      model.signOut()
      UserDefaults.standard.removeObject(forKey: AIConsent.key)
    }
    let recording = FileManager.default.temporaryDirectory.appendingPathComponent(
      "\(UUID().uuidString).m4a")
    try Data("audio".utf8).write(to: recording)
    defer { try? FileManager.default.removeItem(at: recording) }
    func recipients() -> String? {
      server.calls(to: "POST /api/dictation").last?.parameters["recipients"]
    }

    enableAccessibilityElements()
    await model.load()
    let root = UIHostingController(rootView: RootView(model: model))
    try await hosting(root) { window in
      _ = try await client.transcribe(file: recording)
      XCTAssertEqual(recipients(), "OpenAI")
      XCTAssertFalse(accessibilityText(window).contains("Sharing data with AI"))

      server.reply(
        "GET /me",
        #"{"user":"alice","audioRecipients":{"dictation":["OpenAI","ElevenLabs"],"live":["OpenAI"]}}"#
      )
      server.reply(
        "POST /api/dictation", status: 409,
        #"{"error":"recipient_not_agreed","message":"This would send your audio to ElevenLabs."}"#)
      do {
        _ = try await client.transcribe(file: recording)
        XCTFail("The workspace must refuse a recording for a provider nobody agreed to")
      } catch {
        XCTAssertEqual(
          error.localizedDescription, "This would send your audio to ElevenLabs.")
      }
      try await eventually("\(accessibilityText(window))") {
        let shown = accessibilityText(window)
        return shown.contains("New: your voice can now also go to ElevenLabs.")
          && shown.contains("to OpenAI or ElevenLabs for transcription")
      }
      capture(window, named: "consent-asked-again")

      let agree = try XCTUnwrap(
        accessibleElements(in: window).first { $0.accessibilityLabel == "Agree" })
      XCTAssertTrue(agree.accessibilityActivate())
      try await eventually { !accessibilityText(window).contains("Sharing data with AI") }
      _ = try? await client.transcribe(file: recording)
      XCTAssertEqual(recipients(), "OpenAI,ElevenLabs")
    }
  }

  private func accessibilityText(_ window: UIWindow) -> String {
    accessibleElements(in: window).compactMap(\.accessibilityLabel).joined(separator: "\n")
  }
}
