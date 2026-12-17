import XCTest

@testable import QM

final class RuntimeControlsTests: XCTestCase {
  private func configuration() throws -> RuntimeConfiguration {
    try JSONDecoder().decode(
      RuntimeConfiguration.self,
      from: Data(
        #"{"scopeId":"personal:alice","models":["dynamic","plain","claude","dynamic-ultrafast"],"modelCatalog":{"dynamic":{"id":"dynamic","label":"New server model","provider":"openai","reasoning":true,"efforts":[{"value":"auto","label":"Default"},{"value":"max","label":"Max"}],"nearestEffort":{"auto":"auto","max":"max"},"releaseOrder":1,"latest":true},"plain":{"id":"plain","label":"Plain","efforts":[{"value":"auto","label":"Default"},{"value":"low","label":"Low"}],"nearestEffort":{"auto":"auto","low":"low","xhigh":"low"},"releaseOrder":0,"latest":false},"claude":{"id":"claude","label":"Claude","provider":"anthropic","efforts":[{"value":"auto","label":"Default"},{"value":"adaptive","label":"Auto"},{"value":"low","label":"Low"},{"value":"high","label":"High"}],"nearestEffort":{"low":"low","high":"high","max":"high"},"defaultEffort":"low","releaseOrder":2,"latest":true},"dynamic-ultrafast":{"id":"dynamic-ultrafast","label":"Dynamic Ultrafast","efforts":[{"value":"auto","label":"Default"}],"ultrafastOf":"dynamic","ultrafastCost":"6× cost"}},"orgDefault":{"modelId":"dynamic","revision":3},"scopeOverride":null,"effective":{"modelId":"dynamic","effortLevel":"max","fastMode":true},"upgradeAvailable":false,"fastModeModelIds":["dynamic"]}"#
          .utf8))
  }

  func testModelsAndLabelsComeFromTheServer() throws {
    let config = try configuration()
    XCTAssertEqual(config.models, ["dynamic", "plain", "claude", "dynamic-ultrafast"])
    XCTAssertEqual(config.modelCatalog["dynamic"]?.label, "New server model")
  }

  func testEffortLabelsAndCatalogOrderComeFromTheServer() throws {
    let config = try configuration()
    XCTAssertEqual(
      config.efforts(model: "claude").map(\.label), ["Default", "Auto", "Low", "High"])
    XCTAssertEqual(config.effortLabel("adaptive", model: "claude"), "Auto")
    let ordered = ModelBrand.newestFirst(["plain", "claude", "dynamic"], config)
    XCTAssertEqual(ordered.ids, ["dynamic", "claude", "plain"])
    XCTAssertEqual(ordered.latest, 2)
  }

  func testUnpickedEffortUsesTheModelDefault() throws {
    let config = try configuration()
    let draft = RuntimeDraft(
      RuntimeSelection(modelId: "claude", effortLevel: nil, fastMode: nil), config)
    XCTAssertEqual(draft.effort, "low")
  }

  func testSwitchingModelKeepsTheNearestEffortAndDropsFastMode() throws {
    let config = try configuration()
    var draft = RuntimeDraft(config.effective, config)
    XCTAssertEqual(draft.effort, "max")
    XCTAssertTrue(draft.fast)
    draft.model = "claude"
    draft.normalize(using: config)
    XCTAssertEqual(draft.effort, "high")
    XCTAssertFalse(draft.fast)
    draft.effort = "xhigh"
    draft.model = "plain"
    draft.normalize(using: config)
    XCTAssertEqual(draft.effort, "low")
  }

  func testFastFromAnUltrafastModelSwitchesToItsBase() throws {
    let config = try configuration()
    var draft = RuntimeDraft(
      RuntimeSelection(modelId: "dynamic-ultrafast", effortLevel: nil, fastMode: nil), config)
    draft.toggleFast(using: config)
    XCTAssertEqual([draft.model, draft.effort], ["dynamic", "auto"])
    XCTAssertTrue(draft.fast)
  }

  func testUltrafastSwitchesBetweenTheVariantAndItsBase() throws {
    let config = try configuration()
    XCTAssertEqual(config.ultrafastChoice("dynamic"), "dynamic-ultrafast")
    XCTAssertEqual(config.ultrafastChoice("dynamic-ultrafast"), "dynamic")
    XCTAssertNil(config.ultrafastChoice("plain"))
    XCTAssertEqual(config.ultrafastCost("dynamic-ultrafast"), "6× cost")
  }

  func testSavedSelectionCarriesScopeAndExplicitFalseFastMode() throws {
    let config = try configuration()
    var draft = RuntimeDraft(config.effective, config)
    draft.fast = false
    let body = draft.body(scopeID: "channel:team")
    XCTAssertEqual(body["scopeId"] as? String, "channel:team")
    XCTAssertEqual(body["modelId"] as? String, "dynamic")
    XCTAssertEqual(body["fastMode"] as? Bool, false)
    XCTAssertEqual(body["effortLevel"] as? String, "max")
    XCTAssertNil(body["harnessId"])
  }

  func testConversationSelectionUsesTurnOptionsWithoutScopeMutation() {
    let selected = RuntimeSelection(modelId: "chosen", effortLevel: "high", fastMode: false)
    XCTAssertEqual(selected.turnOptions["model"] as? String, "chosen")
    XCTAssertNil(selected.turnOptions["harness"])
    XCTAssertEqual(selected.turnOptions["thinkingLevel"] as? String, "high")
    XCTAssertEqual(selected.turnOptions["fastMode"] as? Bool, false)
    XCTAssertNil(selected.turnOptions["scopeId"])
  }

  func testSkillCompletionOnlyReplacesTheTrailingSlashToken() {
    XCTAssertEqual(NativeSkillCompletion.query(in: "/"), "")
    XCTAssertEqual(NativeSkillCompletion.query(in: "Please use /summ"), "summ")
    XCTAssertEqual(NativeSkillCompletion.query(in: "Next line\n/check-it"), "check-it")
    XCTAssertNil(NativeSkillCompletion.query(in: "https://example.com/path"))
    XCTAssertNil(NativeSkillCompletion.query(in: "/skill already chosen"))
    XCTAssertNil(NativeSkillCompletion.query(in: "path/to/file"))
    XCTAssertEqual(
      NativeSkillCompletion.inserting("summarize", into: "Please use /summ"),
      "Please use /summarize ")
    XCTAssertEqual(
      NativeSkillCompletion.inserting("check", into: "Draft stays intact"),
      "/check Draft stays intact")
  }

  @MainActor func testEveryServerEffortLevelHasItsOwnExplanation() {
    let fallback = ModelEffortView.explanation("not-a-level")
    // The server's THINKING_LEVELS.
    for level in [
      "auto", "default", "adaptive", "low", "medium", "high", "xhigh", "max", "ultracode",
    ] {
      XCTAssertNotEqual(ModelEffortView.explanation(level), fallback, level)
    }
  }
}
