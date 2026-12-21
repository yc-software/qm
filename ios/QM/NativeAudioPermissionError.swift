import Foundation

enum NativeAudioPermissionError: LocalizedError, Equatable {
  case microphoneDenied

  var errorDescription: String? {
    "Microphone access is off for QM. Open Settings and enable Microphone to use dictation or voice."
  }
}
