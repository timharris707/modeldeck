import AppKit
import SwiftUI
import ModelDeckMacCore

/// Settings → General → Managed proxy (issue #422, decision 0047): what the
/// proxy is doing, "Stop Managing" with the restore steps it prints, and the
/// old Claude sign-ins. Deliberately thin: every word and every branch lives
/// in ModelDeckMacCore's tested logic.
struct ManagedProxySection: View {
    @ObservedObject var model: ManagedProxyOnboardingModel
    @ObservedObject var proxyModel: ManagedProxyModel
    /// nil until the daemon has answered.
    let facts: DeckManagedProxy?
    let onSigninsChanged: () async -> Void
    @State private var confirmingStop = false
    @State private var pendingDelete: ProxyClaudeSignin?

    @ViewBuilder
    var body: some View {
        if ManagedProxyOnboardingCopy.settingsSectionShown(
            available: proxyModel.isAvailable,
            choice: model.choice,
            facts: facts,
            restoring: model.restoreInstructions != nil
        ) {
            Section(ManagedProxyOnboardingCopy.settingsSectionTitle) {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(ManagedProxyOnboardingCopy.settingsLines(
                        choice: model.choice,
                        role: proxyModel.proxyRole,
                        phase: proxyModel.phase,
                        facts: facts
                    ), id: \.self) { caption($0) }
                }
                if let instructions = model.restoreInstructions {
                    restoreSteps(instructions)
                }
                // Issue #784: in remote role there is nothing here to manage.
                if managedProxySettingsOffersActions(role: proxyModel.proxyRole) {
                    if managedProxyStopOffered(choice: model.choice, phase: proxyModel.phase) {
                        stopManaging
                    }
                    signins
                }
            }
            .task(id: facts) {
                // An older daemon, or one off the pool host, has no answer.
                if facts?.needed != nil { await model.loadClaudeSignins() }
            }
        }
    }

    private func caption(_ text: String, _ style: some ShapeStyle = .secondary) -> some View {
        Text(text)
            .font(.caption)
            .foregroundStyle(style)
            .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder
    private var stopManaging: some View {
        if confirmingStop {
            VStack(alignment: .leading, spacing: 6) {
                caption(ManagedProxyOnboardingCopy.stopManagingQuestion(
                    choice: model.choice, phase: proxyModel.phase, facts: facts
                ), .primary)
                HStack {
                    Button(ManagedProxyOnboardingCopy.stopManagingConfirmTitle) {
                        confirmingStop = false
                        Task { await model.stopManagingProxy() }
                    }
                    Button("Cancel") { confirmingStop = false }
                        .buttonStyle(.plain)
                        .foregroundStyle(.secondary)
                }
            }
        } else {
            Button(ManagedProxyOnboardingCopy.stopManagingTitle) { confirmingStop = true }
        }
    }

    // MARK: Old Claude sign-ins

    @ViewBuilder
    private var signins: some View {
        if !model.claudeSignins.isEmpty {
            if model.canDeleteSignins {
                VStack(alignment: .leading, spacing: 6) {
                    Text(ManagedProxyOnboardingCopy.signinsTitle)
                    if !deletable { caption(ManagedProxyOnboardingCopy.signinsInUse) }
                    ForEach(model.claudeSignins) { signin in
                        if deletable, pendingDelete == signin {
                            deleteQuestion(signin)
                        } else {
                            HStack {
                                caption(signin.name)
                                Spacer()
                                if deletable {
                                    Button("Delete…") { pendingDelete = signin }
                                        .controlSize(.small)
                                        .accessibilityLabel("Delete the old Claude sign-in for \(signin.name)")
                                }
                            }
                        }
                    }
                }
            } else {
                caption(ManagedProxyOnboardingCopy.signinsLeftAlone(model.claudeSignins))
            }
        }
        if let error = model.signinError {
            caption(error, .red)
        }
    }

    /// The daemon refuses while any Claude profile may still use the proxy,
    /// so no button promises otherwise.
    private var deletable: Bool {
        facts.map { $0.claudeStillUsing.isEmpty && $0.claudeUnreadable.isEmpty } ?? false
    }

    private func deleteQuestion(_ signin: ProxyClaudeSignin) -> some View {
        ProxySigninDeleteQuestion(
            signin: signin,
            clientKeys: facts?.clientKeys ?? 0,
            onDelete: {
                pendingDelete = nil
                Task {
                    await model.deleteClaudeSignin(signin)
                    // Refused: nothing changed, and a refresh would load the
                    // list again and wipe the reason off the screen.
                    if model.signinError == nil { await onSigninsChanged() }
                }
            },
            onKeep: { pendingDelete = nil }
        )
    }

    // MARK: Restore steps

    /// Honest-uninstall style: the literal commands, copyable, plus what did
    /// NOT move.
    private func restoreSteps(_ instructions: RestoreInstructions) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            caption(instructions.headline, .primary)
            ForEach(Array(instructions.steps.enumerated()), id: \.offset) { _, step in
                Text(step)
                    .font(.system(size: 11, design: .monospaced))
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let note = instructions.note { caption(note) }
            HStack {
                if !instructions.steps.isEmpty {
                    Button("Copy Commands") {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(instructions.clipboardText, forType: .string)
                    }
                }
                Button("Dismiss") { model.dismissRestoreInstructions() }
                    .buttonStyle(.plain)
                    .foregroundStyle(.secondary)
            }
        }
    }
}

/// The question before one old Claude sign-in is deleted for good.
struct ProxySigninDeleteQuestion: View {
    let signin: ProxyClaudeSignin
    let clientKeys: Int
    let onDelete: () -> Void
    let onKeep: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(ManagedProxyOnboardingCopy.deleteQuestionTitle)
                .fontWeight(.semibold)
            Text(ManagedProxyOnboardingCopy.deleteQuestion(signin, clientKeys: clientKeys))
                .font(.caption)
                .fixedSize(horizontal: false, vertical: true)
            HStack {
                Button(ManagedProxyOnboardingCopy.deleteConfirmTitle, role: .destructive, action: onDelete)
                Button(ManagedProxyOnboardingCopy.deleteCancelTitle, action: onKeep)
                    .keyboardShortcut(.cancelAction)
            }
            .controlSize(.small)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.quaternary.opacity(0.4), in: RoundedRectangle(cornerRadius: 8))
    }
}
