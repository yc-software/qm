import SwiftUI

struct NativeEffortPeak: View {
  let label: String
  @Environment(\.colorScheme) private var scheme

  private static let light = [
    "#cf361f", "#af5614", "#8a6b07", "#607825", "#317e43", "#347a78", "#2b769f", "#5465d4",
    "#a72aec",
  ]
  private static let dark = [
    "#e45d49", "#e8843a", "#f6cc46", "#abcc59", "#5cc074", "#55b7b5", "#5ba9d3", "#7b88de",
    "#c46bf5",
  ]

  var body: some View {
    Text(label).foregroundStyle(
      LinearGradient(
        colors: (scheme == .dark ? Self.dark : Self.light).compactMap {
          NativeThemePalette.RGB.hex($0)?.color
        },
        startPoint: .leading, endPoint: .trailing))
  }
}

struct NativeConfetti: View {
  struct Pose: Equatable {
    var x: Double
    var y: Double
    var scale: Double
    var turn: Double
    var opacity: Double
  }

  struct Piece {
    let color: Color
    let drift: Double
    let rise: Double
    let fall: Double
    let spin: Double
    let duration: Double

    func pose(at elapsed: Double) -> Pose? {
      guard elapsed >= 0, elapsed < duration else { return nil }
      let progress = QMMotion.confetti.value(at: elapsed / duration)
      let peak = Pose(x: drift * 0.6, y: -rise, scale: 1, turn: spin * 0.5, opacity: 1)
      let rising = progress < 0.4
      let from = rising ? Pose(x: 0, y: 0, scale: 0.4, turn: 0, opacity: 0) : peak
      let to = rising ? peak : Pose(x: drift, y: fall, scale: 0.6, turn: spin, opacity: 0)
      let leg = rising ? progress / 0.4 : (progress - 0.4) / 0.6
      func mix(_ path: KeyPath<Pose, Double>) -> Double {
        from[keyPath: path] + (to[keyPath: path] - from[keyPath: path]) * leg
      }
      return Pose(
        x: mix(\.x), y: mix(\.y), scale: mix(\.scale), turn: mix(\.turn), opacity: mix(\.opacity))
    }
  }

  static let reach = CGSize(width: 140, height: 120)
  private static let colors = ["#e8843a", "#e45d79", "#a78bfa", "#60a5fa", "#5cc074", "#f6cc46"]
    .compactMap { NativeThemePalette.RGB.hex($0)?.color }

  let started: Date
  @State private var pieces = (0..<14).map { index in
    Piece(
      color: NativeConfetti.colors[index % NativeConfetti.colors.count],
      drift: (Double(index) - 6.5) * 8 + Double.random(in: -5...5),
      rise: Double.random(in: 24...50), fall: Double.random(in: 16...34),
      spin: (index.isMultiple(of: 2) ? -1 : 1) * Double.random(in: 100...250),
      duration: Double.random(in: 0.62...0.76))
  }

  var body: some View {
    let burst = pieces
    let start = started
    return TimelineView(.animation) { timeline in
      Canvas { context, size in
        let elapsed = timeline.date.timeIntervalSince(start)
        for piece in burst {
          guard let pose = piece.pose(at: elapsed) else { continue }
          var layer = context
          layer.opacity = pose.opacity
          layer.translateBy(x: size.width / 2 + pose.x, y: size.height / 2 + pose.y)
          layer.rotate(by: .degrees(pose.turn))
          layer.scaleBy(x: pose.scale, y: pose.scale)
          layer.fill(
            Path(roundedRect: CGRect(x: -1.5, y: -2.5, width: 3, height: 5), cornerRadius: 1),
            with: .color(piece.color))
        }
      }
    }
    .frame(width: Self.reach.width, height: Self.reach.height)
    .allowsHitTesting(false)
    .accessibilityHidden(true)
  }
}
