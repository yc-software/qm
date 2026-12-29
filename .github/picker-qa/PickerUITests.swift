import XCTest

final class PickerUITests: XCTestCase {
  @MainActor
  func testLivePicker() throws {
    continueAfterFailure = false
    let app = XCUIApplication()
    let environment = ProcessInfo.processInfo.environment
    let fixture = try XCTUnwrap(environment["PICKER_FIXTURE"] ?? environment["TEST_RUNNER_PICKER_FIXTURE"])
    app.launchEnvironment["PICKER_FIXTURE"] = fixture
    app.launch()
    let picker = app.buttons["picker"]
    let add = app.buttons["Add a model"].firstMatch
    let close = app.buttons["Close"].firstMatch
    let rows = app.buttons.matching(NSPredicate(format: "identifier != %@", "picker"))
    let sonnet = rows.matching(NSPredicate(format: "label CONTAINS %@", "Sonnet 5")).firstMatch
    let fresh = rows.matching(NSPredicate(format: "label CONTAINS %@", "Opus 5.6")).firstMatch
    let old = rows.matching(NSPredicate(format: "label CONTAINS %@", "Opus 5.5")).firstMatch
    XCTAssertTrue(picker.waitForExistence(timeout: 15))
    XCTAssertEqual(picker.label, "Pick: Opus 5.5")
    picker.tap()
    XCTAssertTrue(add.waitForExistence(timeout: 6))
    add.tap()
    XCTAssertTrue(sonnet.waitForExistence(timeout: 5))
    XCTAssertFalse(fresh.exists)
    print("QA: first open offers Sonnet 5 but not Opus 5.6")
    app.navigationBars["Add a model"].buttons.firstMatch.tap()
    XCTAssertTrue(close.waitForExistence(timeout: 4))
    close.tap()
    XCTAssertTrue(picker.waitForExistence(timeout: 5))
    let start = Date()
    picker.tap()
    XCTAssertTrue(add.waitForExistence(timeout: 5))
    add.tap()
    XCTAssertTrue(sonnet.waitForExistence(timeout: 5))
    XCTAssertFalse(fresh.exists)
    sonnet.tap()
    XCTAssertTrue(add.waitForExistence(timeout: 5))
    XCTAssertTrue(sonnet.waitForExistence(timeout: 4))
    print("QA: tapped cached Sonnet 5 and added it to presets in \(Date().timeIntervalSince(start))s")
    add.tap()
    XCTAssertTrue(app.navigationBars["Add a model"].waitForExistence(timeout: 4))
    XCTAssertFalse(fresh.exists)
    XCTAssertLessThan(Date().timeIntervalSince(start), 17)
    XCTAssertTrue(fresh.waitForExistence(timeout: 30))
    print("QA: Opus 5.6 appeared without leaving Add a model after \(Date().timeIntervalSince(start))s")
    fresh.tap()
    XCTAssertTrue(close.waitForExistence(timeout: 6))
    close.tap()
    XCTAssertTrue(picker.waitForExistence(timeout: 6))
    XCTAssertEqual(picker.label, "Pick: Opus 5.6")
    print("QA: selected Opus 5.6 in the original chat")
    picker.tap()
    XCTAssertTrue(sonnet.waitForExistence(timeout: 5))
    XCTAssertTrue(old.waitForExistence(timeout: 4))
    sonnet.tap()
    close.tap()
    XCTAssertTrue(picker.waitForExistence(timeout: 6))
    XCTAssertEqual(picker.label, "Pick: Sonnet 5")
    print("QA: selected cached Sonnet 5 after a 503 on third open")
    XCTAssertTrue(app.staticTexts["3 models, auto default"].exists)
    app.buttons["Reload chat"].tap()
    XCTAssertTrue(app.buttons["Reading"].waitForExistence(timeout: 3))
    picker.tap()
    XCTAssertTrue(add.waitForExistence(timeout: 5))
    XCTAssertTrue(sonnet.waitForExistence(timeout: 5))
    XCTAssertTrue(sonnet.isHittable)
    print("QA: tapping Sonnet preset inside the presented sheet")
    sonnet.tap()
    let bar = app.navigationBars["Sonnet 5"]
    XCTAssertTrue(bar.waitForExistence(timeout: 4))
    let high = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "High")).firstMatch
    let highDefault = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@ AND label CONTAINS %@", "High", "Default")).firstMatch
    XCTAssertTrue(high.waitForExistence(timeout: 3))
    XCTAssertFalse(highDefault.exists)
    print("QA: opened cached Sonnet 5 effort screen before the newer response")
    XCTAssertTrue(highDefault.waitForExistence(timeout: 20))
    print("QA: High gained the Default label without leaving the effort screen")
    bar.buttons.firstMatch.tap()
    XCTAssertTrue(close.waitForExistence(timeout: 5))
    close.tap()
    XCTAssertTrue(app.buttons["Completed"].waitForExistence(timeout: 12))
    XCTAssertTrue(app.staticTexts["4 models, high default"].waitForExistence(timeout: 3))
    XCTAssertEqual(picker.label, "Pick: Sonnet 5")
    print("QA: late three-model chat result did not overwrite four-model picker result or high default")
  }
}
