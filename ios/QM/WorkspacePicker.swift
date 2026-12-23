import SwiftUI

struct WorkspacePicker: View {
  @Bindable var model: AppModel
  @Environment(\.dismiss) private var dismiss
  @State private var address = ""
  @State private var error: String?
  @State private var signedIn = Set<URL>()
  @State private var signingOut: URL?
  @FocusState private var addressFocused: Bool

  private var workspaces: [URL] {
    signedIn.union([model.client?.baseURL].compactMap { $0 })
      .sorted { $0.absoluteString < $1.absoluteString }
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 28) {
          VStack(alignment: .leading, spacing: 12) {
            Image(systemName: "network")
              .font(.system(size: 25, weight: .semibold))
              .foregroundStyle(.white)
              .frame(width: 52, height: 52)
              .background(QMTheme.navy, in: RoundedRectangle(cornerRadius: 8))
              .accessibilityHidden(true)
            Text(workspaces.isEmpty ? "Connect a workspace" : "Your workspaces")
              .font(.title2.weight(.bold))
            Text(
              workspaces.isEmpty
                ? "Enter the address your QM workspace uses."
                : "Tap one to switch. You stay signed in to each."
            )
            .font(.body).foregroundStyle(.secondary)
          }

          if !workspaces.isEmpty {
            VStack(spacing: 0) {
              ForEach(workspaces, id: \.self) { workspace in
                if workspace != workspaces.first { Divider().padding(.leading, 14) }
                row(workspace)
              }
            }
            .background(QMTheme.surface, in: RoundedRectangle(cornerRadius: 8))
            .overlay { RoundedRectangle(cornerRadius: 8).stroke(QMTheme.border, lineWidth: 1) }
          }

          VStack(alignment: .leading, spacing: 10) {
            Text(workspaces.isEmpty ? "Workspace address" : "Add a workspace").font(.headline)
            HStack(spacing: 10) {
              Image(systemName: "globe").foregroundStyle(.secondary)
              TextField("qm.example.com", text: $address)
                .keyboardType(.URL)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .textContentType(.URL)
                .submitLabel(.continue)
                .focused($addressFocused)
                .onSubmit(connect)
                .accessibilityIdentifier("workspaceAddress")
              if !address.isEmpty {
                Button {
                  address = ""
                  error = nil
                } label: {
                  Image(systemName: "xmark.circle.fill")
                }
                .buttonStyle(.plain)
                .foregroundStyle(.secondary)
                .accessibilityLabel("Clear workspace address")
              }
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 52)
            .background(QMTheme.surface, in: RoundedRectangle(cornerRadius: 8))
            .overlay {
              RoundedRectangle(cornerRadius: 8)
                .stroke(error == nil ? QMTheme.border : Color.red.opacity(0.7), lineWidth: 1)
            }

            if let error {
              Label(error, systemImage: "exclamationmark.circle.fill")
                .font(.footnote).foregroundStyle(.red)
            } else {
              Text(AppModel.workspaceAddressHint)
                .font(.footnote).foregroundStyle(.secondary)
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
              Spacer()
              Image(systemName: "arrow.right")
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 5)
          }
          .buttonStyle(.borderedProminent)
          .controlSize(.large)
          .tint(QMTheme.navy)
          .disabled(address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
          .padding(.horizontal, 24).padding(.vertical, 14)
          .background(.regularMaterial)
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
      .onAppear { signedIn = model.signedInWorkspaces() }
      .onChange(of: address) { error = nil }
      .confirmationDialog(
        "Sign out of \(signingOut.map(AppModel.workspaceLabel) ?? "this workspace")?",
        isPresented: Binding(get: { signingOut != nil }, set: { if !$0 { signingOut = nil } }),
        titleVisibility: .visible, presenting: signingOut
      ) { workspace in
        Button("Sign out", role: .destructive) {
          Task {
            await model.signOut(of: workspace)
            signedIn = model.signedInWorkspaces()
          }
        }
      } message: { _ in
        Text("Signing out clears unsent drafts for this account on this device.")
      }
    }
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
  }

  private func row(_ workspace: URL) -> some View {
    let current = workspace == model.client?.baseURL
    let label = AppModel.workspaceLabel(workspace)
    return HStack(spacing: 0) {
      Button {
        choose(workspace.absoluteString)
      } label: {
        HStack(spacing: 12) {
          Image(systemName: current ? "checkmark.circle.fill" : "circle")
            .foregroundStyle(current ? QMTheme.navy : .secondary)
            .accessibilityHidden(true)
          VStack(alignment: .leading, spacing: 2) {
            Text(label).lineLimit(1)
            if !signedIn.contains(workspace) {
              Text("Signed out").font(.footnote).foregroundStyle(.secondary)
            }
          }
          Spacer(minLength: 8)
        }
        .padding(.leading, 14)
        .frame(minHeight: 52)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityAddTraits(current ? .isSelected : [])
      if signedIn.contains(workspace) {
        Menu {
          Button("Sign out", role: .destructive) { signingOut = workspace }
        } label: {
          Image(systemName: "ellipsis").frame(width: 44, height: 52)
        }
        .foregroundStyle(.secondary)
        .accessibilityLabel("Options for \(label)")
      }
    }
  }

  private func connect() {
    addressFocused = false
    choose(address)
  }

  private func choose(_ workspace: String) {
    error = nil
    do {
      try model.selectWorkspace(workspace)
      dismiss()
    } catch {
      self.error = error.localizedDescription
    }
  }
}
