import SwiftUI
import Testing

@testable import QM

@MainActor
struct NativeMotionTests {
  private let start = Date(timeIntervalSinceReferenceDate: 1_000)

  private func inkedPixels(_ tails: [StreamFade.Tail], at now: Date) throws -> (old: Int, new: Int)
  {
    let renderer = ImageRenderer(
      content: Text("MMMMM MMMMM").font(.system(size: 20)).foregroundStyle(.black)
        .textRenderer(StreamFadeRenderer(tails: tails, now: now)))
    renderer.scale = 1
    let image = try #require(renderer.cgImage)
    let bytes = try #require(image.dataProvider?.data as Data?)
    let pixel = image.bitsPerPixel / 8
    var inked = (old: 0, new: 0)
    for row in 0..<image.height {
      for column in 0..<image.width {
        let offset = row * image.bytesPerRow + column * pixel
        guard bytes[offset..<(offset + pixel)].contains(where: { $0 != 0 }) else { continue }
        if column < image.width / 2 { inked.old += 1 } else { inked.new += 1 }
      }
    }
    return inked
  }

  @Test func streamedTextFadesOnlyTheNewTailOfTheLastBlock() {
    var fade = StreamFade()
    fade.advance(to: "Intro.\n\n  - First", at: start)
    #expect(fade.tails(of: "First").isEmpty)
    let grown = start.addingTimeInterval(0.05)
    fade.advance(to: "Intro.\n\n  - First item is OK.", at: grown)
    let tails = fade.tails(of: "First item is OK.")
    #expect(tails == [StreamFade.Tail(count: 12, born: grown)])
    #expect(fade.tails(of: "Intro.").isEmpty)
    #expect(fade.tails(of: "OK.").isEmpty)
    #expect(StreamFade.opacity(fromEnd: 11, tails: tails, at: grown) < 0.01)
    #expect(StreamFade.opacity(fromEnd: 12, tails: tails, at: grown) == 1)
    #expect(StreamFade.opacity(fromEnd: 0, tails: tails, at: grown.addingTimeInterval(0.18)) > 0.99)
    fade.advance(to: "Intro.\n\n  - First item is OK.", at: grown.addingTimeInterval(0.2))
    #expect(fade.tails(of: "First item is OK.").isEmpty)
  }

  @Test func freshGlyphsStartClearAndSettleOpaque() throws {
    let tails = [StreamFade.Tail(count: 5, born: start)]
    let born = try inkedPixels(tails, at: start)
    #expect(born.old > 0)
    #expect(born.new == 0)
    #expect(try inkedPixels(tails, at: start.addingTimeInterval(1)).new > 0)
  }

  @Test func jumpButtonWaitsForDistanceAndFlagsContentBelow() {
    let away = TranscriptGeometry(contentHeight: 900, viewportHeight: 600, distance: 200)
    let near = TranscriptGeometry(contentHeight: 900, viewportHeight: 600, distance: 100)
    #expect(away.away && !near.away && !near.nearLatest)
    let grew = TranscriptGeometry(contentHeight: 980, viewportHeight: 600, distance: 280)
    let scrolled = TranscriptGeometry(contentHeight: 900, viewportHeight: 600, distance: 280)
    let earlier = TranscriptGeometry(contentHeight: 980, viewportHeight: 600, distance: 200)
    #expect(grew.grewBelow(since: away))
    #expect(!scrolled.grewBelow(since: away) && !earlier.grewBelow(since: away))
  }

  @Test func latestPromptSticksOnceItsRowLeavesTheTop() {
    let below = NativePromptProbe(id: "p", above: false)
    let above = NativePromptProbe(id: "p", above: true)
    #expect(NativePromptProbe.stuck("p", probe: nil, openedBelow: "p") == true)
    #expect(NativePromptProbe.stuck("p", probe: below, openedBelow: "p") == false)
    #expect(NativePromptProbe.stuck("p", probe: above, openedBelow: nil) == true)
    #expect(NativePromptProbe.stuck("q", probe: above, openedBelow: "p") == false)
  }

  @Test func confettiRisesThenFallsAndFades() throws {
    let piece = NativeConfetti.Piece(
      color: .red, drift: 40, rise: 30, fall: 20, spin: 200, duration: 0.7)
    let first = try #require(piece.pose(at: 0))
    #expect(abs(first.scale - 0.4) < 0.01 && first.opacity < 0.01)
    let last = try #require(piece.pose(at: 0.69))
    #expect(last.y > 0 && last.x > 24 && last.opacity < 0.2)
    #expect(piece.pose(at: 0.7) == nil)
  }

  @Test func listAnimatesSectionMovesAsWellAsReorders() {
    let rows = [
      Conversation(id: "a", scopeId: "personal:test", threadRef: "web:a"),
      Conversation(id: "b", scopeId: "personal:test", threadRef: "web:b", pinned: true),
    ]
    #expect(
      NativeConversationSection.rowOrder(rows, contexts: [:])
        == ["pinned", "b", "scope:personal:test", "a"])
  }
}
