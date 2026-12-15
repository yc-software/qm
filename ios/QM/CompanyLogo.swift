import CryptoKit
import SVGView
import SwiftUI

/// The logo an organization set in its branding, kept on the device per workspace so Settings
/// can show it without fetching it again. Each copy remembers the address it came
/// from, so it is downloaded once and again only when branding points somewhere new.
struct CompanyLogoStore: Sendable {
  struct Saved: Codable, Equatable {
    let address: String
    let image: Data
  }

  static let standard = CompanyLogoStore(
    directory: URL.applicationSupportDirectory.appendingPathComponent("CompanyLogos"))
  static let byteLimit = 2_000_000

  let directory: URL
  var download: @Sendable (URL) async throws -> (Data, URLResponse) = {
    try await URLSession.shared.data(from: $0)
  }

  private func file(_ workspace: URL) -> URL {
    directory.appendingPathComponent(
      SHA256.hash(data: Data(workspace.absoluteString.utf8)).hex)
  }

  func saved(for workspace: URL?) -> Saved? {
    guard let workspace, let data = try? Data(contentsOf: file(workspace)) else { return nil }
    return try? PropertyListDecoder().decode(Saved.self, from: data)
  }

  func save(_ logo: Saved, for workspace: URL) {
    do {
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      let encoder = PropertyListEncoder()
      encoder.outputFormat = .binary
      try encoder.encode(logo).write(
        to: file(workspace),
        options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    } catch {
      Log.background.failure("Saving the company logo", error)
    }
  }

  func remove(for workspace: URL) {
    do {
      try FileManager.default.removeItem(at: file(workspace))
    } catch let error as CocoaError where error.code == .fileNoSuchFile {
    } catch {
      Log.background.failure("Removing the company logo", error)
    }
  }

  /// Downloads the logo from the address the workspace supplied, refusing anything that is not
  /// an image the app can draw.
  @MainActor
  func fetch(_ address: String) async throws -> Data {
    guard let url = URL(string: address), url.scheme == "https", url.host() != nil else {
      throw QMError.message("The company logo address is not an https URL.")
    }
    let (data, response) = try await download(url)
    guard let status = (response as? HTTPURLResponse)?.statusCode, status == 200 else {
      throw QMError.message("Company logo request failed from \(url.host() ?? "unknown host")")
    }
    guard data.count <= Self.byteLimit, CompanyLogo.canDraw(data) else {
      throw QMError.message("The company logo is not a supported image.")
    }
    return data
  }
}

/// A company logo drawn as supplied, bitmap or SVG, fitted inside whatever frame it is given.
struct CompanyLogo: View {
  let data: Data

  @MainActor
  static func canDraw(_ data: Data) -> Bool {
    UIImage(data: data) != nil || SVGView(data: data).svg != nil
  }

  var body: some View {
    if let bitmap = UIImage(data: data) {
      Image(uiImage: bitmap).resizable().scaledToFit()
    } else {
      SVGView(data: data)
    }
  }
}
