import SwiftUI

struct NativePromptPin: Equatable {
  var stuck = false
  var maxHeight: CGFloat = .infinity
}

@MainActor
final class NativePinnedTextSink {
  let report: (CGFloat) -> Void
  init(_ report: @escaping (CGFloat) -> Void) { self.report = report }
}

extension EnvironmentValues {
  @Entry var pinnedTextSink: NativePinnedTextSink? = nil
}

struct NativePinnedPrompt<Prompt: View, Reply: View>: View {
  private final class Positions {
    var promptBottom: CGFloat = 0
    var promptHeight: CGFloat = 0
    var textHeight: CGFloat = 0
    var replyTop: CGFloat = .infinity
  }

  let spacing: CGFloat
  let visibleHeight: CGFloat
  @ViewBuilder let prompt: (NativePromptPin) -> Prompt
  @ViewBuilder let reply: Reply

  @State private var positions = Positions()
  @State private var pin = NativePromptPin()
  @State private var fits = true

  var body: some View {
    if fits {
      Section {
        marker
        reply
      } header: {
        measured
      }
    } else {
      measured
      marker
      reply
    }
  }

  private var marker: some View {
    Color.clear.frame(height: 0)
      .onGeometryChange(for: CGFloat.self) { proxy in
        proxy.frame(in: .scrollView).minY
      } action: {
        positions.replyTop = $0
        update()
      }
      .padding(.bottom, -spacing)
  }

  private var measured: some View {
    prompt(pin)
      .onChange(of: visibleHeight) { update() }
      .onGeometryChange(for: CGRect.self) { proxy in
        proxy.frame(in: .scrollView)
      } action: {
        positions.promptBottom = $0.maxY
        positions.promptHeight = $0.height
        update()
      }
      .environment(
        \.pinnedTextSink,
        NativePinnedTextSink { height in
          positions.textHeight = height
          update()
        })
  }

  private func update() {
    let chrome = positions.promptHeight - positions.textHeight
    let room = visibleHeight - spacing * 2 - chrome
    let fit = room >= chrome
    if fit != fits { fits = fit }
    let next = NativePromptPin(
      stuck: fit && positions.replyTop < positions.promptBottom + spacing / 2,
      maxHeight: fit ? room : .infinity)
    if next != pin { pin = next }
  }
}

struct NativePinnedPromptText<Content: View>: View {
  let pin: NativePromptPin
  @ViewBuilder let content: Content

  @ScaledMetric(relativeTo: .body) private var lineHeight: CGFloat = 25
  @Environment(\.pinnedTextSink) private var sink
  @State private var natural: CGFloat = 0
  @State private var expanded = false

  private var clamp: CGFloat { min(lineHeight * 6, pin.maxHeight) }
  private var overflows: Bool { natural > clamp + 1 }

  var body: some View {
    let sized = content.fixedSize(horizontal: false, vertical: true)
      .onGeometryChange(for: CGFloat.self) {
        $0.size.height
      } action: {
        natural = $0
      }
    Group {
      if expanded {
        ScrollView { sized }
          .frame(maxHeight: min(natural, pin.maxHeight))
          .onTapGesture { expanded = false }
      } else if overflows {
        sized.frame(height: clamp, alignment: .top).clipped()
          .mask(
            LinearGradient(
              stops: [.init(color: .black, location: 0.7), .init(color: .clear, location: 1)],
              startPoint: .top, endPoint: .bottom)
          )
          .contentShape(Rectangle())
          .onTapGesture { expanded = true }
      } else {
        sized
      }
    }
    .onGeometryChange(for: CGFloat.self) {
      $0.size.height
    } action: {
      sink?.report($0)
    }
  }
}
