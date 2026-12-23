import SwiftUI
import XCTest

@testable import QM

@MainActor
final class ShellNavTests: XCTestCase {
  private struct Marker: UIViewRepresentable {
    let view: UIView
    func makeUIView(context: Context) -> UIView { view }
    func updateUIView(_ uiView: UIView, context: Context) {}
  }

  func testPagesEndAboveTheBottomNav() async throws {
    let page = UIView()
    let stack = NavigationStack { Marker(view: page) }
      .modifier(NavRoom()).environment(\.shellNavHeight, ShellNav.height)
    try await hosting(UIHostingController(rootView: stack)) { window in
      window.layoutIfNeeded()
      XCTAssertEqual(
        page.convert(page.bounds, to: window).maxY,
        window.bounds.height - window.safeAreaInsets.bottom - ShellNav.height, accuracy: 1)
    }
  }
}
