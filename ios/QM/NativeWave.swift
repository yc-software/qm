import SwiftUI

struct NativeWave: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase

  var body: some View {
    let moving = !reduceMotion && scenePhase == .active
    TimelineView(.animation(minimumInterval: 1.0 / 30, paused: !moving)) { timeline in
      Canvas { context, size in
        let scale = size.width / 38.4
        let phase =
          !moving
          ? 0.5
          : timeline.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.6) / 1.6
        var path = Path()
        let start = -24 - phase * 24
        path.move(to: CGPoint(x: start * scale, y: size.height / 2))
        for index in 0..<10 {
          let x = start + Double(index) * 12
          let bend = (index.isMultiple(of: 2) ? -8.0 : 8.0) * scale
          path.addCurve(
            to: CGPoint(x: (x + 12) * scale, y: size.height / 2),
            control1: CGPoint(x: (x + 4) * scale, y: size.height / 2 + bend),
            control2: CGPoint(x: (x + 8) * scale, y: size.height / 2 + bend))
        }
        context.stroke(
          path, with: .foreground, style: StrokeStyle(lineWidth: 2.6 * scale, lineCap: .round))
      }
    }
    .frame(idealWidth: 25, idealHeight: 16)
    .frame(maxWidth: 25, maxHeight: 16)
    .clipped()
    .accessibilityLabel("Working")
  }
}

struct NativeWorkingMark: View {
  var body: some View {
    NativeWave().frame(width: 19, height: 12).foregroundStyle(.blue).accessibilityHidden(true)
  }
}
