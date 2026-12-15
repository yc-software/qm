import SwiftUI
import Testing
import UIKit
import os

@testable import QM

@MainActor
struct CompanyLogoTests {
  private static let red = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).pngData {
    UIColor.red.setFill()
    $0.fill(CGRect(x: 0, y: 0, width: 8, height: 8))
  }
  private static let svg = Data(
    #"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>"#
      .utf8)

  private let downloads = OSAllocatedUnfairLock(initialState: [String]())

  private func store(_ files: [String: (Int, Data)] = [:]) -> CompanyLogoStore {
    var store = CompanyLogoStore(
      directory: FileManager.default.temporaryDirectory
        .appendingPathComponent("company-logos-\(UUID().uuidString)"))
    store.download = { [downloads] url in
      downloads.withLock { $0.append(url.lastPathComponent) }
      guard let (status, data) = files[url.absoluteString] else { throw URLError(.cannotFindHost) }
      return (
        data, HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!
      )
    }
    return store
  }

  private func eventually(_ condition: () -> Bool) async throws {
    for _ in 0..<500 {
      if condition() { return }
      try await Task.sleep(for: .milliseconds(10))
    }
    throw QMError.message("The expected state was never reached")
  }

  @Test func theSignedInIdentityCarriesTheLogoAddressWhenBrandingHasOne() throws {
    let branded = try JSONDecoder().decode(
      Identity.self,
      from: Data(#"{"user":"test","companyLogoUrl":"https://cdn.acme.example/logo.png"}"#.utf8))
    #expect(branded.companyLogoUrl == "https://cdn.acme.example/logo.png")
    let plain = try JSONDecoder().decode(Identity.self, from: Data(#"{"user":"test"}"#.utf8))
    #expect(plain.companyLogoUrl == nil)
  }

  @Test func eachWorkspaceKeepsItsOwnLogo() throws {
    let store = store()
    defer { try? FileManager.default.removeItem(at: store.directory) }
    let acme = try #require(URL(string: "https://acme.example"))
    let other = try #require(URL(string: "https://other.example"))
    #expect(store.saved(for: acme) == nil)
    store.remove(for: acme)

    let logo = CompanyLogoStore.Saved(address: "https://cdn.acme.example/logo.png", image: Self.red)
    store.save(logo, for: acme)
    #expect(store.saved(for: acme) == logo)
    #expect(store.saved(for: other) == nil)
    #expect(store.saved(for: nil) == nil)

    store.remove(for: acme)
    #expect(store.saved(for: acme) == nil)
  }

  @Test func onlyAnImageFromAnHTTPSAddressIsAccepted() async throws {
    let store = store([
      "https://cdn.acme.example/logo.png": (200, Self.red),
      "https://cdn.acme.example/logo.svg": (200, Self.svg),
      "http://cdn.acme.example/logo.png": (200, Self.red),
      "https://cdn.acme.example/missing.png": (404, Self.red),
      "https://cdn.acme.example/page.html": (200, Data("<html>Not a logo</html>".utf8)),
      "https://cdn.acme.example/huge.png": (
        200, Self.red + Data(count: CompanyLogoStore.byteLimit)
      ),
    ])
    #expect(try await store.fetch("https://cdn.acme.example/logo.png") == Self.red)
    #expect(try await store.fetch("https://cdn.acme.example/logo.svg") == Self.svg)
    for refused in [
      "http://cdn.acme.example/logo.png", "not an address", "https://cdn.acme.example/missing.png",
      "https://cdn.acme.example/page.html", "https://cdn.acme.example/huge.png",
    ] {
      await #expect(throws: (any Error).self, "\(refused)") { try await store.fetch(refused) }
    }
  }

  @Test func theLogoIsDrawnAsSuppliedInsideItsFrame() throws {
    let renderer = ImageRenderer(
      content: CompanyLogo(data: Self.red).frame(width: 40, height: 20))
    renderer.scale = 1
    let image = try #require(renderer.uiImage?.cgImage)
    #expect(image.width == 40)
    #expect(image.height == 20)
    func pixel(x: Int) throws -> [UInt8] {
      var pixel = [UInt8](repeating: 0, count: 4)
      let context = try #require(
        CGContext(
          data: &pixel, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
          space: CGColorSpaceCreateDeviceRGB(),
          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
      context.draw(image, in: CGRect(x: -x, y: -10, width: 40, height: 20))
      return pixel
    }
    let middle = try pixel(x: 20)
    #expect(middle[0] > 200 && middle[1] < 60 && middle[2] < 60)
    #expect(try pixel(x: 3)[3] == 0, "A square logo keeps its shape instead of stretching")
  }

  @Test func theLogoIsDownloadedOnceAndAgainOnlyWhenBrandingPointsSomewhereNew() async throws {
    let server = NativeRouteProtocol.Server()
    let suite = "company-logo-\(server.host)"
    let defaults = try #require(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    let store = store([
      "https://cdn.acme.example/logo.png": (200, Self.red),
      "https://cdn.acme.example/new.svg": (200, Self.svg),
    ])
    defer { try? FileManager.default.removeItem(at: store.directory) }
    let workspace = try #require(URL(string: "https://\(server.host)"))
    func launch() -> AppModel {
      AppModel(
        defaults: defaults, configuredURL: workspace.absoluteString,
        configuration: server.configuration, companyLogos: store)
    }
    func branding(_ file: String?) {
      let logo = file.map { #","companyLogoUrl":"https://cdn.acme.example/\#($0)""# } ?? ""
      server.reply("GET /me", #"{"user":"test"\#(logo)}"#)
    }
    func settled() async throws { try await Task.sleep(for: .milliseconds(100)) }
    server.reply("GET /api/contexts", #"{"contexts":[]}"#)
    server.reply("GET /api/sessions?", #"{"sessions":[]}"#)
    branding("logo.png")

    let first = launch()
    try #require(first.client).saveSession("token")
    #expect(first.companyLogo == nil)
    await first.load()
    try await eventually { first.companyLogo == Self.red }
    #expect(downloads.withLock { $0 } == ["logo.png"])

    let second = launch()
    #expect(second.companyLogo == Self.red, "The next launch has the logo before anything loads")
    await second.load()
    await second.load()
    try await settled()
    #expect(downloads.withLock { $0 } == ["logo.png"], "Launching again downloads nothing")

    second.signOut()
    let third = launch()
    try #require(third.client).saveSession("token")
    #expect(third.companyLogo == Self.red, "Signing out keeps the saved logo")
    await third.load()
    try await settled()
    #expect(downloads.withLock { $0 } == ["logo.png"], "Signing in again downloads nothing")

    branding("gone.png")
    await third.load()
    try await settled()
    #expect(third.companyLogo == Self.red, "A failed download keeps the saved logo")

    branding("new.svg")
    await third.load()
    try await eventually { third.companyLogo == Self.svg }
    #expect(downloads.withLock { $0 } == ["logo.png", "gone.png", "new.svg"])
    #expect(store.saved(for: workspace)?.address == "https://cdn.acme.example/new.svg")

    branding(nil)
    await third.load()
    try await eventually { third.companyLogo == nil }
    #expect(store.saved(for: workspace) == nil, "Branding without a logo drops the saved one")
    #expect(launch().companyLogo == nil)
    third.signOut()
  }
}
