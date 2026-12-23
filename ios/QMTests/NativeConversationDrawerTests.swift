import SwiftUI
import XCTest

@testable import QM

@MainActor
final class NativeConversationDrawerTests: XCTestCase {
  @Observable final class DrawerState {
    var open = true
    var page = false
  }

  private struct Marker: UIViewRepresentable {
    let view: UIView
    func makeUIView(context: Context) -> UIView { view }
    func updateUIView(_ uiView: UIView, context: Context) {}
  }

  private struct Harness: View {
    @Bindable var state: DrawerState
    let sidebarMarker: UIView
    let detailMarker: UIView
    let model: ChatModel
    let conversations = [
      "Review the launch plan", "Prepare meeting notes", "Summarize customer feedback",
      "Check this week’s priorities", "Draft the project update", "Plan the next release",
    ]

    var body: some View {
      NativeConversationDrawer(
        isOpen: $state.open, hasSelection: true, showsSidebarPage: state.page
      ) {
        NavigationStack {
          List(conversations, id: \.self) { title in
            HStack {
              Text(title).lineLimit(1)
              Spacer()
              Image(systemName: "chevron.right").foregroundStyle(.tertiary)
            }
            .frame(minHeight: 44)
            .listRowSeparator(.hidden)
          }
          .listStyle(.plain)
          .navigationTitle("Conversations")
          .navigationBarTitleDisplayMode(.inline)
          .searchable(text: .constant(""), prompt: "Find a conversation")
        }
        .background(Marker(view: sidebarMarker))
      } detail: {
        NavigationStack {
          ChatView(model: model)
        }
        .background(Marker(view: detailMarker))
      }
      .environment(\.scenePhase, .background)
      .tint(QMTheme.ink)
    }
  }

  func testListCoversTheScreenAndKeepsChatMounted() async throws {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [ForegroundSyncProtocol.self]
    let client = APIClient(
      baseURL: URL(string: "https://drawer.example.test")!, configuration: configuration)
    let model = ChatModel(
      conversation: Conversation(
        id: "drawer", scopeId: "personal:test", threadRef: "web:test:drawer", surface: "web",
        canContinue: true, localOnly: true),
      client: client, user: "test", knownSession: false)
    model.draft = "Please review the plan"
    let state = DrawerState()
    let sidebar = UIView()
    let detail = UIView()
    try await withWindow(
      Harness(state: state, sidebarMarker: sidebar, detailMarker: detail, model: model)
    ) { window in
      let openFrame = detail.convert(detail.bounds, to: window)
      XCTAssertEqual(openFrame.minX, window.bounds.width, accuracy: 1)
      XCTAssertEqual(sidebar.bounds.width, window.bounds.width, accuracy: 1)
      capture(window, named: "Conversation list")
      state.open = false
      try await settle(window)
      XCTAssertEqual(detail.convert(detail.bounds, to: window).minX, 0, accuracy: 1)
      XCTAssertTrue(detail.window === window)
      XCTAssertEqual(model.draft, "Please review the plan")
      capture(window, named: "New conversation")
      window.frame.size.width -= 80
      try await settle(window)
      XCTAssertEqual(detail.bounds.width, window.bounds.width, accuracy: 1)
      XCTAssertEqual(sidebar.bounds.width, window.bounds.width, accuracy: 1)
      state.open = true
      state.page = true
      try await settle(window)
      XCTAssertEqual(sidebar.bounds.width, window.bounds.width, accuracy: 1)
      XCTAssertTrue(detail.window === window)
      state.page = false
      try await settle(window)
      XCTAssertEqual(
        detail.convert(detail.bounds, to: window).minX, window.bounds.width, accuracy: 1)
    }
  }

  func testClosedDrawerCoversSidebarThroughEverySafeArea() async throws {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [ForegroundSyncProtocol.self]
    let client = APIClient(
      baseURL: URL(string: "https://drawer-readonly.example.test")!, configuration: configuration)
    let model = ChatModel(
      conversation: Conversation(
        id: "readonly", scopeId: "channel:test", threadRef: "ch:test:1", surface: "slack",
        canContinue: false),
      client: client, user: "test", knownSession: true)
    let drawer = NativeConversationDrawer(isOpen: .constant(false), hasSelection: true) {
      Color.red.ignoresSafeArea()
    } detail: {
      NavigationStack { ChatView(model: model) }
    }
    .environment(\.scenePhase, .background)
    try await withWindow(drawer) { window in
      window.rootViewController?.additionalSafeAreaInsets = .init(
        top: 0, left: 60, bottom: 0, right: 60)
      try await settle(window)
      let image = capture(window, named: "Closed drawer covers underlying sidebar")
      let bounds = window.bounds
      for x in [1, bounds.width / 4, bounds.width - 1] {
        for y in [1, bounds.midY, bounds.height - 1] {
          XCTAssertGreaterThan(
            try greenComponent(image, at: CGPoint(x: x, y: y)), 0.95,
            "The sidebar must not show through the conversation or a safe area")
        }
      }
    }
  }

  func testWorkspaceGroupsAllPermittedDestinationsInThreeSections() {
    let identity = Identity(
      user: "test", companyName: nil, displayName: "Test", permissions: ["inbox", "loops"])
    XCTAssertEqual(
      WorkspaceDestination.sections(for: identity).map(\.destinations.count), [5, 3, 5])
  }

  private func withWindow<Content: View>(
    _ content: Content, action: (UIWindow) async throws -> Void
  ) async throws {
    try await hosting(UIHostingController(rootView: content)) { window in
      try await settle(window)
      try await action(window)
    }
  }

  // The drawer settles on a spring whose tail outlasts its nominal duration.
  private func settle(_ window: UIWindow) async throws {
    try await Task.sleep(for: .milliseconds(800))
    window.layoutIfNeeded()
  }

  private func greenComponent(_ image: UIImage, at point: CGPoint) throws -> Double {
    let pixel = try pixels(image, in: CGRect(origin: point, size: CGSize(width: 1, height: 1)))
    return Double(pixel[1]) / 255
  }

  private func pixels(_ image: UIImage, in rect: CGRect) throws -> [UInt8] {
    let crop = try XCTUnwrap(
      image.cgImage?.cropping(
        to: rect.applying(CGAffineTransform(scaleX: image.scale, y: image.scale))))
    var pixels = [UInt8](repeating: 0, count: crop.width * crop.height * 4)
    try pixels.withUnsafeMutableBytes { bytes in
      let context = try XCTUnwrap(
        CGContext(
          data: bytes.baseAddress, width: crop.width, height: crop.height, bitsPerComponent: 8,
          bytesPerRow: crop.width * 4, space: CGColorSpaceCreateDeviceRGB(),
          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
      context.draw(crop, in: CGRect(x: 0, y: 0, width: crop.width, height: crop.height))
    }
    return pixels
  }
}
