import SwiftUI
import UIKit

enum QMTheme {
  static let conversationWidth: CGFloat = 760
  @MainActor static var paper: Color {
    NativeThemeStore.shared.active?.background.color ?? defaultPaper
  }
  @MainActor static var ink: Color {
    NativeThemeStore.shared.active?.readableForeground.color ?? defaultInk
  }
  /// The conversation list's background — the web sidebar's tint: `--secondary` mixed 42% into
  /// `--background`, which works out to a slightly lighter navy than the conversation pane.
  @MainActor static var sidebar: Color {
    NativeThemeStore.shared.active?.sidebar.color ?? defaultSidebar
  }
  @MainActor static var surface: Color {
    NativeThemeStore.shared.active?.surface.color ?? defaultSurface
  }
  @MainActor static var warning: Color {
    if let palette = NativeThemeStore.shared.active {
      let candidate = warningRGB(dark: palette.dark)
      return
        (candidate.contrast(with: palette.background) >= 4.5
        && candidate.contrast(with: palette.surface) >= 4.5
        ? candidate : palette.readableForeground).color
    }
    return defaultWarning
  }
  static let lightPaper = Color(red: 0.969, green: 0.965, blue: 0.949)
  private static let defaultPaper = Color(
    uiColor: UIColor { traits in
      traits.userInterfaceStyle == .dark
        ? UIColor(red: 7 / 255, green: 15 / 255, blue: 24 / 255, alpha: 1)
        : UIColor.white
    })
  private static let defaultSidebar = Color(
    uiColor: UIColor { traits in
      traits.userInterfaceStyle == .dark
        ? UIColor(red: 14 / 255, green: 23 / 255, blue: 32 / 255, alpha: 1)
        : UIColor(red: 251 / 255, green: 251 / 255, blue: 251 / 255, alpha: 1)
    })
  private static let defaultInk = Color(
    uiColor: UIColor { traits in
      traits.userInterfaceStyle == .dark
        ? UIColor(red: 244 / 255, green: 247 / 255, blue: 250 / 255, alpha: 1)
        : UIColor(red: 0.106, green: 0.188, blue: 0.263, alpha: 1)
    })
  private static let defaultSurface = Color(
    uiColor: UIColor { traits in
      traits.userInterfaceStyle == .dark
        ? UIColor(red: 15 / 255, green: 24 / 255, blue: 34 / 255, alpha: 1)
        : UIColor(red: 0.96, green: 0.97, blue: 0.98, alpha: 1)
    })
  private static let defaultWarning = Color(
    uiColor: UIColor { traits in
      let color = warningRGB(dark: traits.userInterfaceStyle == .dark)
      return UIColor(
        red: CGFloat(color.red), green: CGFloat(color.green), blue: CGFloat(color.blue), alpha: 1)
    })
  private static func warningRGB(dark: Bool) -> NativeThemePalette.RGB {
    dark
      ? .init(red: 1, green: 0.64, blue: 0.04)
      : .init(red: 0.6, green: 0.25, blue: 0)
  }
  @MainActor static var border: Color { ink.opacity(0.12) }
  static let navy = Color(red: 0.106, green: 0.188, blue: 0.263)
  static let unread = Color(red: 47 / 255, green: 129 / 255, blue: 247 / 255)
  static let mention = Color(red: 231 / 255, green: 0, blue: 11 / 255)
  static let onMention = Color.white
  static let prominentTint = Color(
    uiColor: UIColor { traits in
      traits.userInterfaceStyle == .dark
        ? UIColor(red: 45 / 255, green: 100 / 255, blue: 137 / 255, alpha: 1)
        : UIColor(navy)
    })
  static let switchOn = Color(red: 38 / 255, green: 124 / 255, blue: 67 / 255)
}

private struct QMProminentButton: ViewModifier {
  @Environment(\.isEnabled) private var enabled
  func body(content: Content) -> some View {
    content.buttonStyle(.borderedProminent).tint(QMTheme.prominentTint)
      .foregroundStyle(enabled ? .white : Color(uiColor: .secondaryLabel))
  }
}

extension View {
  func qmProminentButton() -> some View { modifier(QMProminentButton()) }
}

struct QMList<Content: View>: View {
  var background: Color?
  @ViewBuilder let content: () -> Content
  var body: some View {
    let background = background ?? QMTheme.paper
    List {
      content()
        .listRowBackground(background)
        .listRowSeparatorTint(QMTheme.border)
    }
    .listStyle(.plain)
    .listSectionSpacing(16)
    .scrollContentBackground(.hidden)
    .background(background)
    .containerBackground(background, for: .navigation)
    .foregroundStyle(QMTheme.ink)
    .toolbarBackground(background, for: .navigationBar)
    .toolbarBackground(.visible, for: .navigationBar)
    .navigationBarTitleDisplayMode(.inline)
  }
}

/// Switches take the web's on-color instead of the app's `ink` tint, which in dark mode is
/// near-white and leaves a white thumb on a white track. Applied by `QMForm`, since sheets do
/// not inherit a toggle style set at the app root.
struct QMSwitchStyle: ToggleStyle {
  func makeBody(configuration: Configuration) -> some View {
    Toggle(configuration).toggleStyle(.switch).tint(QMTheme.switchOn)
  }
}

struct QMForm<Content: View>: View {
  @ViewBuilder let content: () -> Content
  var body: some View {
    Form {
      content()
        .listRowBackground(QMTheme.surface)
        .listRowSeparatorTint(QMTheme.border)
    }
    .toggleStyle(QMSwitchStyle())
    .scrollContentBackground(.hidden)
    .background(QMTheme.paper)
    .containerBackground(QMTheme.paper, for: .navigation)
    .foregroundStyle(QMTheme.ink)
    .toolbarBackground(QMTheme.paper, for: .navigationBar)
    .toolbarBackground(.visible, for: .navigationBar)
    .navigationBarTitleDisplayMode(.inline)
  }
}

struct QMPageHeading: View {
  let title: String
  let subtitle: String
  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(title).font(.custom("IowanOldStyle-Roman", size: 34, relativeTo: .largeTitle))
      Text(subtitle).font(.subheadline).foregroundStyle(.secondary)
    }
    .foregroundStyle(QMTheme.ink)
    .padding(.top, 12).padding(.bottom, 20)
    .listRowSeparator(.hidden)
    .accessibilityAddTraits(.isHeader)
  }
}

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
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @Environment(\.horizontalSizeClass) private var horizontalSizeClass

  var body: some View {
    GeometryReader { geometry in
      ZStack(alignment: .bottom) {
        QMTheme.lightPaper.ignoresSafeArea()
        MaritimeArtwork()
          .frame(height: geometry.size.height * (horizontalSizeClass == .regular ? 0.76 : 0.68))
          .frame(maxHeight: .infinity, alignment: .top)
          .ignoresSafeArea(edges: [.top, .horizontal])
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
                  if !dynamicTypeSize.isAccessibilitySize {
                    Image(systemName: "person.crop.circle")
                      .accessibilityHidden(true)
                  }
                  Text(model.loading ? "Connecting…" : "Sign in to QM")
                    .multilineTextAlignment(.leading)
                    .layoutPriority(1)
                  Spacer(minLength: 8)
                  if model.loading {
                    ProgressView().tint(.white)
                  } else if !dynamicTypeSize.isAccessibilitySize {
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
                if !dynamicTypeSize.isAccessibilitySize {
                  Image(systemName: "globe").accessibilityHidden(true)
                }
                VStack(alignment: .leading, spacing: 2) {
                  Text(model.client == nil ? "Choose workspace" : "Change workspace")
                    .font(.headline)
                    .multilineTextAlignment(.leading)
                    .lineLimit(2)
                    .minimumScaleFactor(0.5)
                  if let url = model.client?.baseURL {
                    Text(
                      url.host().map { host in
                        url.port.map { "\(host):\($0)" } ?? host
                      } ?? url.absoluteString
                    )
                    .font(.footnote)
                    .foregroundStyle(QMTheme.navy.opacity(0.7))
                    .lineLimit(1)
                    .truncationMode(.middle)
                  }
                }
                .layoutPriority(1)
                Spacer(minLength: 0)
                if !dynamicTypeSize.isAccessibilitySize {
                  Image(systemName: "chevron.right").accessibilityHidden(true)
                }
              }
              .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            }
            .buttonStyle(.bordered)
            .buttonBorderShape(.capsule)
            .tint(QMTheme.navy)
            .controlSize(.large)
            .accessibilityIdentifier("changeWorkspace")
            Button {
              Task { await model.exploreDemo() }
            } label: {
              Text("Explore a demo").font(.footnote)
                .foregroundStyle(QMTheme.navy.opacity(0.7))
                .frame(maxWidth: .infinity, minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(model.loading)
            .accessibilityIdentifier("exploreDemo")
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

struct WorkspaceMasthead: View {
  let name: String
  let archived: Bool

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      if name != "Your workspace" {
        Text(name.uppercased())
          .font(.caption2.weight(.semibold)).tracking(1.8)
          .foregroundStyle(.secondary)
      }
      Text(archived ? "The archive" : "Conversations")
        .font(.custom("IowanOldStyle-Roman", size: 30, relativeTo: .title))
        .foregroundStyle(QMTheme.ink)
    }
    .dynamicTypeSize(...DynamicTypeSize.accessibility1)
    .padding(.top, 8).padding(.bottom, 12)
    .accessibilityElement(children: .combine)
    .accessibilityAddTraits(.isHeader)
  }
}

struct NativeWave: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase

  var body: some View {
    let moving = !reduceMotion && scenePhase == .active
    TimelineView(.animation(minimumInterval: 1.0 / 30, paused: !moving)) { timeline in
      Canvas { context, size in
        let scale = size.width / 38.4
        let phase =
          !moving
          ? 0.5
          : timeline.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.6) / 1.6
        var path = Path()
        let start = -24 - phase * 24
        path.move(to: CGPoint(x: start * scale, y: size.height / 2))
        for index in 0..<10 {
          let x = start + Double(index) * 12
          let bend = (index.isMultiple(of: 2) ? -8.0 : 8.0) * scale
          path.addCurve(
            to: CGPoint(x: (x + 12) * scale, y: size.height / 2),
            control1: CGPoint(x: (x + 4) * scale, y: size.height / 2 + bend),
            control2: CGPoint(x: (x + 8) * scale, y: size.height / 2 + bend))
        }
        context.stroke(
          path, with: .foreground, style: StrokeStyle(lineWidth: 2.6 * scale, lineCap: .round))
      }
    }
    .frame(idealWidth: 25, idealHeight: 16)
    .frame(maxWidth: 25, maxHeight: 16)
    .clipped()
    .accessibilityLabel("Working")
  }
}

struct NativeWorkingMark: View {
  var body: some View {
    NativeWave().frame(width: 19, height: 12).foregroundStyle(.blue).accessibilityHidden(true)
  }
}
