import SwiftUI

struct NativeConfetti: View {
  struct Pose {
    var x = 0.0
    var y = 0.0
    var scale = 0.4
    var turn = 0.0
    var opacity = 0.0
  }

  let trigger: Int

  private static let colors = ["#e8843a", "#e45d79", "#a78bfa", "#60a5fa", "#5cc074", "#f6cc46"]
    .compactMap { NativeThemePalette.RGB.hex($0)?.color }

  var body: some View {
    ZStack {
      ForEach(0..<14, id: \.self) { index in
        RoundedRectangle(cornerRadius: 1)
          .fill(Self.colors[index % Self.colors.count])
          .frame(width: 3, height: 5)
          .keyframeAnimator(initialValue: Pose(), trigger: trigger) { piece, pose in
            piece
              .scaleEffect(pose.scale)
              .rotationEffect(.degrees(pose.turn))
              .offset(x: pose.x, y: pose.y)
              .opacity(pose.opacity)
          } keyframes: { _ in
            let duration = Double.random(in: 0.62...0.76)
            let up = duration * QMMotion.confettiPeak
            let down = duration - up
            let drift = (Double(index) - 6.5) * 8 + Double.random(in: -5...5)
            let spin = (index.isMultiple(of: 2) ? -1 : 1) * Double.random(in: 100...250)
            KeyframeTrack(\.x) {
              LinearKeyframe(drift * 0.6, duration: up)
              LinearKeyframe(drift, duration: down, timingCurve: QMMotion.confettiFall)
            }
            KeyframeTrack(\.y) {
              LinearKeyframe(-Double.random(in: 24...50), duration: up)
              LinearKeyframe(
                Double.random(in: 16...34), duration: down, timingCurve: QMMotion.confettiFall)
            }
            KeyframeTrack(\.scale) {
              LinearKeyframe(1, duration: up)
              LinearKeyframe(0.6, duration: down, timingCurve: QMMotion.confettiFall)
            }
            KeyframeTrack(\.turn) {
              LinearKeyframe(spin * 0.5, duration: up)
              LinearKeyframe(spin, duration: down, timingCurve: QMMotion.confettiFall)
            }
            KeyframeTrack(\.opacity) {
              LinearKeyframe(1, duration: up)
              LinearKeyframe(0, duration: down, timingCurve: QMMotion.confettiFall)
            }
          }
      }
    }
    .allowsHitTesting(false)
    .accessibilityHidden(true)
  }
}
