import Foundation

struct StreamEvent {
  let type: String
  var name: String? = nil
  var value: Value? = nil
  var run: Run? = nil

  struct Value: Decodable {
    let offset: Int?
    let startOffset: Int?
    let delta: String?
    let step: String?
    let index: Int?
  }
}

extension StreamEvent: Decodable {
  private enum CodingKeys: String, CodingKey { case type, name, value }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    type = try container.decode(String.self, forKey: .type)
    name = try container.decodeIfPresent(String.self, forKey: .name)
    value = try container.decodeIfPresent(Value.self, forKey: .value)
    run = try name == "run" ? container.decodeIfPresent(Run.self, forKey: .value) : nil
  }
}

struct StreamText {
  private(set) var text = ""
  private(set) var isFinalReply = false
  private(set) var startOffset = 0
  private(set) var reasoning: [RunReasoning] = []
  private var utf16Offset = 0
  private var attempt: Int?
  private var textBlockOffset: Int?
  private var textPosition: Int?
  private var reasoningPositions: [String: Int] = [:]
  private var nextPosition = 0

  var reasoningAfterText: Set<String> {
    guard let textPosition else { return [] }
    return Set(reasoningPositions.filter { $0.value > textPosition }.map(\.key))
  }

  mutating func apply(_ run: Run) {
    if let attempt = run.attempt, attempt != self.attempt {
      self = StreamText()
      self.attempt = attempt
    }
    let lastText = run.activity?.last {
      $0.presentationRole == "text_start" || $0.presentationRole == "text"
    }
    if lastText?.presentationRole == "text" { textPosition = nil }
    if let marker = run.activity?.last(where: { $0.presentationRole == "text_start" }),
      case .number(let offset) = marker.details?["streamOffset"]
    {
      let offset = NSDecimalNumber(decimal: offset).intValue
      if textBlockOffset != offset {
        textBlockOffset = offset
        textPosition = nil
      }
    }
    for block in run.reasoning ?? [] { mergeReasoning(block, offset: 0) }
    if let reply = run.finalReply {
      text = reply
      isFinalReply = true
      startOffset = 0
      utf16Offset = reply.utf16.count
      textPosition = nil
      if !reply.isEmpty { recordTextPosition() }
    } else if let partial = run.partial {
      text = partial
      isFinalReply = false
      startOffset = run.partialStartOffset ?? 0
      utf16Offset = startOffset + partial.utf16.count
      if lastText?.presentationRole == "text" {
        textPosition = nil
      } else if utf16Offset > (textBlockOffset ?? startOffset) {
        recordTextPosition()
      }
    }
    if let activity = run.activity {
      let persisted = Set(activity.compactMap(\.reasoningID))
      reasoning.removeAll { persisted.contains($0.id) }
    }
  }

  mutating func apply(_ event: StreamEvent) throws {
    if let run = event.run {
      apply(run)
    } else if event.name == "reasoning", let value = event.value, let step = value.step,
      let index = value.index, let offset = value.offset, let delta = value.delta
    {
      mergeReasoning(RunReasoning(step: step, index: index, text: delta), offset: offset)
    } else if event.name == "delta", let offset = event.value?.offset,
      let delta = event.value?.delta
    {
      let retainedStart = max(startOffset, event.value?.startOffset ?? 0)
      guard offset >= 0, offset <= max(utf16Offset, retainedStart) else {
        throw QMError.message("Reconnecting to the response…")
      }
      if retainedStart > startOffset {
        text = String(decoding: text.utf16.dropFirst(retainedStart - startOffset), as: UTF16.self)
        startOffset = retainedStart
        utf16Offset = max(utf16Offset, retainedStart)
      }
      let incoming = Array(delta.utf16)
      let overlap = utf16Offset - offset
      if overlap < incoming.count {
        let suffix = incoming.dropFirst(overlap)
        text.append(String(decoding: suffix, as: UTF16.self))
        utf16Offset += suffix.count
        recordTextPosition()
      }
    }
  }

  private mutating func mergeReasoning(_ block: RunReasoning, offset: Int) {
    let index = reasoning.firstIndex { $0.id == block.id }
    let current = index.map { reasoning[$0].text } ?? ""
    guard offset >= 0, offset <= current.utf16.count else { return }
    let text = String(decoding: current.utf16.prefix(offset), as: UTF16.self) + block.text
    guard text.utf16.count > current.utf16.count else { return }
    let updated = RunReasoning(step: block.step, index: block.index, text: text)
    if let index {
      reasoning[index] = updated
    } else {
      reasoning.removeAll { $0.step != block.step }
      reasoningPositions = reasoningPositions.filter { key, _ in reasoning.contains { $0.id == key }
      }
      reasoningPositions[block.id] = nextPosition
      nextPosition += 1
      reasoning.append(updated)
    }
  }

  private mutating func recordTextPosition() {
    guard textPosition == nil else { return }
    if textBlockOffset == nil { textBlockOffset = startOffset }
    textPosition = nextPosition
    nextPosition += 1
  }
}
