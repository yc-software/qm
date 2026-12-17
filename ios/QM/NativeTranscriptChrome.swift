import SwiftUI

extension CoordinateSpaceProtocol where Self == NamedCoordinateSpace {
  static var transcriptViewport: NamedCoordinateSpace { .named("transcriptViewport") }
}

struct TranscriptGeometry: Equatable {
  let contentHeight: CGFloat
  let viewportHeight: CGFloat
  let distance: CGFloat

  var nearLatest: Bool { distance <= 44 }
  var away: Bool { distance > 160 }

  func sizeChanged(since previous: Self) -> Bool {
    contentHeight != previous.contentHeight || viewportHeight != previous.viewportHeight
  }

  func grewBelow(since previous: Self) -> Bool {
    contentHeight != previous.contentHeight && distance > previous.distance + 1
  }
}

struct NativePromptProbe: Equatable {
  let id: String
  let above: Bool

  static func stuck(_ id: String, probe: Self?, openedBelow: String?) -> Bool {
    probe?.id == id ? probe?.above == true : openedBelow == id
  }
}

struct NativeJumpToLatest: View {
  let newBelow: Bool
  let action: () -> Void
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    Button(action: action) {
      Image(systemName: "arrow.down")
        .font(.system(size: 14, weight: .semibold))
        .foregroundStyle(QMTheme.ink.opacity(0.6))
        .frame(width: 32, height: 32)
        .background(QMTheme.paper, in: Circle())
        .overlay(Circle().strokeBorder(QMTheme.border))
        .shadow(color: .black.opacity(0.08), radius: 6, y: 2)
        .overlay(alignment: .topTrailing) {
          if newBelow {
            Circle().fill(QMTheme.unread).frame(width: 8, height: 8)
              .background(QMTheme.paper, in: Circle().inset(by: -2))
              .offset(x: 1, y: -1)
              .transition(.scale(scale: 0.5).combined(with: .opacity))
          }
        }
        .animation(reduceMotion ? nil : QMMotion.ease(0.16), value: newBelow)
        .frame(width: 44, height: 44)
        .contentShape(Rectangle())
    }
    .accessibilityLabel("Jump to latest message")
    .accessibilityValue(newBelow ? "New messages below" : "")
    .accessibilityIdentifier("jumpToLatest")
    .padding(10)
  }
}

struct NativeLinkedFlash: View {
  let done: () -> Void
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var faded = false

  var body: some View {
    RoundedRectangle(cornerRadius: 10)
      .fill(QMTheme.ink.opacity(faded ? 0 : 0.1))
      .padding(.horizontal, -8).padding(.vertical, -2)
      .allowsHitTesting(false)
      .accessibilityHidden(true)
      .task {
        if !reduceMotion { withAnimation(.easeIn(duration: 3)) { faded = true } }
        do { try await Task.sleep(for: .seconds(3)) } catch { return }
        done()
      }
  }
}
