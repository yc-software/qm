import SwiftUI

@main
struct InCallStandInApp: App {
  @State private var opened: [String] = []

  var body: some Scene {
    WindowGroup {
      VStack(spacing: 12) {
        Text("In-call UI stand-in").font(.headline)
        ForEach(opened, id: \.self) { Text($0).font(.caption) }
      }
      .onOpenURL { url in
        print("VOICE_QA_INCALL_OPENED \(url.absoluteString)")
        opened.append(url.absoluteString)
      }
    }
  }
}
