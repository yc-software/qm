import SwiftUI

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

struct NativeJumpToLatest: View {
  let newBelow: Bool
  let action: () -> Void
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    Button(action: action) {
      Image(systemName: "arrow.down")
        .font(.system(size: 14, weight: .semibold))
        .foregroundStyle(QMTheme.ink.opacity(0.6))
        .composerCircle(QMTheme.paper, border: QMTheme.border)
        .shadow(color: .black.opacity(0.08), radius: 6, y: 2)
        .overlay(alignment: .topTrailing) {
          if newBelow {
            Circle().fill(QMTheme.unread).frame(width: 8, height: 8)
              .background(QMTheme.paper, in: Circle().inset(by: -2))
              .offset(x: -5, y: 5)
              .transition(.scale(scale: 0.5).combined(with: .opacity))
          }
        }
        .animation(reduceMotion ? nil : QMMotion.jump, value: newBelow)
    }
    .accessibilityLabel("Jump to latest message")
    .accessibilityValue(newBelow ? "New messages below" : "")
    .accessibilityIdentifier("jumpToLatest")
    .padding(10)
  }
}

struct NativeLinkedFlash: View {
  let done: () -> Void
  @State private var faded = false

  var body: some View {
    RoundedRectangle(cornerRadius: 10)
      .fill(QMTheme.ink.opacity(faded ? 0 : 0.1))
      .padding(.horizontal, -8).padding(.vertical, -2)
      .allowsHitTesting(false)
      .accessibilityHidden(true)
      .onAppear {
        withAnimation(.easeIn(duration: 3)) {
          faded = true
        } completion: {
          done()
        }
      }
  }
}
