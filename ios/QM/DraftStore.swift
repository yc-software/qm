import CryptoKit
import SwiftUI
import os

struct DraftStore {
  static let newChat = "new-chat"
  let account: String
  let thread: String
  private let epoch: UUID
  private static let epochs = OSAllocatedUnfairLock(initialState: [String: UUID]())
  init(account: String, thread: String) {
    self.account = account
    self.thread = thread
    epoch = Self.epochs.withLock { epochs in
      let value = epochs[account] ?? UUID()
      epochs[account] = value
      return value
    }
  }

  struct Record: Codable {
    var text: String = ""
    var pending: PendingSend?
    var conversation: Conversation?
    var attachments: [UploadAttachment]?
    var inbox: NativeInboxDraft?
    var runtime: RuntimeSelection?
    var mentions: SavedMentions?
    var isEmpty: Bool { text.isEmpty && (attachments ?? []).isEmpty }
  }

  private static func hashKey(_ value: String) -> String {
    SHA256.hash(data: Data(value.utf8)).hex
  }

  private static func directory(_ account: String) -> URL {
    URL.applicationSupportDirectory.appendingPathComponent("Drafts/\(hashKey(account))")
  }

  var file: URL {
    Self.directory(account).appendingPathComponent(Self.hashKey(thread) + ".json")
  }

  func read() -> Record {
    (try? Self.load(file)) ?? Record()
  }

  private static func load(_ file: URL) throws -> Record? {
    let data: Data
    do {
      data = try Data(contentsOf: file)
    } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
      return nil
    } catch {
      Log.drafts.failure("Reading draft", error)
      throw error
    }
    do {
      return try JSONDecoder().decode(Record.self, from: data)
    } catch {
      setAside(file, error)
      throw error
    }
  }

  private static func setAside(_ file: URL, _ error: Error) {
    let stamp = Int(Date().timeIntervalSince1970 * 1000)
    let destination = file.appendingPathExtension("corrupt-\(stamp)")
    Log.drafts.error(
      "Unreadable draft moved to \(destination.lastPathComponent, privacy: .public): \(String(describing: error), privacy: .public)"
    )
    do {
      try FileManager.default.moveItem(at: file, to: destination)
    } catch {
      Log.drafts.error("Could not set aside an unreadable draft: \(error, privacy: .public)")
    }
  }

  private static func records(_ account: String) -> [URL] {
    let files =
      (try? FileManager.default.contentsOfDirectory(
        at: directory(account), includingPropertiesForKeys: nil)) ?? []
    return files.filter { $0.pathExtension == "json" }
  }

  func write(_ record: Record) throws {
    try Self.epochs.withLock { epochs in
      guard epochs[account] == epoch else { throw CancellationError() }
      if FileManager.default.fileExists(atPath: file.path) {
        do {
          _ = try Data(contentsOf: file)
        } catch {
          Log.drafts.failure("Saving over an unreadable draft", error)
          throw error
        }
      }
      var directory = file.deletingLastPathComponent()
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      var resources = URLResourceValues()
      resources.isExcludedFromBackup = true
      try directory.setResourceValues(resources)
      try JSONEncoder().encode(record).write(to: file, options: [.atomic, .completeFileProtection])
    }
  }

  static func merging(_ sessions: [Conversation], account: String) -> [Conversation] {
    let threads = Set(sessions.map(\.threadRef))
    let local = conversations(account).filter { !threads.contains($0.threadRef) }
    return (sessions + local).sorted { $0.activityAt > $1.activityAt }
  }

  static func conversations(_ account: String) -> [Conversation] {
    let files = records(account)
    return files.compactMap { file in
      let loaded: Record?
      do {
        loaded = try load(file)
      } catch {
        Log.drafts.failure("Listing a saved draft", error)
        return nil
      }
      guard let record = loaded, let pending = record.pending,
        var conversation = record.conversation
      else { return nil }
      conversation.title = String(pending.text.prefix(80))
      if conversation.title?.isEmpty == true {
        conversation.title = pending.attachments?.first?.name
      }
      conversation.localOnly = true
      conversation.lastActivityAt = Self.savedAt(file)
      return conversation
    }
  }

  static func settleUnsent(_ account: String, personalScope: String) throws {
    let carried = DraftStore(account: account, thread: newChat)
    var carrying = !carried.read().isEmpty
    let modified = { (file: URL) in
      (try? file.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate
        ?? .distantPast
    }
    let unsent = records(account).filter { $0.lastPathComponent != carried.file.lastPathComponent }
    for file in unsent.sorted(by: { modified($0) > modified($1) }) {
      guard var record = try? load(file), var conversation = record.conversation,
        conversation.localOnly == true
      else { continue }
      if record.pending == nil {
        if !carrying, !record.isEmpty {
          try carried.write(
            .init(
              text: record.text, attachments: record.attachments, runtime: record.runtime,
              mentions: record.mentions))
          carrying = true
        }
        try FileManager.default.removeItem(at: file)
      } else if conversation.scopeId != personalScope,
        ScopeKind(scopeId: conversation.scopeId) == .personal
      {
        conversation.scopeId = personalScope
        record.conversation = conversation
        try DraftStore(account: account, thread: conversation.threadRef).write(record)
      }
    }
  }

  private static func savedAt(_ file: URL) -> Double? {
    do {
      let values = try file.resourceValues(forKeys: [.contentModificationDateKey])
      return values.contentModificationDate.map { $0.timeIntervalSince1970 * 1000 }
    } catch {
      Log.drafts.failure("Reading when a draft was saved", error)
      return nil
    }
  }

  static func pruneAttachments(_ account: String) throws {
    let files = records(account)
    var referenced: Set<String> = []
    for file in files {
      let loaded: Record?
      do { loaded = try load(file) } catch { return }
      guard let record = loaded else { continue }
      referenced.formUnion(
        ((record.attachments ?? []) + (record.pending?.attachments ?? [])).compactMap(\.localSHA))
    }
    try AttachmentCache.prune(account: account, keeping: referenced)
  }

  static func removeAccount(_ account: String) {
    Self.epochs.withLock { epochs in
      epochs[account] = UUID()
      do {
        try FileManager.default.removeItem(at: directory(account))
      } catch {
        if (error as? CocoaError)?.code != .fileNoSuchFile {
          Log.drafts.failure("Removing account drafts", error)
        }
      }
      do {
        try AttachmentCache.removeAccount(account: account)
      } catch {
        Log.drafts.failure("Removing account attachments", error)
      }
    }
  }
}
