import SwiftUI
import UIKit

struct NativeAudioPermissionNotice: View {
  let message: String
  let permission: NativeAudioPermissionError?
  var centered = false
  @Environment(\.openURL) private var openURL

  var body: some View {
    VStack(alignment: centered ? .center : .leading, spacing: 4) {
      Text(message).font(.footnote).foregroundStyle(.red)
        .multilineTextAlignment(centered ? .center : .leading)
        .fixedSize(horizontal: false, vertical: true)
      if permission != nil {
        Button {
          if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
        } label: {
          Text("Open Settings").font(.footnote.weight(.semibold)).tapTarget()
        }
        .accessibilityHint("Opens QM's permissions in Settings")
      }
    }
    .frame(maxWidth: .infinity, alignment: centered ? .center : .leading)
  }
}
