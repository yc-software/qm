import XCTest

@testable import QM

final class MessageRenderingTests: XCTestCase {
  private let base = URL(string: "https://qm.example")!

  private func link(_ raw: String, files: [DeliveredFile] = []) -> MessageLink? {
    MessageLink.resolve(URL(string: raw)!, baseURL: base, files: files)
  }

  func testConversationFileMentionAndSandboxLinksStayInTheApp() {
    for (raw, id, sequence) in [
      ("https://qm.example/s/abc?seq=12", "abc", 12), ("https://qm.example/c/abc", "abc", nil),
      ("https://qm.example/sessions/a%20b?seq=-1", "a b", nil),
    ] as [(String, String, Int?)] {
      guard case .conversation(let found, let seq) = link(raw) else { return XCTFail(raw) }
      XCTAssertEqual(found, id)
      XCTAssertEqual(seq, sequence)
    }
    for raw in [
      "https://other.example/s/abc", "https://qm.example/s/abc/extra", "https://qm.example/s/",
      "https://qm.example/settings",
    ] {
      XCTAssertNil(link(raw), raw)
    }
    guard case .file(let file) = link("https://qm.example/files/f1") else { return XCTFail() }
    XCTAssertEqual(file.artifactId, "f1")
    guard case .mention(let person) = link("qm-mention:ada%40example.com") else { return XCTFail() }
    XCTAssertEqual(person, "ada@example.com")
    let report = DeliveredFile(name: "report.pdf", artifactId: "r1")
    guard
      case .file(let named) = link("sandbox:/home/sprite/workspace/out/report.pdf", files: [report])
    else { return XCTFail() }
    XCTAssertEqual(named.artifactId, "r1")
    guard case .workspaceFile(let name) = link("sandbox:/home/sprite/workspace/a%20b.txt") else {
      return XCTFail()
    }
    XCTAssertEqual(name, "a b.txt")
  }

  @MainActor
  func testMathBecomesImagesOutsideCodeAndOnlyWhenItParses() throws {
    let rendered = MessageMath.markdown(
      "Area \\(\\pi r^2\\) and `\\(x\\)`\n$$E = mc^2$$\n```\n$$a$$\n```\nbad \\(\\frac{\\)")
    XCTAssertTrue(rendered.contains("![](qm-math://inline/%5Cpi%20r%5E2)"))
    XCTAssertTrue(rendered.contains("\n\n![](qm-math://display/E%20%3D%20mc%5E2)\n\n"))
    XCTAssertTrue(rendered.contains("`\\(x\\)`"))
    XCTAssertTrue(rendered.contains("```\n$$a$$\n```"))
    XCTAssertTrue(rendered.hasSuffix("bad \\(\\frac{\\)"))
    let math = try XCTUnwrap(MessageMath.latex(URL(string: "qm-math://display/E%20%3D%20mc%5E2")!))
    XCTAssertEqual(math.latex, "E = mc^2")
    XCTAssertTrue(math.display)
    XCTAssertEqual(MessageMath.markdown("Costs $5 and $6"), "Costs $5 and $6")
  }

  func testFilesAreSortedIntoTheSameKindsAsWeb() {
    let kinds = [
      ("a.png", "image/png"), ("c.mov", ""), ("d.bin", "video/mp4"),
      ("e.mp3", "application/octet-stream"), ("f.html", ""), ("g.pdf", "application/pdf"),
    ].map { MessageFileKind(DeliveredFile(name: $0, artifactId: "x", mimetype: $1)) }
    XCTAssertEqual(kinds, [.image, .video, .video, .audio, .html, .file])
    XCTAssertEqual(MessageFileKind(DeliveredFile(name: "a.png", artifactId: nil)), .file)
    let caption = MessageFileKind.caption(
      DeliveredFile(name: "g.pdf", artifactId: "x", sizeBytes: 2048))
    XCTAssertTrue(caption.hasPrefix(FilePreviewResource.typeDescription("g.pdf") + " · 2"), caption)
    XCTAssertEqual(
      MessageFileKind.caption(DeliveredFile(name: "g.pdf", artifactId: "x")),
      FilePreviewResource.typeDescription("g.pdf"))
  }

  func testMessageTimesFollowTheWebRule() throws {
    let calendar = Calendar.current
    let now = try XCTUnwrap(
      calendar.date(from: DateComponents(year: 2026, month: 6, day: 15, hour: 12)))
    let earlier = now.addingTimeInterval(-3600)
    XCTAssertEqual(
      MessageTime.format(earlier, now: now), earlier.formatted(date: .omitted, time: .shortened))
    let monday = now.addingTimeInterval(-2 * 86400)
    XCTAssertTrue(
      MessageTime.format(monday, now: now).hasPrefix(monday.formatted(.dateTime.weekday(.wide))))
    let spring = now.addingTimeInterval(-30 * 86400)
    XCTAssertFalse(MessageTime.format(spring, now: now).contains("2026"))
    XCTAssertTrue(
      MessageTime.format(now.addingTimeInterval(-400 * 86400), now: now).contains("2025"))
  }

  func testAvatarsMatchWebInitialsAndHues() {
    XCTAssertEqual(NativePersonAvatar.initials("ada.lovelace@example.com"), "AL")
    XCTAssertEqual(NativePersonAvatar.initials("Grace Hopper"), "GH")
    XCTAssertEqual(NativePersonAvatar.initials("ada"), "AD")
    XCTAssertEqual(NativePersonAvatar.hue("U123") * 360, 85, accuracy: 0.001)
    XCTAssertEqual(NativePersonAvatar.hue("ada@example.com") * 360, 211, accuracy: 0.001)
    XCTAssertTrue(MessageSpeakers.same("Ada@Example.com", "ada@example.com"))
    XCTAssertFalse(MessageSpeakers.same(nil, "ada@example.com"))
  }
}
