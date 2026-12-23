import SwiftUI

extension Approval {
  struct ToolCall {
    let tool: String
    let via: String?
    let arguments: [String: NativeActivityValue]
    var line: String { via.map { "\($0) / \(tool)" } ?? tool }
  }

  struct Field: Identifiable {
    let id: String
    let label: String
    let text: String
    let block: Bool
    var literal = false
  }

  struct Arguments {
    private(set) var fields: [Field] = []
    private(set) var empty: [String] = []

    init(_ values: [String: NativeActivityValue]) {
      add(values, path: [])
      fields.sort { ($0.block ? 1 : 0, $0.label) < ($1.block ? 1 : 0, $1.label) }
    }

    var preview: String {
      let said = fields.filter { !$0.literal }
      let texts = said.filter(\.block)
      return (texts.isEmpty ? said : texts).map(\.text).joined(separator: " · ")
    }

    private mutating func add(_ values: [String: NativeActivityValue], path: [String]) {
      for (key, value) in values.sorted(by: { $0.key < $1.key }) {
        let keys = path + [key]
        let id = keys.joined(separator: "\n")
        let label = keys.map(Approval.words).joined(separator: " › ")
        switch value {
        case .null:
          empty.append(label)
        case .string(let text):
          if text.isEmpty {
            empty.append(label)
          } else {
            fields.append(Field(id: id, label: label, text: text, block: !Self.short(text)))
          }
        case .number, .bool:
          fields.append(
            Field(id: id, label: label, text: value.formatted, block: false, literal: true))
        case .object(let nested):
          if nested.isEmpty {
            empty.append(label)
          } else if keys.count < 4 {
            add(nested, path: keys)
          } else {
            fields.append(
              Field(id: id, label: label, text: value.formatted, block: true, literal: true))
          }
        case .array(let items):
          let scalars = items.compactMap { item -> String? in
            switch item {
            case .object, .array: return nil
            default: return item.formatted
            }
          }
          let joined = scalars.joined(separator: ", ")
          if items.isEmpty {
            empty.append(label)
          } else if scalars.count == items.count, Self.short(joined) {
            fields.append(Field(id: id, label: label, text: joined, block: false))
          } else {
            fields.append(
              Field(id: id, label: label, text: value.formatted, block: true, literal: true))
          }
        }
      }
    }

    private static func short(_ text: String) -> Bool {
      text.count <= 64 && !text.contains("\n")
    }
  }

  struct Row: Identifiable {
    let approval: Approval
    let heading: String
    let preview: String
    let tool: String?
    let asker: String?
    var id: String { approval.id }
  }

  struct Batch {
    let rows: [Row]
    let titled: Bool
    let common: String?

    init(_ approvals: [Approval]) {
      let mixed = Set(approvals.map(\.asker)).count > 1
      let rows = approvals.map { approval -> Row in
        let call = approval.toolCall
        return Row(
          approval: approval, heading: approval.heading,
          preview: call.map { Arguments($0.arguments).preview } ?? approval.command,
          tool: call?.tool, asker: mixed ? approval.subagent : nil)
      }
      self.rows = rows
      titled =
        mixed || Set(rows.map(\.heading)).count > 1 || rows.contains { $0.preview.isEmpty }
      let purpose = approvals.first?.purpose?.trimmingCharacters(in: .whitespacesAndNewlines)
      common = purpose.flatMap { purpose in
        !purpose.isEmpty && rows.allSatisfy { $0.heading == purpose } ? purpose : nil
      }
    }
  }

  var asker: String? { subagent == nil ? nil : sessionId ?? subagent }

  var toolCall: ToolCall? {
    if let strictToolGrant {
      guard case .object(let input)? = strictToolGrant.proposedInput else { return nil }
      return ToolCall(tool: command, via: nil, arguments: input)
    }
    guard let call, case .object(let input)? = call.input else { return nil }
    if let tool = input["tool"]?.string, case .object(let arguments)? = input["arguments"],
      input.keys.allSatisfy({ ["operation", "tool", "arguments"].contains($0) })
    {
      return ToolCall(tool: tool, via: call.tool, arguments: arguments)
    }
    return ToolCall(tool: call.tool, via: nil, arguments: input)
  }

  var heading: String {
    let summary = summary?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if let purpose = purpose?.trimmingCharacters(in: .whitespacesAndNewlines), !purpose.isEmpty {
      return purpose
    }
    if strictToolGrant != nil { return Self.sentence(Self.words(command)) }
    if !summary.isEmpty, summary != call?.tool { return summary }
    if let toolCall { return Self.sentence(Self.words(toolCall.tool)) }
    return summary.isEmpty ? "Run a command" : summary
  }

  var notes: [String] {
    var notes: [String] = []
    if let matched, !matched.isEmpty, !command.contains(matched) {
      notes.append("Matched \(matched)")
    }
    if let reason, !reason.isEmpty { notes.append(Self.sentence(reason) + ".") }
    return notes
  }

  func grantNote(_ scope: String, count: Int) -> (covers: String?, text: String) {
    if scope == "once" {
      return (nil, count > 1 ? "Only these exact requests." : "Only this exact request.")
    }
    if isCredential { return (nil, "Stays available here until you revoke it in Keychain.") }
    let reach =
      scope == "session"
      ? "in this session."
      : (["in any session.", grantCaution, "Revoke in Settings on the web."] as [String?])
        .compactMap { $0 }.joined(separator: " ")
    return (grantCovers, "\(grantCovers == nil ? "Won’t" : "won’t") ask again \(reach)")
  }

  static func words(_ key: String) -> String {
    key.replacingOccurrences(of: "_", with: " ").replacingOccurrences(of: "-", with: " ")
      .trimmingCharacters(in: .whitespaces)
  }

  static func sentence(_ text: String) -> String {
    text.prefix(1).uppercased() + text.dropFirst()
  }

  static func eyebrow(_ approvals: [Approval]) -> (asker: String?, text: String) {
    let count = approvals.count
    if let asker = approvals.first?.subagent, Set(approvals.map(\.asker)).count == 1 {
      return (asker, count > 1 ? "needs your approval for \(count) calls" : "needs your approval")
    }
    return (nil, count > 1 ? "\(count) calls need your approval" : "Needs your approval")
  }

  static func offeredScopes(_ approvals: [Approval]) -> [String] {
    let units = Set(approvals.map(\.grantCovers))
    if units.count > 1 || (approvals.count > 1 && units.contains(String?.none)) {
      return ["once"]
    }
    return ["once"]
      + ["session", "always"].filter { scope in approvals.allSatisfy { $0.allows(scope) } }
  }

  static func scopeLabel(_ scope: String) -> String {
    scope == "always" ? "Always" : scope == "session" ? "This session" : "Once"
  }

  static func approveLabel(_ count: Int, scope: String, short: Bool = false) -> String {
    if short, scope != "once" { return scope == "always" ? "Always approve" : "Approve session" }
    let all = count > 1 ? " all \(count)" : ""
    if scope == "always" { return "Always approve\(all)" }
    return "Approve\(all)\(scope == "session" ? " for this session" : "")"
  }

  static func verdict(approved: Bool, scope: String?) -> String {
    guard approved else { return "Declined" }
    if scope == "always" { return "Always approved" }
    return scope == "session" ? "Approved for this session" : "Approved"
  }
}

struct NativeApprovalReceipt: Equatable {
  let id = UUID()
  let approved: Bool
  let scope: String
  let text: String

  init(_ approvals: [Approval], approved: Bool, scope: String) {
    self.approved = approved
    self.scope = scope
    text = approvals.count == 1 ? approvals[0].heading : "\(approvals.count) calls"
  }

  var verdict: String { Approval.verdict(approved: approved, scope: scope) }
}

struct NativeApprovalReceiptRow: View {
  let receipt: NativeApprovalReceipt

  var body: some View {
    HStack(spacing: 8) {
      Image(systemName: receipt.approved ? "checkmark.circle.fill" : "circle")
        .foregroundStyle(receipt.approved ? Color.green : Color.secondary)
        .accessibilityHidden(true)
      Text(receipt.verdict).fontWeight(.semibold)
      Text(receipt.text).foregroundStyle(.secondary).lineLimit(1)
    }
    .font(.footnote)
    .accessibilityElement(children: .combine)
    .accessibilityIdentifier("approvalReceipt")
  }
}

struct NativeApprovalPill: View {
  let title: String
  var prominent = true
  @Environment(\.isEnabled) private var enabled

  var body: some View {
    Text(title).font(.subheadline.weight(.semibold)).lineLimit(1).minimumScaleFactor(0.75)
      .foregroundStyle(prominent ? QMTheme.paper : QMTheme.ink)
      .padding(.horizontal, 14).padding(.vertical, 5).frame(minHeight: 34)
      .background(prominent ? QMTheme.ink : QMTheme.ink.opacity(0.06), in: Capsule())
      .overlay {
        if !prominent { Capsule().strokeBorder(QMTheme.border, lineWidth: 1) }
      }
      .opacity(enabled ? 1 : 0.4)
      .frame(minHeight: 44).contentShape(Rectangle())
  }
}

/// Ignores taps for half a second after it appears or what it acts on changes, so a tap
/// aimed at the button it replaced cannot approve, decline or stop something unseen.
struct NativeSteadyButton<Target: Equatable, Label: View>: View {
  let target: Target
  let action: () -> Void
  @ViewBuilder let label: Label
  @State private var steady: Target?

  var body: some View {
    Button {
      if steady == target { action() }
    } label: {
      label
    }
    .task(id: target) {
      do { try await Task.sleep(for: .milliseconds(500)) } catch { return }
      steady = target
    }
  }
}

extension CoordinateSpaceProtocol where Self == NamedCoordinateSpace {
  static var conversationBar: NamedCoordinateSpace { .named("conversationBar") }
}

private struct NativeApprovalBlock: View {
  let text: String
  let monospaced: Bool
  @State private var height: CGFloat = 0

  var body: some View {
    ScrollView {
      Text(text)
        .font(monospaced ? .system(.footnote, design: .monospaced) : .subheadline)
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 12).padding(.vertical, 9)
        .onGeometryChange(for: CGFloat.self) {
          $0.size.height
        } action: { measured in
          height = measured
        }
    }
    .scrollBounceBehavior(.basedOnSize)
    .frame(height: min(height, 200))
    .background(QMTheme.ink.opacity(0.045), in: RoundedRectangle(cornerRadius: 10))
  }
}

struct NativeApprovalCard: View {
  let approvals: [Approval]
  @Binding var scope: String
  let viewport: CGFloat
  let approves: Bool
  let declining: Bool
  let busy: Bool
  let decide: (_ approvals: [Approval], _ approved: Bool, _ scope: String) -> Void
  @State private var opened = Set<String>()
  @State private var contentHeight: CGFloat = 0
  @State private var restOfBar: CGFloat = 0
  @ScaledMetric(relativeTo: .footnote) private var numberWidth: CGFloat = 14
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  var body: some View {
    let granted = scope
    let scrollsHeader = dynamicTypeSize.isAccessibilitySize
    return VStack(alignment: .trailing, spacing: 4) {
      if !scrollsHeader { header }
      ScrollView {
        VStack(alignment: .leading, spacing: 4) {
          if scrollsHeader { header }
          content
        }
        .onGeometryChange(for: CGFloat.self) {
          $0.size.height
        } action: { height in
          contentHeight = height
        }
      }
      .scrollBounceBehavior(.basedOnSize)
      .frame(height: min(contentHeight, max(44, min(620, viewport - restOfBar))))
      .onGeometryChange(for: CGFloat.self) { region in
        (region.bounds(of: .conversationBar)?.height ?? region.size.height) - region.size.height
      } action: { rest in
        if abs(rest - restOfBar) >= 0.5 { restOfBar = rest }
      }
      if approves {
        NativeSteadyButton(target: approvals.map(\.id)) {
          decide(approvals, true, granted)
        } label: {
          NativeApprovalPill(title: Approval.approveLabel(approvals.count, scope: granted))
        }
        .buttonStyle(.plain)
        .disabled(busy)
        .accessibilityIdentifier("approvalApprove")
      }
    }
    .opacity(declining ? 0.8 : 1)
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("approvalCard")
  }

  private var content: some View {
    VStack(alignment: .leading, spacing: 0) {
      if approvals.count == 1, let approval = approvals.first {
        title(approval.heading)
        detail(approval)
      } else {
        rows
      }
      grant
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private var header: some View {
    let eyebrow = Approval.eyebrow(approvals)
    let batch = approvals.count > 1
    return AdaptiveRow(alignment: .firstTextBaseline, spacing: 10) {
      AdaptiveRow(alignment: .firstTextBaseline, spacing: 10) {
        led(eyebrow.asker, eyebrow.text)
          .font(batch ? .subheadline : .footnote).fontWeight(batch ? .semibold : .medium)
          .foregroundStyle(batch ? QMTheme.ink : Color.secondary)
          .fixedSize(horizontal: false, vertical: true)
          .layoutPriority(1)
          .accessibilityIdentifier("approvalEyebrow")
        if !batch, let tool = approvals.first?.toolCall?.line {
          Text(tool).font(.system(.caption, design: .monospaced)).foregroundStyle(.secondary)
            .lineLimit(1).truncationMode(.middle)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      Button {
        decide(approvals, false, "once")
      } label: {
        Text(batch ? "Decline all" : "Decline").font(.footnote).foregroundStyle(.secondary)
          .contentShape(Rectangle().inset(by: -12))
      }
      .buttonStyle(.plain)
      .disabled(busy)
      .layoutPriority(2)
      .accessibilityIdentifier("approvalDecline")
    }
  }

  private func led(_ lead: String?, _ rest: String, font: Font? = nil) -> Text {
    var emphasis = AttributedString(lead.map { "\($0) " } ?? "")
    emphasis.foregroundColor = QMTheme.ink
    emphasis.font = font
    return Text(emphasis + AttributedString(rest))
  }

  private func title(_ text: String) -> some View {
    Text(text).font(.title3.weight(.semibold))
      .fixedSize(horizontal: false, vertical: true)
      .padding(.top, 8).padding(.bottom, 12)
      .accessibilityAddTraits(.isHeader)
      .accessibilityIdentifier("approvalTitle")
  }

  @ViewBuilder private func detail(_ approval: Approval) -> some View {
    if let call = approval.toolCall {
      let arguments = Approval.Arguments(call.arguments)
      Grid(alignment: .topLeading, horizontalSpacing: 16, verticalSpacing: 6) {
        ForEach(arguments.fields) { field in
          GridRow {
            Text(field.label).font(.footnote).foregroundStyle(.secondary).lineLimit(1)
              .frame(maxWidth: 112, alignment: .leading)
              .fixedSize(horizontal: true, vertical: false)
              .padding(.top, field.block ? 9 : 2)
            if field.block {
              NativeApprovalBlock(text: field.text, monospaced: field.literal)
            } else {
              Text(field.text).font(.subheadline)
                .foregroundStyle(field.literal ? Color.secondary : QMTheme.ink)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
          }
        }
      }
      if !arguments.empty.isEmpty {
        note("Sent empty: \(arguments.empty.joined(separator: ", "))")
      }
    } else {
      NativeApprovalBlock(text: approval.command, monospaced: true)
      ForEach(approval.notes, id: \.self) { note($0) }
    }
  }

  private func note(_ text: String) -> some View {
    Text(text).font(.footnote).foregroundStyle(.secondary)
      .fixedSize(horizontal: false, vertical: true)
      .padding(.top, 8)
  }

  @ViewBuilder private var grant: some View {
    let scopes = Approval.offeredScopes(approvals)
    if scopes.count > 1, let first = approvals.first {
      let note = first.grantNote(scope, count: approvals.count)
      VStack(alignment: .leading, spacing: 8) {
        Picker("How long this approval lasts", selection: $scope) {
          ForEach(scopes, id: \.self) { Text(Approval.scopeLabel($0)).tag($0) }
        }
        .pickerStyle(.segmented)
        .fixedSize()
        .disabled(busy || declining)
        .accessibilityIdentifier("approvalScope")
        led(note.covers, note.text, font: .footnote.weight(.medium))
          .font(.footnote).foregroundStyle(.secondary)
          .fixedSize(horizontal: false, vertical: true)
          .accessibilityIdentifier("approvalScopeNote")
      }
      .padding(.top, 14)
    }
  }

  @ViewBuilder private var rows: some View {
    let batch = Approval.Batch(approvals)
    if let common = batch.common { title(common) }
    VStack(alignment: .leading, spacing: 0) {
      ForEach(Array(batch.rows.enumerated()), id: \.element.id) { index, row in
        if index > 0 { Rectangle().fill(QMTheme.border).frame(height: 1) }
        rowView(row, index: index, titled: batch.titled)
      }
    }
    .padding(.top, 6)
  }

  private func rowView(_ row: Approval.Row, index: Int, titled: Bool) -> some View {
    let open = opened.contains(row.id)
    return VStack(alignment: .leading, spacing: 0) {
      AdaptiveRow(alignment: .top, spacing: 2) {
        Button {
          if open { opened.remove(row.id) } else { opened.insert(row.id) }
        } label: {
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text("\(index + 1)").font(.footnote).monospacedDigit().foregroundStyle(.secondary)
              .frame(width: numberWidth, alignment: .leading)
            NativeDisclosureChevron(expanded: open)
            VStack(alignment: .leading, spacing: 2) {
              if titled {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                  Text(row.heading).font(.subheadline.weight(.semibold))
                    .lineLimit(open ? nil : 1)
                  if let asker = row.asker {
                    Text(asker).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                  }
                }
              }
              HStack(alignment: .firstTextBaseline, spacing: 8) {
                if titled, let tool = row.tool {
                  Text(tool).font(.system(.caption2, design: .monospaced))
                    .foregroundStyle(.secondary).lineLimit(1)
                }
                if !open || !titled {
                  Text(row.preview).font(.subheadline).lineLimit(1)
                    .foregroundStyle(titled || open ? Color.secondary : QMTheme.ink)
                }
              }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
          }
          .padding(.vertical, 8)
          .frame(minHeight: 44)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(open ? "Expanded" : "Collapsed")
        .accessibilityIdentifier("approvalRow-\(row.id)")
        HStack(spacing: 2) {
          rowDecision(row, approved: true)
          rowDecision(row, approved: false)
        }
      }
      if open { detail(row.approval).padding(.leading, 24).padding(.bottom, 12) }
    }
  }

  private func rowDecision(_ row: Approval.Row, approved: Bool) -> some View {
    Button {
      decide([row.approval], approved, "once")
    } label: {
      Image(systemName: approved ? "checkmark" : "xmark").font(.footnote.weight(.semibold))
        .foregroundStyle(.secondary)
        .frame(minWidth: 40, minHeight: 44)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(busy)
    .accessibilityLabel("\(approved ? "Approve" : "Decline") \(row.heading)")
    .accessibilityIdentifier("approvalRow\(approved ? "Approve" : "Decline")-\(row.id)")
  }
}
