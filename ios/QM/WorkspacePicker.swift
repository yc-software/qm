import SwiftUI

struct WorkspacePicker: View {
  @Bindable var model: AppModel
  @Environment(\.dismiss) private var dismiss
  @State private var address = ""
  @State private var error: String?
  @FocusState private var addressFocused: Bool

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 28) {
          if !model.accounts.isEmpty {
            SavedAccountList(model: model) { dismiss() }
          }
          VStack(alignment: .leading, spacing: 12) {
            Image(systemName: "network")
              .font(.system(size: 25, weight: .semibold))
              .foregroundStyle(.white)
              .frame(width: 52, height: 52)
              .background(QMTheme.navy, in: RoundedRectangle(cornerRadius: 8))
              .accessibilityHidden(true)
            Text("Connect a workspace")
              .font(.title2.weight(.bold))
            Text(
              "Enter the address your team uses to open QM in a browser. It’s usually different from your company’s website."
            )
            .font(.body).foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
          }

          VStack(alignment: .leading, spacing: 10) {
            Text("Workspace address").font(.headline)
            HStack(spacing: 10) {
              Image(systemName: "globe").foregroundStyle(.secondary)
              TextField(
                "Workspace address", text: $address,
                prompt: Text(verbatim: "qm.example.com")
                  .foregroundStyle(Color(uiColor: .secondaryLabel))
              )
              .keyboardType(.URL)
              .textInputAutocapitalization(.never)
              .autocorrectionDisabled()
              .textContentType(.URL)
              .submitLabel(.continue)
              .focused($addressFocused)
              .onSubmit(connect)
              .frame(minHeight: 52)
              .accessibilityIdentifier("workspaceAddress")
              if !address.isEmpty {
                Button {
                  address = ""
                  error = nil
                } label: {
                  Image(systemName: "xmark.circle.fill").frame(width: 44, height: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(.secondary)
                .accessibilityLabel("Clear workspace address")
              }
            }
            .padding(.leading, 14)
            .background(QMTheme.surface, in: RoundedRectangle(cornerRadius: 8))
            .onTapGesture { addressFocused = true }
            .overlay {
              RoundedRectangle(cornerRadius: 8)
                .stroke(error == nil ? QMTheme.border : Color.red.opacity(0.7), lineWidth: 1)
            }

            if let error {
              Label(error, systemImage: "exclamationmark.circle.fill")
                .font(.footnote).foregroundStyle(.red)
            } else {
              Text(
                verbatim:
                  "Not sure? Ask whoever set up QM for your team. They can send you a link like https://qm.example.com/ios. Open it on this iPhone to connect without typing."
              )
              .font(.footnote).foregroundStyle(.secondary)
              .fixedSize(horizontal: false, vertical: true)
            }
          }
        }
        .foregroundStyle(QMTheme.ink)
        .padding(24)
        .frame(maxWidth: 560, alignment: .leading)
        .frame(maxWidth: .infinity)
      }
      .background(QMTheme.paper)
      .safeAreaInset(edge: .bottom) {
        VStack(spacing: 0) {
          Button(action: connect) {
            HStack {
              Text("Use this workspace").fontWeight(.semibold)
                .lineLimit(1).minimumScaleFactor(0.4)
              Spacer()
              Image(systemName: "arrow.right")
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 5)
          }
          .qmProminentButton()
          .controlSize(.large)
          .disabled(address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
          .padding(.horizontal, 24).padding(.vertical, 14)
          .background(QMTheme.paper)
        }
      }
      .navigationTitle("Workspace")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button {
            dismiss()
          } label: {
            Image(systemName: "xmark")
          }
          .accessibilityLabel("Cancel")
        }
      }
      .onAppear {
        address = model.exploringDemo ? "" : model.client?.baseURL.absoluteString ?? ""
      }
      .onChange(of: address) { error = nil }
    }
    .presentationDetents([.large])
    .presentationDragIndicator(.visible)
  }

  private func connect() {
    addressFocused = false
    error = nil
    do {
      try model.selectWorkspace(address)
      dismiss()
    } catch {
      self.error = error.localizedDescription
    }
  }
}
