import SwiftUI

struct NativePinnedPrompt<Prompt: View, Reply: View>: View {
  @ViewBuilder let prompt: (Bool) -> Prompt
  @ViewBuilder let reply: Reply

  @State private var promptBottom: CGFloat = 0
  @State private var replyTop: CGFloat = 0

  private var stuck: Bool { replyTop < promptBottom + 15 }

  var body: some View {
    Section {
      VStack(alignment: .leading, spacing: 16) { reply }
        .onGeometryChange(for: CGFloat.self) { $0.frame(in: .scrollView).minY } action: {
          replyTop = $0
        }
    } header: {
      prompt(stuck)
        .onGeometryChange(for: CGFloat.self) { $0.frame(in: .scrollView).maxY } action: {
          promptBottom = $0
        }
    }
  }
}
