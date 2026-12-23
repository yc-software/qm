import SwiftUI
import XCTest

@testable import QM

final class NativeApprovalCardTests: XCTestCase {
  private func approvals(_ json: String) throws -> [Approval] {
    try JSONDecoder().decode([Approval].self, from: Data(json.utf8))
  }

  private func own() throws -> [Approval] {
    try approvals(
      #"[{"requestId":"own","sessionId":"root","command":"curl -sS https://api.example.com","matched":"rm","reason":"requires approval","summary":"Deploy main","grantCovers":"curl to api.example.com","grantCaution":"Runs outside the sandbox."}]"#
    )
  }

  private func child() throws -> [Approval] {
    try approvals(
      #"[{"requestId":"child","sessionId":"agent","command":"npm install left-pad","summary":"Install a package","blocksInput":false,"grantModes":{"session":false,"always":false},"subagent":"Check ferry times"}]"#
    )
  }

  private func tool() throws -> [Approval] {
    try approvals(
      ##"[{"requestId":"tool","sessionId":"root","command":"slack_send_message","purpose":"Tell the team","call":{"tool":"catalog","input":{"operation":"invoke","tool":"slack_send_message","arguments":{"channel":"#deploys","text":"Deploy of main finished at 4:02pm. No errors in the first ten minutes; still watching.","urgent":false,"cc":["a","b"],"blocks":[{"type":"section"}],"thread":"","meta":{"team":"T1","nested":{}}}}}}]"##
    )
  }

  func testEyebrowNamesASubagentOnlyWhenEveryCallIsItsOwn() throws {
    let chat = try own()
    let agent = try child()
    XCTAssertTrue(Approval.eyebrow(chat) == (nil, "Needs your approval"))
    XCTAssertTrue(Approval.eyebrow(agent) == ("Check ferry times", "needs your approval"))
    XCTAssertTrue(
      Approval.eyebrow(agent + agent)
        == ("Check ferry times", "needs your approval for 2 calls"))
    XCTAssertTrue(Approval.eyebrow(chat + agent) == (nil, "2 calls need your approval"))
  }

  func testHeadingPrefersPurposeThenSummaryThenTheToolsWords() throws {
    let bare = try approvals(
      #"[{"requestId":"a","command":"ls"},{"requestId":"b","command":"deploy_app","summary":"deploy_app","call":{"tool":"deploy_app","input":{"name":"site"}}}]"#
    )
    XCTAssertEqual(try own()[0].heading, "Deploy main")
    XCTAssertEqual(try tool()[0].heading, "Tell the team")
    XCTAssertEqual(bare.map(\.heading), ["Run a command", "Deploy app"])
    XCTAssertEqual(try own()[0].notes, ["Matched rm", "Requires approval."])
  }

  func testAStrictApprovalNamesTheToolAndListsItsInput() throws {
    let strict = try approvals(
      #"[{"requestId":"a","command":"cron list","summary":"{\"action\":\"list\",\"limit\":25}","strictToolGrant":{"tool":"cron:list","proposedInput":{"action":"list","limit":25}}},{"requestId":"b","command":"cron list","summary":"{\"action\"","strictToolGrant":{"tool":"cron"}}]"#
    )
    XCTAssertEqual(strict.map(\.heading), ["Cron list", "Cron list"])
    let arguments = Approval.Arguments(try XCTUnwrap(strict[0].toolCall).arguments)
    XCTAssertEqual(arguments.fields.map(\.label), ["action", "limit"])
    XCTAssertEqual(arguments.fields.map(\.text), ["list", "25"])
    XCTAssertNil(strict[1].toolCall)
  }

  func testToolArgumentsListEveryFieldAndNameWhatWasSentEmpty() throws {
    let call = try XCTUnwrap(try tool()[0].toolCall)
    XCTAssertEqual(call.line, "catalog / slack_send_message")
    let arguments = Approval.Arguments(call.arguments)
    XCTAssertEqual(
      arguments.fields.map(\.label), ["cc", "channel", "meta › team", "urgent", "blocks", "text"])
    XCTAssertEqual(arguments.fields.map(\.block), [false, false, false, false, true, true])
    XCTAssertEqual(arguments.fields.prefix(4).map(\.text), ["a, b", "#deploys", "T1", "false"])
    XCTAssertEqual(arguments.empty, ["meta › nested", "thread"])
    XCTAssertTrue(arguments.preview.hasPrefix("Deploy of main finished"))
  }

  func testWiderGrantsAreOfferedOnlyWhenEveryCallSharesOneAllowedUnit() throws {
    let chat = try own()
    let agent = try child()
    let credential = try approvals(
      #"[{"requestId":"keychain:ask","command":"github","grantModes":{"session":false,"always":true},"blocksInput":false}]"#
    )
    XCTAssertEqual(Approval.offeredScopes(chat), ["once", "session", "always"])
    XCTAssertEqual(Approval.offeredScopes(chat + chat), ["once", "session", "always"])
    XCTAssertEqual(Approval.offeredScopes(agent), ["once"])
    XCTAssertEqual(Approval.offeredScopes(chat + agent), ["once"])
    XCTAssertEqual(Approval.offeredScopes(credential), ["once", "always"])
    XCTAssertTrue(chat[0].grantNote("once", count: 1) == (nil, "Only this exact request."))
    XCTAssertTrue(
      chat[0].grantNote("session", count: 1)
        == ("curl to api.example.com", "won’t ask again in this session."))
    XCTAssertTrue(
      chat[0].grantNote("always", count: 1)
        == (
          "curl to api.example.com",
          "won’t ask again in any session. Runs outside the sandbox. Revoke in Settings on the web."
        ))
    XCTAssertTrue(
      credential[0].grantNote("always", count: 1)
        == (nil, "Stays available here until you revoke it in Keychain."))
  }

  func testApproveLabelSaysHowManyAndForHowLong() {
    XCTAssertEqual(Approval.approveLabel(1, scope: "once"), "Approve")
    XCTAssertEqual(Approval.approveLabel(3, scope: "once", short: true), "Approve all 3")
    XCTAssertEqual(Approval.approveLabel(1, scope: "session"), "Approve for this session")
    XCTAssertEqual(Approval.approveLabel(2, scope: "always"), "Always approve all 2")
    XCTAssertEqual(Approval.approveLabel(2, scope: "session", short: true), "Approve session")
    XCTAssertEqual(Approval.approveLabel(2, scope: "always", short: true), "Always approve")
  }

  func testSeveralCallsBecomeRowsThatNameTheirSubagentWhenAskersDiffer() throws {
    let mixed = Approval.Batch(try own() + child() + tool())
    XCTAssertTrue(mixed.titled)
    XCTAssertNil(mixed.common)
    XCTAssertEqual(mixed.rows.map(\.asker), [nil, "Check ferry times", nil])
    XCTAssertEqual(mixed.rows.map(\.tool), [nil, nil, "slack_send_message"])
    XCTAssertEqual(mixed.rows[0].preview, "curl -sS https://api.example.com")
    let alike = Approval.Batch(
      try approvals(
        #"[{"requestId":"a","command":"ls a","purpose":"List"},{"requestId":"b","command":"ls b","purpose":"List"}]"#
      ))
    XCTAssertFalse(alike.titled)
    XCTAssertEqual(alike.common, "List")
  }

  func testReceiptSaysWhatWasDecidedAndForHowLong() throws {
    let session = NativeApprovalReceipt(try own(), approved: true, scope: "session")
    XCTAssertEqual(session.verdict, "Approved for this session")
    XCTAssertEqual(session.text, "Deploy main")
    let declined = NativeApprovalReceipt(try own() + child(), approved: false, scope: "once")
    XCTAssertEqual(declined.verdict, "Declined")
    XCTAssertEqual(declined.text, "2 calls")
  }

  @MainActor func testATapAimedAtTheButtonBeforeCannotDecideSomethingUnseen() async throws {
    enableAccessibilityElements()
    var decided: [String] = []
    func button(_ target: String) -> some View {
      NativeSteadyButton(target: target) {
        decided.append(target)
      } label: {
        Text("Approve")
      }
    }
    let controller = UIHostingController(rootView: button("first"))
    try await hosting(controller) { window in
      @MainActor func tap() {
        accessibleElements(in: window).first { $0.accessibilityLabel == "Approve" }?
          .accessibilityActivate()
      }
      tap()
      XCTAssertEqual(decided, [])
      try await Task.sleep(for: .milliseconds(900))
      tap()
      XCTAssertEqual(decided, ["first"])
      controller.rootView = button("second")
      controller.view.layoutIfNeeded()
      tap()
      XCTAssertEqual(decided, ["first"])
      try await Task.sleep(for: .milliseconds(900))
      tap()
      XCTAssertEqual(decided, ["first", "second"])
    }
  }
}
