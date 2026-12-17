import SwiftMath
import SwiftUI

enum MessageMath {
  private static let delimiters: [(open: String, close: String, display: Bool)] = [
    ("$$", "$$", true), ("\\[", "\\]", true), ("\\(", "\\)", false),
  ]

  static func markdown(_ text: String) -> String {
    guard text.contains("$$") || text.contains("\\[") || text.contains("\\(") else { return text }
    var out = ""
    var prose = ""
    var fence: String?
    for line in text.split(separator: "\n", omittingEmptySubsequences: false) {
      let marker = fenceMarker(line)
      if let open = fence {
        out += line
        out += "\n"
        if let marker, marker.hasPrefix(open), line.trimmingCharacters(in: .whitespaces) == marker {
          fence = nil
        }
      } else if let marker {
        out += replacingMath(prose)
        out += line
        out += "\n"
        prose = ""
        fence = marker
      } else {
        prose += line
        prose += "\n"
      }
    }
    return String((out + replacingMath(prose)).dropLast())
  }

  static func latex(_ url: URL) -> (latex: String, display: Bool)? {
    guard url.scheme == "qm-math", let mode = url.host(), ["display", "inline"].contains(mode),
      let latex = String(url.path(percentEncoded: true).dropFirst()).removingPercentEncoding
    else { return nil }
    return (latex, mode == "display")
  }

  static func image(_ latex: String, display: Bool, fontSize: CGFloat) -> Image? {
    let (error, image) = MTMathImage(
      latex: latex, fontSize: fontSize, textColor: .black,
      labelMode: display ? .display : .text, textAlignment: .left
    ).asImage()
    guard error == nil, let image, let cgImage = image.cgImage else { return nil }
    return Image(cgImage, scale: image.scale, label: Text(latex)).renderingMode(.template)
  }

  private static func parses(_ latex: String) -> Bool {
    var error: NSError?
    return MTMathListBuilder.build(fromString: latex, error: &error) != nil && error == nil
  }

  private static func fenceMarker(_ line: Substring) -> String? {
    let trimmed = line.drop { $0 == " " }
    guard line.count - trimmed.count <= 3, let first = trimmed.first, first == "`" || first == "~"
    else { return nil }
    let marker = trimmed.prefix { $0 == first }
    return marker.count >= 3 ? String(marker) : nil
  }

  private static func replacingMath(_ prose: String) -> String {
    var out = ""
    var rest = Substring(prose)
    while let first = rest.first {
      if first == "`" {
        let ticks = rest.prefix { $0 == "`" }
        let after = rest.dropFirst(ticks.count)
        let end =
          after.range(of: ticks)?.upperBound ?? rest.index(rest.startIndex, offsetBy: ticks.count)
        out += rest[..<end]
        rest = rest[end...]
        continue
      }
      if first == "\\", rest.dropFirst().first == "\\" {
        out += rest.prefix(2)
        rest = rest.dropFirst(2)
        continue
      }
      if let delimiter = delimiters.first(where: { rest.hasPrefix($0.open) }),
        let close = rest.dropFirst(delimiter.open.count).range(of: delimiter.close)
      {
        let body = rest[
          rest.index(rest.startIndex, offsetBy: delimiter.open.count)..<close.lowerBound]
        let latex = body.trimmingCharacters(in: .whitespacesAndNewlines)
        if !latex.isEmpty, !(delimiter.open == "$$" && body.contains("$")),
          parses(latex),
          let encoded = latex.addingPercentEncoding(withAllowedCharacters: .alphanumerics)
        {
          let link = "![](qm-math://\(delimiter.display ? "display" : "inline")/\(encoded))"
          out += delimiter.display ? "\n\n\(link)\n\n" : link
          rest = rest[close.upperBound...]
          continue
        }
      }
      out.append(first)
      rest = rest.dropFirst()
    }
    return out
  }
}

struct NativeMathBlock: View {
  let latex: String

  var body: some View {
    if let image = MessageMath.image(latex, display: true, fontSize: 19) {
      ViewThatFits(in: .horizontal) {
        image.frame(maxWidth: .infinity)
        ScrollView(.horizontal) { image }
      }
      .foregroundStyle(QMTheme.ink)
      .padding(.vertical, 4)
    } else {
      Text(latex).font(.system(.body, design: .monospaced)).foregroundStyle(.red)
    }
  }
}
