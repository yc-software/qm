import SwiftUI

struct NativeSpendReport: Decodable {
  struct Amount: Decodable { let costUsd: Double }
  struct Background: Decodable {
    let costUsd: Double
    let sources: [String: Amount]
  }
  struct Scope: Decodable, Identifiable {
    let scopeId: String
    let displayName: String
    let costUsd: Double
    let live: Amount
    let background: Background
    var id: String { scopeId }
    var split: String {
      (["Live \(live.costUsd.usd)"]
        + NativeSpendReport.sources.compactMap { key, label in
          background.sources[key].flatMap { $0.costUsd > 0 ? "\(label) \($0.costUsd.usd)" : nil }
        }).joined(separator: " · ")
    }
  }
  struct Cron: Decodable, Identifiable {
    struct Info: Decodable {
      let title: String?
      let message: String?
      let action: String?
    }
    let cronId: String
    let scopeId: String
    let scopeName: String
    let owned: Bool
    let costUsd: Double
    let info: Info?
    var id: String { cronId }
    var title: String {
      [info?.title, info?.message, info?.action].lazy.compactMap {
        $0?.trimmingCharacters(in: .whitespacesAndNewlines)
      }.first { !$0.isEmpty } ?? "Cron \(cronId.prefix(8))"
    }
  }
  struct Model: Decodable, Identifiable {
    let model: String?
    let calls: Int
    let tokens: Int
    let costUsd: Double
    var id: String { model ?? "" }
  }
  static let sources = [
    ("cron", "Crons"), ("loop", "Loops"), ("swarm", "Swarms"), ("webhook", "Webhooks"),
    ("monitor", "Monitors"),
  ]
  let people: [Scope]
  let scopes: [Scope]
  let crons: [Cron]
  let models: [Model]

  static func spaceName(_ scopeId: String, _ name: String) -> String {
    switch ScopeKind(scopeId: scopeId) {
    case .personal: "Personal"
    case .channel where !name.isEmpty: "#\(name)"
    case .group where name.isEmpty: "Group DM"
    default: name.isEmpty ? scopeId : name
    }
  }
}

extension Double {
  fileprivate var usd: String { formatted(.currency(code: "USD").precision(.fractionLength(2))) }
}

struct NativeSpendView: View {
  let client: APIClient
  @State private var days = 30
  @State private var report: NativeSpendReport?
  @State private var error: String?

  var body: some View {
    QMList {
      Picker("Window", selection: $days) {
        ForEach([7, 30, 90], id: \.self) { Text("\($0)d").tag($0) }
      }.pickerStyle(.segmented)
      if let error { Text(error).foregroundStyle(.red) }
      if let report {
        Section("Totals") {
          LabeledContent("Yours", value: (report.people.first?.costUsd ?? 0).usd)
          LabeledContent("Shared spaces", value: report.scopes.reduce(0) { $0 + $1.costUsd }.usd)
        }
        Section {
          ForEach(report.scopes) { scope in
            row(
              NativeSpendReport.spaceName(scope.scopeId, scope.displayName),
              detail: scope.split,
              cost: scope.costUsd)
          }
          if report.scopes.isEmpty { empty("No shared-space spend in this window.") }
        } header: {
          Text("By shared space")
        } footer: {
          Text("Work in a channel or group DM is billed to that space, not to whoever asked.")
        }
        cronSection(
          "Your crons", report.crons.filter { $0.info != nil && $0.owned },
          empty: "None of your crons ran in this window.")
        cronSection(
          "Crons others made", report.crons.filter { $0.info != nil && !$0.owned },
          empty: "No crons from others ran in this window.")
        if report.crons.contains(where: { $0.info == nil }) {
          cronSection("Deleted or private crons", report.crons.filter { $0.info == nil }, empty: "")
        }
        Section("By model") {
          ForEach(report.models) { model in
            row(
              model.model ?? "Unknown model",
              detail:
                "\(model.calls.formatted()) calls · \(model.tokens.formatted()) tokens",
              cost: model.costUsd)
          }
          if report.models.isEmpty { empty("No model calls in this window.") }
        }
        Text(
          "Amounts are QM's estimates at each model's list price, so your organization's bill can differ."
        ).font(.caption).foregroundStyle(.secondary)
      } else if error == nil {
        NativeCollectionLoading(label: "Loading spend", symbol: "dollarsign.circle")
      }
    }
    .navigationTitle("My spend").navigationBarTitleDisplayMode(.inline)
    .scrollContentBackground(.hidden).background(QMTheme.paper)
    .task(id: days) { await load() }
    .refreshable { await load() }
  }

  private func cronSection(_ title: String, _ crons: [NativeSpendReport.Cron], empty text: String)
    -> some View
  {
    Section(title) {
      ForEach(crons) { cron in
        row(
          cron.title, detail: NativeSpendReport.spaceName(cron.scopeId, cron.scopeName),
          cost: cron.costUsd)
      }
      if crons.isEmpty { empty(text) }
    }
  }

  private func row(_ title: String, detail: String, cost: Double) -> some View {
    LabeledContent {
      Text(cost.usd).monospacedDigit()
    } label: {
      Text(title)
      Text(detail)
    }
  }

  private func empty(_ text: String) -> some View {
    Text(text).foregroundStyle(.secondary)
  }

  private func load() async {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = .gmt
    let tomorrow = calendar.date(byAdding: .day, value: 1, to: calendar.startOfDay(for: .now))!
    let from = calendar.date(byAdding: .day, value: -days, to: tomorrow)!
    var style = Date.ISO8601FormatStyle().year().month().day()
    style.timeZone = .gmt
    do {
      let result: NativeSpendReport = try await client.fetch(
        "api/spend",
        query: [
          .init(name: "from", value: from.formatted(style)),
          .init(name: "to", value: tomorrow.formatted(style)),
          .init(name: "bucket", value: days > 62 ? "week" : "day"),
        ])
      report = result
      error = nil
    } catch is CancellationError {
    } catch { self.error = error.localizedDescription }
  }
}
