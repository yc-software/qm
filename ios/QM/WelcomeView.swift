import SwiftUI

struct MaritimeArtwork: View {
  private static let painting = Bundle.main.url(
    forResource: "becalmed-off-halfway-rock", withExtension: "webp"
  ).flatMap { UIImage(contentsOfFile: $0.path) }

  var body: some View {
    GeometryReader { geometry in
      if let painting = Self.painting {
        Image(uiImage: painting)
          .resizable()
          .scaledToFill()
          .frame(width: geometry.size.width, height: geometry.size.height, alignment: .trailing)
          .clipped()
      } else {
        QMTheme.lightPaper
      }
    }
    .accessibilityHidden(true)
  }
}

struct WelcomeView: View {
  @Bindable var model: AppModel
  @Binding var choosingWorkspace: Bool

  var body: some View {
    GeometryReader { geometry in
      ZStack(alignment: .bottom) {
        QMTheme.lightPaper.ignoresSafeArea()
        MaritimeArtwork()
          .frame(
            width: geometry.size.width, height: geometry.size.height * 0.68,
            alignment: .trailing
          )
          .clipped()
          .frame(maxHeight: .infinity, alignment: .top)
          .ignoresSafeArea(edges: .top)
        ScrollView {
          VStack(alignment: .leading, spacing: 22) {
            Text("QM")
              .font(.custom("IowanOldStyle-Roman", size: 52, relativeTo: .largeTitle))
              .accessibilityAddTraits(.isHeader)
            Text("A clear horizon.")
              .font(.custom("IowanOldStyle-Roman", size: 34, relativeTo: .title))
            Text("Pick up your work. Hand off what’s next.")
              .font(.body)
              .foregroundStyle(QMTheme.navy.opacity(0.75))
            if let error = model.error {
              Text(error)
                .font(.footnote)
                .foregroundStyle(.red)
                .accessibilityLabel("Error: \(error)")
            }
            if model.client != nil {
              Button {
                Task { await model.signInOrRestore() }
              } label: {
                HStack(spacing: 14) {
                  Image(systemName: "person.crop.circle")
                    .accessibilityHidden(true)
                  Text(model.loading ? "Connecting…" : "Sign in to QM")
                  Spacer(minLength: 8)
                  if model.loading {
                    ProgressView().tint(.white)
                  } else {
                    Image(systemName: "arrow.right").accessibilityHidden(true)
                  }
                }
                .font(.headline)
                .frame(maxWidth: .infinity, minHeight: 44)
                .foregroundStyle(.white)
              }
              .buttonStyle(.borderedProminent)
              .buttonBorderShape(.capsule)
              .tint(QMTheme.navy)
              .controlSize(.large)
              .disabled(model.loading)
              .accessibilityIdentifier("signIn")
            }
            Button {
              choosingWorkspace = true
            } label: {
              HStack(spacing: 14) {
                Image(systemName: "globe").accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                  Text(model.client == nil ? "Choose workspace" : "Change workspace")
                    .font(.headline)
                  if let url = model.client?.baseURL {
                    Text(AppModel.workspaceLabel(url))
                      .font(.footnote)
                      .foregroundStyle(QMTheme.navy.opacity(0.7))
                      .lineLimit(1)
                      .truncationMode(.middle)
                  }
                }
                Spacer(minLength: 8)
                Image(systemName: "chevron.right").accessibilityHidden(true)
              }
              .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            }
            .buttonStyle(.bordered)
            .buttonBorderShape(.capsule)
            .tint(QMTheme.navy)
            .controlSize(.large)
            .accessibilityIdentifier("changeWorkspace")
          }
          .foregroundStyle(QMTheme.navy)
          .padding(28)
          .frame(maxWidth: 460, alignment: .leading)
          .background(
            QMTheme.lightPaper.opacity(0.94), in: RoundedRectangle(cornerRadius: 20)
          )
          .padding(24)
          .frame(maxWidth: .infinity)
        }
        .defaultScrollAnchor(.bottom)
        .scrollBounceBehavior(.basedOnSize)
        .scrollIndicators(.hidden)
      }
    }
    .toolbar(.hidden, for: .navigationBar)
    .environment(\.colorScheme, .light)
  }
}
