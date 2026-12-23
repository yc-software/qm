import SwiftUI
import XCTest

@testable import QM

@MainActor
func eventually(
  _ message: @autoclosure () -> String = "The expected state was never reached",
  _ condition: () -> Bool
) async throws {
  let deadline = ContinuousClock.now + .seconds(8)
  while !condition() {
    guard ContinuousClock.now < deadline else { throw QMError.message(message()) }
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

func enableAccessibilityElements() {
  if let handle = dlopen("/usr/lib/libAccessibility.dylib", RTLD_NOW),
    let symbol = dlsym(handle, "_AXSSetAutomationEnabled")
  {
    typealias Enable = @convention(c) (Int32) -> Void
    unsafeBitCast(symbol, to: Enable.self)(1)
  }
}

@MainActor
func accessibleElements(in root: NSObject) -> [NSObject] {
  let children =
    (root.accessibilityElements as? [NSObject] ?? []) + ((root as? UIView)?.subviews ?? [])
  return [root] + children.flatMap(accessibleElements)
}

extension XCTestCase {
  @MainActor @discardableResult
  func capture(_ view: UIView, named name: String) -> UIImage {
    view.layoutIfNeeded()
    let image = UIGraphicsImageRenderer(bounds: view.bounds).image { _ in
      view.drawHierarchy(in: view.bounds, afterScreenUpdates: true)
    }
    let attachment = XCTAttachment(image: image)
    attachment.name = name
    attachment.lifetime = .keepAlways
    add(attachment)
    return image
  }
}
