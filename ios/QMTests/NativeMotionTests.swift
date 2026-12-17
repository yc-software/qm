import SwiftUI
import Testing

@testable import QM

@MainActor
struct NativeMotionTests {
  private let start = Date(timeIntervalSinceReferenceDate: 1_000)
  private let page = CGRect(x: 0, y: 0, width: 300, height: 200)

  private func extent(_ x: CGFloat, _ top: CGFloat, height: CGFloat? = nil) -> StreamFade.Extent {
    StreamFade.Extent(
      end: StreamFade.End(x: x, top: top, bottom: top + 20), height: height ?? top + 20)
  }

  @Test func streamedTextFadesOnlyWhatArrivedSinceTheLastChunk() throws {
    var fade = StreamFade()
    fade.advance(to: extent(120, 40), at: start)
    #expect(fade.chunks.isEmpty)
    #expect(fade.settled == extent(120, 40).end)

    fade.advance(to: extent(80, 64), at: start.addingTimeInterval(0.05))
    #expect(fade.settled == extent(120, 40).end)
    let chunk = try #require(fade.chunks.first)
    let fresh = StreamReach(from: chunk.from, to: chunk.to).path(in: page)
    #expect(fresh.contains(CGPoint(x: 200, y: 50)))
    #expect(fresh.contains(CGPoint(x: 40, y: 74)))
    #expect(fresh.contains(CGPoint(x: 60, y: 50)) == false)
    #expect(fresh.contains(CGPoint(x: 200, y: 74)) == false)
    let shown = StreamReach(to: chunk.from).path(in: page)
    #expect(shown.contains(CGPoint(x: 60, y: 50)))
    #expect(shown.contains(CGPoint(x: 290, y: 10)))
    #expect(shown.contains(CGPoint(x: 200, y: 50)) == false)

    fade.advance(to: extent(140, 64), at: start.addingTimeInterval(0.1))
    #expect(fade.chunks.count == 2)
    let sameLine = StreamReach(from: fade.chunks[1].from, to: fade.chunks[1].to).path(in: page)
    #expect(sameLine.contains(CGPoint(x: 100, y: 74)))
    #expect(sameLine.contains(CGPoint(x: 100, y: 50)) == false)

    fade.advance(to: extent(140, 64, height: 120), at: start.addingTimeInterval(0.4))
    #expect(fade.chunks.isEmpty)
    #expect(fade.settled == extent(140, 64).end)
    #expect(fade.extent?.height == 120)
  }

  @Test func reflowedTextShowsWithoutFading() {
    var fade = StreamFade()
    fade.advance(to: extent(120, 40), at: start)
    fade.advance(to: extent(160, 40), at: start.addingTimeInterval(0.02))
    fade.advance(to: extent(90, 40), at: start.addingTimeInterval(0.04))
    #expect(fade.chunks.isEmpty)
    #expect(fade.settled == extent(90, 40).end)
  }

  @Test func textBesideATallerNeighbourCountsAsTheSameRow() {
    let marker = StreamFade.End(x: 20, top: 43, bottom: 61)
    let item = StreamFade.End(x: 180, top: 40, bottom: 60)
    #expect(item.follows(marker))
    #expect(marker.follows(item) == false)
    #expect(StreamFade.End(x: 10, top: 64, bottom: 84).follows(item))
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
}
