import SwiftUI

struct TranscriptGeometry: Equatable {
  let contentHeight: CGFloat
  let viewportHeight: CGFloat
  let nearLatest: Bool
  let away: Bool

  init(contentHeight: CGFloat, viewportHeight: CGFloat, distance: CGFloat) {
    self.contentHeight = contentHeight
    self.viewportHeight = viewportHeight
    nearLatest = distance <= 44
    away = distance > 160
  }

  func sizeChanged(since previous: Self) -> Bool {
    contentHeight != previous.contentHeight || viewportHeight != previous.viewportHeight
  }
}

struct TranscriptTarget: Equatable {
  let sequence: Int
  var linked = false
}

struct NativeJumpToLatest: View {
  let model: ChatModel
  let action: () -> Void
  @State private var newBelow = false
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
    .onChange(
      of: [model.items.last?.seq ?? 0, model.liveActivity.count, model.displayedPartial.utf8.count]
    ) {
      if zip($0, $1).contains(where: <) { newBelow = true }
    }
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
