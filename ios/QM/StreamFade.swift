import SwiftUI

struct StreamFade {
  struct Tail: Equatable {
    let count: Int
    let born: Date
  }

  private var plain = ""
  private var length = 0
  private var chunks: [(start: Int, born: Date)] = []

  mutating func advance(to next: String, at now: Date) {
    chunks.removeAll { now.timeIntervalSince($0.born) >= QMMotion.streamFade }
    guard next != plain else { return }
    if length > 0, next.hasPrefix(plain) {
      chunks.append((length, now))
    } else {
      chunks = []
    }
    plain = next
    length = next.count
  }

  func tails(of text: @autoclosure () -> String) -> [Tail] {
    guard !chunks.isEmpty else { return [] }
    let block = text()
    guard plain.hasSuffix(block) else { return [] }
    let lead = plain.dropLast(block.count).reversed().prefix(while: { $0 != "\n" })
    guard !lead.contains(where: \.isLetter) else { return [] }
    return chunks.map { Tail(count: length - $0.start, born: $0.born) }
  }

  static func opacity(fromEnd: Int, tails: [Tail], at now: Date) -> Double {
    guard let tail = tails.last(where: { fromEnd < $0.count }) else { return 1 }
    let progress = now.timeIntervalSince(tail.born) / QMMotion.streamFade
    return UnitCurve.easeOut.value(at: min(max(progress, 0), 1))
  }
}

@MainActor
final class StreamFadeTracker {
  private var fade = StreamFade()

  func advance(to plain: String) -> StreamFade {
    fade.advance(to: plain, at: .now)
    return fade
  }
}

struct StreamFadeRenderer: TextRenderer {
  let tails: [StreamFade.Tail]
  let now: Date

  func draw(layout: Text.Layout, in context: inout GraphicsContext) {
    let runs = layout.flatMap { $0 }
    let reach = tails.map(\.count).max() ?? 0
    guard let end = runs.compactMap({ $0.characterIndices.max() }).max() else { return }
    for run in runs {
      guard let last = run.characterIndices.max(), last.distance(to: end) < reach else {
        context.draw(run)
        continue
      }
      for glyph in run {
        var faded = context
        if let index = glyph.characterIndices.first {
          faded.opacity = StreamFade.opacity(
            fromEnd: index.distance(to: end), tails: tails, at: now)
        }
        faded.draw(glyph)
      }
    }
  }
}

struct StreamFadeEffect: ViewModifier {
  let tails: [StreamFade.Tail]
  @State private var settled = false

  func body(content: Content) -> some View {
    if tails.isEmpty {
      content
    } else {
      TimelineView(.animation(paused: settled)) { timeline in
        content.textRenderer(
          StreamFadeRenderer(tails: tails, now: settled ? .distantFuture : timeline.date))
      }
      .task(id: tails) {
        settled = false
        do { try await Task.sleep(for: .seconds(QMMotion.streamFade)) } catch { return }
        settled = true
      }
    }
  }
}
