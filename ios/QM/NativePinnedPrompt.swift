import SwiftUI

struct NativePromptPin: Equatable {
  var stuck = false
  var maxHeight: CGFloat = .infinity
}

struct NativePinnedPrompt<Prompt: View, Reply: View>: View {
  private final class Positions {
    var promptBottom: CGFloat = 0
    var promptHeight: CGFloat = 0
    var replyTop: CGFloat = .infinity
    var viewport: CGFloat = .infinity
  }

  let spacing: CGFloat
  @ViewBuilder let prompt: (NativePromptPin) -> Prompt
  @ViewBuilder let reply: Reply

  @State private var positions = Positions()
  @State private var pin = NativePromptPin()
  @State private var fits = true

  var body: some View {
    if fits {
      Section {
        replyStack
      } header: {
        measured(prompt(pin))
      }
    } else {
      measured(prompt(pin))
      replyStack
    }
  }

  private var replyStack: some View {
    VStack(alignment: .leading, spacing: spacing) { reply }
      .onGeometryChange(for: CGFloat.self) { proxy in
        proxy.frame(in: .scrollView).minY
      } action: {
        positions.replyTop = $0
        update()
      }
  }

  private func measured(_ view: some View) -> some View {
    view.onGeometryChange(for: [CGFloat].self) { proxy in
      let frame = proxy.frame(in: .scrollView)
      return [frame.maxY, frame.height, proxy.bounds(of: .scrollView)?.height ?? .infinity]
    } action: {
      positions.promptBottom = $0[0]
      positions.promptHeight = $0[1]
      positions.viewport = $0[2]
      update()
    }
  }

  private func update() {
    let available = positions.viewport - spacing * 2
    let fit = positions.promptHeight <= available
    if fit != fits { fits = fit }
    let next = NativePromptPin(
      stuck: fit && positions.replyTop < positions.promptBottom + spacing / 2,
      maxHeight: max(0, available))
    if next != pin { pin = next }
  }
}

struct NativePinnedPromptText<Content: View>: View {
  let pin: NativePromptPin
  @ViewBuilder let content: Content

  @ScaledMetric(relativeTo: .body) private var lineHeight: CGFloat = 25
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
}
