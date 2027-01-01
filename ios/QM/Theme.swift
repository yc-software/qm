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
        : UIColor(navy)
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
  static let switchOn = Color(
    uiColor: UIColor { traits in
      traits.userInterfaceStyle == .dark
        ? UIColor(red: 63 / 255, green: 185 / 255, blue: 80 / 255, alpha: 1)
        : UIColor(red: 26 / 255, green: 127 / 255, blue: 55 / 255, alpha: 1)
    })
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
    .foregroundStyle(QMTheme.ink)
    .toolbarBackground(background, for: .navigationBar)
    .toolbarBackground(.visible, for: .navigationBar)
  }
}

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
    .foregroundStyle(QMTheme.ink)
    .toolbarBackground(QMTheme.paper, for: .navigationBar)
    .toolbarBackground(.visible, for: .navigationBar)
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
