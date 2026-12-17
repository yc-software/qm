import SwiftUI
import UIKit

/// The message field. SwiftUI's TextField pastes only text; this text view also takes a copied
/// image, from the edit menu or ⌘V, and attaches it as other messaging apps do.
struct ComposerField: UIViewRepresentable {
  @Binding var text: String
  @Binding var focused: Bool
  var cursor: Binding<Int?>? = nil
  let placeholder: String
  var accessibilityLabel: String? = nil
  let maxLines: Int
  let acceptsImagePaste: Bool
  let onPasteImages: ([AttachmentSource]) -> Void
  var onPasteText: ((String) -> Void)? = nil

  func makeCoordinator() -> Coordinator { Coordinator(self) }

  func makeUIView(context: Context) -> PastingTextView {
    let view = PastingTextView()
    view.delegate = context.coordinator
    view.font = .preferredFont(forTextStyle: .body)
    view.adjustsFontForContentSizeCategory = true
    view.backgroundColor = .clear
    view.textContainerInset = .zero
    view.textContainer.lineFragmentPadding = 0
    view.isScrollEnabled = false
    view.accessibilityIdentifier = "composer"
    return view
  }

  func updateUIView(_ view: PastingTextView, context: Context) {
    let coordinator = context.coordinator
    coordinator.parent = self
    coordinator.updating = true
    defer { coordinator.updating = false }
    view.onPasteImages = acceptsImagePaste ? onPasteImages : nil
    view.onPasteText = acceptsImagePaste ? onPasteText : nil
    if view.text != text { view.text = text }
    if let cursor {
      if let at = cursor.wrappedValue, at != coordinator.cursor, at <= view.text.utf16.count {
        view.selectedRange = NSRange(location: at, length: 0)
      }
      let at = view.selectedRange.location
      coordinator.cursor = at
      if cursor.wrappedValue != at { Task { cursor.wrappedValue = at } }
    }
    view.isEditable = context.environment.isEnabled
    view.accessibilityLabel = accessibilityLabel ?? placeholder
    if focused != view.isFirstResponder {
      Task { _ = focused ? view.becomeFirstResponder() : view.resignFirstResponder() }
    }
  }

  func sizeThatFits(_ proposal: ProposedViewSize, uiView view: PastingTextView, context: Context)
    -> CGSize?
  {
    let width = proposal.width ?? view.bounds.width
    let height = view.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
    let limit = ceil((view.font?.lineHeight ?? 22) * CGFloat(maxLines))
    view.isScrollEnabled = height > limit
    return CGSize(width: width, height: min(height, limit))
  }

  final class Coordinator: NSObject, UITextViewDelegate {
    var parent: ComposerField
    var updating = false
    var cursor: Int?

    init(_ parent: ComposerField) { self.parent = parent }

    func textViewDidChange(_ view: UITextView) { parent.text = view.text }
    func textViewDidBeginEditing(_ view: UITextView) { parent.focused = true }
    func textViewDidEndEditing(_ view: UITextView) { parent.focused = false }
    func textViewDidChangeSelection(_ view: UITextView) {
      guard !updating, cursor != view.selectedRange.location else { return }
      cursor = view.selectedRange.location
      parent.cursor?.wrappedValue = cursor
    }
  }
}

final class PastingTextView: UITextView {
  static let largePasteCharacters = 2000
  var onPasteImages: (([AttachmentSource]) -> Void)?
  var onPasteText: ((String) -> Void)?

  override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
    action == #selector(paste(_:)) && onPasteImages != nil && UIPasteboard.general.hasImages
      || super.canPerformAction(action, withSender: sender)
  }

  override func paste(_ sender: Any?) {
    let pasteboard = UIPasteboard.general
    if let onPasteImages {
      let images = AttachmentSource.pastedImages(pasteboard)
      if !images.isEmpty { return onPasteImages(images) }
    }
    if let onPasteText, let text = pasteboard.string,
      text.utf16.count > Self.largePasteCharacters
    {
      return onPasteText(text)
    }
    super.paste(sender)
  }
}

enum DraftInsertion {
  static func spoken(_ text: String, into draft: String, at cursor: Int?) -> (
    draft: String, cursor: Int
  ) {
    padded(text, into: draft, at: cursor, pad: " ") { $0.isWhitespace }
  }

  static func block(_ text: String, into draft: String, at cursor: Int?) -> (
    draft: String, cursor: Int
  ) {
    padded(text, into: draft, at: cursor, pad: "\n") { $0 == "\n" }
  }

  private static func padded(
    _ text: String, into draft: String, at cursor: Int?, pad: String,
    padded: (Character) -> Bool
  ) -> (draft: String, cursor: Int) {
    let whole = draft as NSString
    let at = cursor.flatMap { (0...whole.length).contains($0) ? $0 : nil } ?? whole.length
    let before = whole.substring(to: at)
    let after = whole.substring(from: at)
    let lead = before.last.map(padded) == false ? pad : ""
    let trail = after.first.map(padded) == false ? pad : ""
    let inserted = before + lead + text
    return (inserted + trail + after, inserted.utf16.count)
  }
}
