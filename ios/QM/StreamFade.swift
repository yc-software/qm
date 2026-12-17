import SwiftUI

struct StreamFade: Equatable {
  struct End: Equatable {
    var x: CGFloat
    var top: CGFloat
    var bottom: CGFloat

    func sharesRow(with other: Self) -> Bool {
      top < other.bottom - 1 && other.top < bottom - 1
    }

    func follows(_ other: Self) -> Bool {
      sharesRow(with: other) ? x > other.x : top > other.top
    }
  }

  struct Chunk: Equatable, Identifiable {
    let id: Int
    let from: End
    var to: End
    let born: Date
  }

  private(set) var end: End?
  private(set) var chunks: [Chunk] = []
  private var grown = 0
  private var length = 0

  var settled: End? { chunks.first?.from ?? end }

  mutating func advance(to next: End, length: Int, at now: Date = .now) {
    chunks.removeAll { now.timeIntervalSince($0.born) >= QMMotion.streamFade }
    if let end, length > self.length, next.follows(end) {
      grown += 1
      chunks.append(Chunk(id: grown, from: end, to: next, born: now))
    } else {
      chunks.removeAll { !next.follows($0.from) }
      for index in chunks.indices where chunks[index].to.follows(next) { chunks[index].to = next }
      if let last = chunks.indices.last { chunks[last].to = next }
    }
    end = next
    self.length = length
  }
}

struct StreamReach: Shape {
  var from: StreamFade.End?
  let to: StreamFade.End

  func path(in rect: CGRect) -> Path {
    let start = from ?? StreamFade.End(x: rect.minX, top: rect.minY, bottom: rect.minY)
    var path = Path()
    func add(_ left: CGFloat, _ right: CGFloat, _ top: CGFloat, _ bottom: CGFloat) {
      if right > left, bottom > top {
        path.addRect(CGRect(x: left, y: top, width: right - left, height: bottom - top))
      }
    }
    if start.sharesRow(with: to) {
      add(start.x, to.x, min(start.top, to.top), max(start.bottom, to.bottom))
    } else {
      add(start.x, rect.maxX, start.top, start.bottom)
      add(rect.minX, rect.maxX, start.bottom, to.top)
      add(rect.minX, to.x, to.top, to.bottom)
    }
    return path
  }
}

struct StreamSolidKey: PreferenceKey {
  static var defaultValue: [Anchor<CGRect>] { [] }

  static func reduce(value: inout [Anchor<CGRect>], nextValue: () -> [Anchor<CGRect>]) {
    value += nextValue()
  }
}

extension View {
  func streamSolid() -> some View {
    anchorPreference(key: StreamSolidKey.self, value: .bounds) { [$0] }
  }
}

struct StreamFadeEffect: ViewModifier {
  let active: Bool
  let length: Int
  @State private var fade = StreamFade()
  @State private var solids: [CGRect] = []
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  func body(content: Content) -> some View {
    if active, !reduceMotion {
      content
        .mask {
          if let settled = fade.settled, let end = fade.end {
            ZStack(alignment: .topLeading) {
              StreamReach(to: settled)
              Rectangle().padding(.top, end.bottom).animation(nil, value: end)
              ZStack {
                ForEach(fade.chunks) { chunk in
                  StreamReach(from: chunk.from, to: chunk.to).transition(.opacity)
                }
              }
              .animation(.easeOut(duration: QMMotion.streamFade), value: fade.chunks.last?.id)
              ForEach(solids.indices, id: \.self) { index in
                Rectangle()
                  .frame(width: solids[index].width, height: solids[index].height)
                  .offset(x: solids[index].minX, y: solids[index].minY)
              }
            }
          } else {
            Rectangle()
          }
        }
        .overlayPreferenceValue(StreamSolidKey.self) { anchors in
          GeometryReader { proxy in
            Color.clear.onChange(of: anchors.map { proxy[$0].integral }, initial: true) {
              _, bounds in
              solids = bounds
            }
          }
        }
        .overlayPreferenceValue(Text.LayoutKey.self) { layouts in
          GeometryReader { proxy in
            let end = layouts.compactMap { text -> StreamFade.End? in
              guard let line = text.layout.last else { return nil }
              let origin = proxy[text.origin]
              let bounds = line.typographicBounds.rect.offsetBy(dx: origin.x, dy: origin.y)
              let whole = bounds.integral
              return StreamFade.End(x: whole.maxX, top: whole.minY, bottom: whole.maxY)
            }
            .max { $1.follows($0) }
            Color.clear.onChange(of: end, initial: true) { _, end in
              if let end { fade.advance(to: end, length: length) }
            }
          }
        }
    } else {
      content
    }
  }
}
