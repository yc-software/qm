import SwiftUI

@MainActor @Observable
final class NativePeopleSearchModel {
  let client: APIClient
  var query = "" {
    didSet {
      guard query != oldValue else { return }
      loader.cancel()
      matches = []
      error = nil
      completed = false
      loader.loading = searchable
    }
  }
  private var searchable: Bool {
    query.trimmingCharacters(in: .whitespacesAndNewlines).count >= 2
  }
  private(set) var matches: [DirectoryPerson] = []
  private(set) var error: String?
  private(set) var completed = false
  private let loader = LoadGuard()
  var searching: Bool { loader.loading }

  init(client: APIClient) { self.client = client }

  func cancel() { loader.cancel() }

  func search() async {
    guard !Task.isCancelled else { return }
    let query = self.query
    matches = []
    error = nil
    completed = false
    guard searchable else {
      loader.cancel()
      return
    }
    await loader.run {
      try await Task.sleep(for: .milliseconds(250))
      return try await client.fetch(
        "api/directory/resolve", query: [.init(name: "q", value: query)]) as DirectoryMatches
    } apply: { result in
      matches = result.matches
      completed = true
    } failed: {
      error = $0.localizedDescription
    }
  }
}

struct NativePeopleSearchLoading: View {
  let label: String
  @ScaledMetric(relativeTo: .body) private var avatarSize: CGFloat = 32

  var body: some View {
    NativeLoadingSection(label: label, spacing: 16) {
      VStack(spacing: 18) {
        ForEach(0..<3) { row in
          HStack(spacing: 12) {
            Circle().fill(QMTheme.ink.opacity(0.10))
              .frame(width: avatarSize, height: avatarSize)
            VStack(alignment: .leading, spacing: 8) {
              NativeSkeletonLine(fraction: [0.64, 0.49, 0.72][row])
              NativeSkeletonLine(fraction: [0.82, 0.68, 0.56][row], height: 7)
                .opacity(0.6)
            }
          }
          .modifier(NativeLoadingPulse(phaseOffset: Double(row) * 0.15))
        }
      }
    }
    .padding(.vertical, 8)
  }
}

struct NativeListLoading: View {
  let label: String
  var rows: [[CGFloat]] = [[0.52, 0.68], [0.67, 0.68], [0.43, 0.68]]
  @ScaledMetric(relativeTo: .headline) private var titleHeight: CGFloat = 13
  @ScaledMetric(relativeTo: .caption) private var detailHeight: CGFloat = 8

  var body: some View {
    NativeLoadingSection(label: label) {
      VStack(spacing: 0) {
        ForEach(rows.indices, id: \.self) { row in
          VStack(alignment: .leading, spacing: 8) {
            ForEach(rows[row].indices, id: \.self) { line in
              NativeSkeletonLine(
                fraction: rows[row][line], height: line == 0 ? titleHeight : detailHeight)
            }
          }
          .padding(.vertical, 12)
          .modifier(NativeLoadingPulse(phaseOffset: Double(row) * 0.15))
          if row < rows.count - 1 { Divider() }
        }
      }
    }
    .padding(.vertical, 8)
  }
}
