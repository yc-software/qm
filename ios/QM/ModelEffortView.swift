import SwiftUI

struct ModelEffortView: View {
  let model: ChatModel
  let configuration: RuntimeConfiguration
  let update: (RuntimeDraft) -> Void
  @State private var bursts = 0
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    let current = model.runtimeDraft ?? RuntimeDraft(configuration.effective, configuration)
    let levels = configuration.efforts(model: current.model)
    QMForm {
      if levels.count > 1 {
        Section("Effort") {
          ForEach(levels, id: \.value) { option in
            let level = option.value
            Button {
              var next = current
              next.effort = level
              guard level != current.effort else { return }
              update(next)
              if level == levels.last?.value, !reduceMotion { bursts += 1 }
            } label: {
              HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                  RuntimeSelection.effortText(level, label: option.label).overlay {
                    if level == levels.last?.value { NativeConfetti(trigger: bursts) }
                  }
                  Text(Self.explanation(level)).font(.footnote).foregroundStyle(.secondary)
                }
                Spacer(minLength: 8)
                if level == current.effort {
                  Image(systemName: "checkmark").font(.body.weight(.semibold))
                }
              }
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(level == current.effort ? .isSelected : [])
          }
        }
      }
      let fastSupported = configuration.supportsFastMode(
        model: configuration.presetModel(current.model))
      let ultrafastOn = configuration.isUltrafast(current.model)
      let ultrafastTarget = configuration.ultrafastChoice(current.model)
      let ultrafastCost = configuration.ultrafastCost(
        ultrafastOn ? current.model : ultrafastTarget ?? "")
      if fastSupported || ultrafastOn || ultrafastTarget != nil {
        Section {
          if fastSupported {
            Toggle(
              "Fast mode",
              isOn: Binding(
                get: { current.fast },
                set: { _ in
                  var next = current
                  next.toggleFast(using: configuration)
                  update(next)
                }))
          }
          if ultrafastOn || ultrafastTarget != nil {
            Toggle(
              isOn: Binding(
                get: { ultrafastOn },
                set: { _ in
                  guard let ultrafastTarget else { return }
                  var next = current
                  next.model = ultrafastTarget
                  next.fast = false
                  update(next)
                })
            ) {
              HStack(spacing: 4) {
                UltrafastBadge()
                Text("· \(ultrafastCost)").foregroundStyle(.secondary)
              }
            }
            .disabled(ultrafastTarget == nil)
            .accessibilityLabel("Ultrafast")
            .accessibilityHint("Turning on Ultrafast turns off Fast.")
          }
        }
      }
      Section {
        if configuration.isDefault(current) {
          Label("My default", systemImage: "star.fill").foregroundStyle(.secondary)
        } else {
          Button("Make default", systemImage: "star") {
            Task { await ScopeRuntimeStore.makeDefault(current, for: model) }
          }
        }
      }
    }
    .sensoryFeedback(.selection, trigger: current.effort)
    .navigationTitle(ModelBrand.label(current.model, configuration))
    .navigationBarTitleDisplayMode(.inline)
  }

  static func explanation(_ effort: String) -> String {
    switch effort {
    case "auto": "Uses QM's usual effort for this model."
    case "default": "Uses the provider's standard amount of thinking."
    case "adaptive": "The model decides how long to think for each message."
    case "low": "Light thinking for quick answers. Fast and low cost."
    case "medium": "Enough thinking for most everyday work."
    case "high": "Thinks longer on harder problems. Slower and costs more."
    case "xhigh": "Thinks much longer for complex work. Noticeably slower and costlier."
    case "max": "Thinks as long as it needs. Slowest and most expensive."
    case "ultracode": "Max thinking, tuned for long coding work. Slowest and most expensive."
    default: "Higher effort thinks longer and costs more; lower effort answers faster."
    }
  }
}
