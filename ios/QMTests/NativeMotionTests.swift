import SwiftUI
import Testing

@testable import QM

@MainActor
struct NativeMotionTests {
  private let start = Date(timeIntervalSinceReferenceDate: 1_000)
  private let page = CGRect(x: 0, y: 0, width: 300, height: 200)

  private func end(_ x: CGFloat, _ top: CGFloat) -> StreamFade.End {
    StreamFade.End(x: x, top: top, bottom: top + 20)
  }

  @Test func streamedTextFadesOnlyWhatArrivedSinceTheLastChunk() throws {
    var fade = StreamFade()
    fade.advance(to: end(120, 40), length: 10, at: start)
    #expect(fade.chunks.isEmpty)
    #expect(fade.settled == end(120, 40))

    fade.advance(to: end(80, 64), length: 20, at: start.addingTimeInterval(0.05))
    #expect(fade.settled == end(120, 40))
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

    fade.advance(to: end(140, 64), length: 30, at: start.addingTimeInterval(0.1))
    #expect(fade.chunks.count == 2)
    let sameLine = StreamReach(from: fade.chunks[1].from, to: fade.chunks[1].to).path(in: page)
    #expect(sameLine.contains(CGPoint(x: 100, y: 74)))
    #expect(sameLine.contains(CGPoint(x: 100, y: 50)) == false)

    fade.advance(to: end(150, 64), length: 40, at: start.addingTimeInterval(0.4))
    #expect(fade.chunks.map(\.from) == [end(140, 64)])
  }

  @Test func textThatMovesBackKeepsTheFadesBeforeItAndEndsThemThere() {
    var fade = StreamFade()
    fade.advance(to: end(280, 40), length: 10, at: start)
    fade.advance(to: end(127, 64), length: 20, at: start.addingTimeInterval(0.05))
    fade.advance(to: end(109, 64), length: 30, at: start.addingTimeInterval(0.1))
    #expect(fade.chunks.map(\.to) == [end(109, 64)])
    #expect(fade.settled == end(280, 40))
    fade.advance(to: end(60, 40), length: 30, at: start.addingTimeInterval(0.12))
    #expect(fade.chunks.isEmpty && fade.settled == end(60, 40))
  }

  @Test func aLayoutChangeWithoutNewTextStartsNoFade() {
    var fade = StreamFade()
    fade.advance(to: end(120, 40), length: 10, at: start)
    fade.advance(to: end(60, 64), length: 10, at: start.addingTimeInterval(0.05))
    #expect(fade.chunks.isEmpty && fade.settled == end(60, 64))
  }

  @Test func textBesideATallerNeighbourCountsAsTheSameRow() {
    let marker = StreamFade.End(x: 20, top: 43, bottom: 61)
    let item = StreamFade.End(x: 180, top: 40, bottom: 60)
    #expect(item.follows(marker))
    #expect(marker.follows(item) == false)
    #expect(StreamFade.End(x: 10, top: 64, bottom: 84).follows(item))
  }

  @Test func jumpButtonWaitsUntilTheReaderIsWellAwayFromTheLatest() {
    let away = TranscriptGeometry(contentHeight: 900, viewportHeight: 600, distance: 200)
    let near = TranscriptGeometry(contentHeight: 900, viewportHeight: 600, distance: 100)
    #expect(away.away && !near.away && !near.nearLatest)
  }
}
