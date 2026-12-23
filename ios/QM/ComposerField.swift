import SwiftUI
import UIKit

/// The message field. SwiftUI's TextField pastes only text; this text view also takes a copied
/// image or file, from the edit menu or ⌘V, and attaches it as other messaging apps do.
struct ComposerField: UIViewRepresentable {
  struct CommandReturn {
    let title: String
    let action: () -> Void
  }
  @Binding var text: String
  @Binding var focused: Bool
  var caret: Binding<Int>? = nil
  let placeholder: String
  var onPasteFiles: (@MainActor ([AttachmentSource]) -> Void)? = nil
  var onReturn: (() -> Void)? = nil
  var commandReturn: CommandReturn? = nil

  func makeCoordinator() -> Coordinator { Coordinator(self) }

  func makeUIView(context: Context) -> PastingTextView {
    let view = PastingTextView()
    view.delegate = context.coordinator
    view.textDropDelegate = context.coordinator
    view.font = .preferredFont(forTextStyle: .body)
    view.adjustsFontForContentSizeCategory = true
    view.backgroundColor = .clear
    view.textContainerInset = .zero
    view.textContainer.lineFragmentPadding = 0
    view.isScrollEnabled = false
    view.accessibilityIdentifier = "composer"
    if onReturn != nil { view.returnKeyType = .send }
    return view
  }

  func updateUIView(_ view: PastingTextView, context: Context) {
    context.coordinator.parent = self
    view.onPasteFiles = onPasteFiles
    view.commandReturn = commandReturn
    if view.text != text {
      view.delegate = nil
      view.text = text
      if let caret { view.selectedRange = NSRange(location: caret.wrappedValue, length: 0) }
      view.delegate = context.coordinator
    }
    view.isEditable = context.environment.isEnabled
    view.accessibilityLabel = placeholder
    if focused != view.isFirstResponder {
      Task { _ = focused ? view.becomeFirstResponder() : view.resignFirstResponder() }
    }
  }

  func sizeThatFits(_ proposal: ProposedViewSize, uiView view: PastingTextView, context: Context)
    -> CGSize?
  {
    let width = proposal.width ?? view.bounds.width
    let height = view.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
    let environment = context.environment
    let lines: CGFloat =
      environment.verticalSizeClass == .compact
      ? 1 : environment.dynamicTypeSize.isAccessibilitySize ? 3 : 8
    let limit = ceil((view.font?.lineHeight ?? 22) * lines)
    view.isScrollEnabled = height > limit
    return CGSize(width: width, height: min(height, limit))
  }

  final class Coordinator: NSObject, UITextViewDelegate, UITextDropDelegate {
    var parent: ComposerField

    init(_ parent: ComposerField) { self.parent = parent }

    func textViewDidChange(_ view: UITextView) {
      parent.text = view.text
      parent.caret?.wrappedValue = view.selectedRange.location
    }
    func textViewDidChangeSelection(_ view: UITextView) {
      if let caret = parent.caret, view.text == parent.text {
        caret.wrappedValue = view.selectedRange.location
      }
    }
    func textView(
      _ view: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String
    ) -> Bool {
      guard text == "\n", let onReturn = parent.onReturn else { return true }
      onReturn()
      return false
    }
    func textDroppableView(
      _ view: UIView & UITextDroppable, proposalForDrop drop: any UITextDropRequest
    ) -> UITextDropProposal {
      let proposal = drop.suggestedProposal
      let providers = drop.dropSession.items.map(\.itemProvider)
      if parent.onPasteFiles != nil, providers.contains(where: AttachmentSource.carriesFile) {
        proposal.dropPerformer = .delegate
      }
      return proposal
    }
    func textDroppableView(
      _ view: UIView & UITextDroppable, willPerformDrop drop: any UITextDropRequest
    ) {
      guard let onPasteFiles = parent.onPasteFiles else { return }
      onPasteFiles(AttachmentSource.files(drop.dropSession.items.map(\.itemProvider)))
    }
    func textViewDidBeginEditing(_ view: UITextView) { parent.focused = true }
    func textViewDidEndEditing(_ view: UITextView) {
      if parent.focused { parent.focused = false }
    }
  }
}

extension View {
  func composerPlaceholder(_ placeholder: String, shows: Bool) -> some View {
    overlay(alignment: .topLeading) {
      if shows {
        Text(placeholder).foregroundStyle(.secondary)
          .allowsHitTesting(false).accessibilityHidden(true)
      }
    }
  }
}

final class PastingTextView: UITextView {
  var onPasteFiles: (@MainActor ([AttachmentSource]) -> Void)?
  var commandReturn: ComposerField.CommandReturn?

  override var keyCommands: [UIKeyCommand]? {
    guard let commandReturn else { return super.keyCommands }
    let command = UIKeyCommand(
      title: commandReturn.title, action: #selector(pressCommandReturn), input: "\r",
      modifierFlags: .command)
    command.wantsPriorityOverSystemBehavior = true
    return (super.keyCommands ?? []) + [command]
  }

  @objc private func pressCommandReturn() { commandReturn?.action() }

  override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
    action == #selector(paste(_:)) && onPasteFiles != nil && AttachmentSource.canPaste(.general)
      || super.canPerformAction(action, withSender: sender)
  }

  override func paste(_ sender: Any?) {
    guard let onPasteFiles else { return super.paste(sender) }
    let files = AttachmentSource.pasted(.general)
    guard !files.isEmpty else { return super.paste(sender) }
    onPasteFiles(files)
  }
}
