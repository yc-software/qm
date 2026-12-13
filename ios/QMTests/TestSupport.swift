import SwiftUI
import XCTest

@MainActor
func eventually(
  _ message: @autoclosure () -> String = "The expected state was never reached",
  file: StaticString = #filePath, line: UInt = #line, _ condition: () -> Bool
) async throws {
  let deadline = ContinuousClock.now + .seconds(8)
  while !condition() {
    guard ContinuousClock.now < deadline else {
      return XCTFail(message(), file: file, line: line)
    }
    try await Task.sleep(for: .milliseconds(10))
  }
}

@MainActor
func hosting(
  _ controller: UIViewController, _ action: (UIWindow) async throws -> Void
) async throws {
  try await eventually { !UIApplication.shared.connectedScenes.isEmpty }
  let scene = try XCTUnwrap(
    UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
  let previous = scene.keyWindow
  let window = UIWindow(windowScene: scene)
  window.overrideUserInterfaceStyle = .light
  window.rootViewController = controller
  window.makeKeyAndVisible()
  defer {
    window.isHidden = true
    window.rootViewController = nil
    previous?.makeKey()
  }
  controller.view.layoutIfNeeded()
  try await action(window)
}
