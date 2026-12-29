import Foundation

// Issue #422 asked at first launch whether ModelDeck should run its own
// proxy. Decision 0047 ended that question: Claude connects directly, nothing
// new is set up, and a proxy someone already said yes to winds down.
//
// What is left here: the answer people already gave (it still decides whether
// their proxy may run), the words Settings and the deck use for it, "Stop
// Managing" with its restore steps, and the Claude sign-ins the proxy no
// longer needs. The lifecycle itself is `ManagedProxyModel`.

// MARK: - The user's own proxy, from an earlier adoption

/// How the proxy an earlier version took over was kept running. Saved by that
/// version; read here for the restore steps.
public enum ExternalProxySupervision: Equatable, Sendable, Codable {
    /// A launchd LaunchAgent (`~/Library/LaunchAgents/<file>.plist`).
    case launchAgent(label: String, plistPath: String)
    /// A bare process someone started by hand or from a shell profile.
    case plainProcess(pid: Int32, command: String)
    case unknown
}

/// The concrete steps the user's OWN setup needs to take the proxy back.
public struct RestoreInstructions: Equatable, Sendable {
    public var headline: String
    /// Literal commands, in order. Empty only when there is nothing to
    /// restore, and then `note` says so.
    public var steps: [String]
    public var note: String?

    public init(headline: String, steps: [String], note: String? = nil) {
        self.headline = headline
        self.steps = steps
        self.note = note
    }

    /// What the Copy button puts on the clipboard.
    public var clipboardText: String { steps.joined(separator: "\n") }
}

/// Restore steps for whatever adoption originally stopped. `uid` is the live
/// user id so the printed launchctl domain is the one the user must type.
public func managedProxyRestoreInstructions(
    for supervision: ExternalProxySupervision?,
    uid: UInt32
) -> RestoreInstructions {
    let folder = ManagedProxyOnboardingCopy.configDirectoryDisplay
    let restartFirst = "If something still answers on port \(ManagedProxyDefaults.port), restart this Mac first."
    switch supervision {
    case .launchAgent(let label, let plistPath):
        return RestoreInstructions(
            headline: "ModelDeck stopped managing the proxy. To put your launchd job back in charge:",
            steps: [
                "launchctl bootstrap gui/\(uid) \(plistPath)",
                "launchctl kickstart -k gui/\(uid)/\(label)",
            ],
            note: "Your configuration and sign-ins never moved. They are still in \(folder). \(restartFirst)"
        )
    case .plainProcess(_, let command):
        return RestoreInstructions(
            headline: "ModelDeck stopped managing the proxy. You were running it yourself; start it again with:",
            steps: [command],
            note: "Your configuration and sign-ins never moved. They are still in \(folder). \(restartFirst)"
        )
    case .unknown, .none:
        return RestoreInstructions(
            headline: "ModelDeck stopped managing the proxy.",
            steps: [],
            note: "ModelDeck never stopped a proxy of yours, so there is nothing to restore. To send Codex through a proxy again, run your own CLIProxyAPI with the configuration and sign-ins in \(folder). \(restartFirst)"
        )
    }
}

// MARK: - The remembered choice

/// What the user chose when an earlier version asked. No new choice is
/// recorded except by Stop Managing.
public enum ManagedProxyOnboardingChoice: String, Codable, Equatable, Sendable {
    /// Adopted an external instance; ModelDeck manages the proxy now.
    case adopted
    /// ModelDeck stays a client of the user's own instance.
    case coexist
    /// ModelDeck set the proxy up itself, with consent.
    case managedEnabled
    /// No managed proxy.
    case managedDeclined

    /// Whether ModelDeck may be running its own proxy under this choice.
    public var wantsManagedProxy: Bool {
        self == .adopted || self == .managedEnabled
    }
}

/// Where the choice (and what adoption stopped, for the restore steps) is
/// remembered. `AnyObject` because the model mutates it.
public protocol ManagedProxyOnboardingStoring: AnyObject, Sendable {
    var choice: ManagedProxyOnboardingChoice? { get set }
    /// The supervision adoption took over from: the ONLY input the restore
    /// steps have about the user's own setup.
    var adoptedSupervision: ExternalProxySupervision? { get set }
    /// Restore steps were printed and not dismissed yet. They can ask for a
    /// restart, so they have to outlive one.
    var restorePending: Bool { get set }
}

/// Whether the lifecycle may run AT ALL this launch: only for a user who said
/// yes. No saved choice, a decline and a proxy of their own all start nothing.
public func managedProxyMayRunAtLaunch(
    recordedChoice: ManagedProxyOnboardingChoice?
) -> Bool {
    recordedChoice?.wantsManagedProxy == true
}

/// Whether the deck may offer Start / Try Again for the bundled proxy. Same
/// rule as launch, and only while something needs it (decision 0047).
///
/// Field incident, 2026-09-01: under a recorded `coexist` the launch-time
/// stop left the lifecycle in `.stopped`, the deck rendered that as
/// "Proxy stopped · Start", and one click during an outage put the bundled
/// (pinned, older) binary on the port ahead of the user's own upgraded
/// launch agent, which then failed to bind for two days.
public func managedProxyStartOffered(
    recordedChoice: ManagedProxyOnboardingChoice?,
    needed: Bool
) -> Bool {
    needed && managedProxyMayRunAtLaunch(recordedChoice: recordedChoice)
}

/// Issue #784: whether Settings → General → Managed proxy offers any action
/// at all. Not on a Mac that uses the pool on another machine: there is no
/// proxy of its own to manage, and the section says why instead.
public func managedProxySettingsOffersActions(role: ProxyRole) -> Bool {
    role != .remote
}

/// Decision 0047: whether Settings offers Stop Managing. Not once ModelDeck's
/// own proxy has stopped for good: nothing is left to stop, and the click would
/// bring "Add to proxy pool" back. For an adopted proxy it stays, because it
/// leads to the person's own setup.
public func managedProxyStopOffered(
    choice: ManagedProxyOnboardingChoice?,
    phase: ManagedProxyModel.Phase
) -> Bool {
    choice?.wantsManagedProxy == true && !(choice == .managedEnabled && phase == .notNeeded)
}

/// Decision 0047: whether the deck says, once, that the built-in proxy goes
/// away. Not to someone who only had Claude in it: Claude no longer needs it,
/// so they have nothing to do. "Could not tell" counts as more than Claude.
public func builtInProxyEndingNoticeShown(
    choice: ManagedProxyOnboardingChoice?,
    role: ProxyRole,
    facts: DeckManagedProxy?
) -> Bool {
    role == .host && choice?.wantsManagedProxy == true && facts?.needed != nil && facts?.otherThanClaude != false
}

// MARK: - Claude sign-ins left in the proxy

/// One Claude sign-in file in the proxy's own folder. The app never opens it;
/// the daemon names it.
public struct ProxyClaudeSignin: Codable, Equatable, Identifiable, Sendable {
    public var file: String
    /// nil when the file names no email.
    public var email: String?

    public init(file: String, email: String?) {
        self.file = file
        self.email = email
    }

    public var id: String { file }
    public var name: String { email ?? file }
}

public protocol ProxyClaudeSigninServing: Sendable {
    func proxyClaudeSignins() async throws -> [ProxyClaudeSignin]
    /// Deletes that one file and returns what is left. The daemon decides:
    /// it refuses unless `choice` is `managedEnabled` and nothing uses it.
    func deleteProxyClaudeSignin(
        _ signin: ProxyClaudeSignin,
        choice: ManagedProxyOnboardingChoice
    ) async throws -> [ProxyClaudeSignin]
}

// MARK: - Copy

/// Every user-visible string about the managed proxy, in one place so the
/// tests can hold the honest-copy rules.
public enum ManagedProxyOnboardingCopy {
    public static let configDirectoryDisplay = "~/.config/cliproxyapi"
    public static let settingsSectionTitle = "Managed proxy"

    public static let coexistReason =
        "You chose to run your own CLIProxyAPI on port \(ManagedProxyDefaults.port). ModelDeck reads usage from it, and never starts, stops or restarts it."

    private static func names(_ names: [String]) -> String {
        names.formatted(.list(type: .and).locale(Locale(identifier: "en_US")))
    }

    /// Whether the section has anything to say. Someone with no managed or
    /// own proxy, and no Claude sign-in left behind, never sees it.
    public static func settingsSectionShown(
        available: Bool,
        choice: ManagedProxyOnboardingChoice?,
        facts: DeckManagedProxy?,
        restoring: Bool
    ) -> Bool {
        available && (restoring || (facts?.claudeSignins ?? 0) > 0
            || choice?.wantsManagedProxy == true || choice == .coexist)
    }

    /// Settings' text, one paragraph each: whether the proxy runs, what still
    /// uses it, and what the next version does. Issue #784: in remote role it
    /// is the daemon's own reason instead.
    public static func settingsLines(
        choice: ManagedProxyOnboardingChoice?,
        role: ProxyRole,
        phase: ManagedProxyModel.Phase,
        facts: DeckManagedProxy?
    ) -> [String] {
        if role == .remote { return [ProxyRoleCopy.remoteReason] }
        let use = facts.map(claudeUse) ?? []
        switch choice {
        case .coexist:
            let stillUsed = !(facts?.claudeStillUsing.isEmpty ?? true)
            return [coexistReason] + (stillUsed ? [use.joined(separator: " ")] : [])
        case .managedDeclined, .none:
            return ["ModelDeck does not run a proxy on this Mac."]
        case .adopted, .managedEnabled:
            break
        }
        var lines = [status(phase: phase, needed: facts?.needed ?? true)]
        guard let facts else { return lines }
        lines.append((use + contents(facts)).joined(separator: " "))
        lines.append("The next version of ModelDeck removes this proxy." + (facts.otherThanClaude == false && facts.clientKeys == 0
            ? ""
            : " To keep sending Codex through a proxy, choose Stop Managing, then run your own CLIProxyAPI."))
        return lines
    }

    private static func status(phase: ManagedProxyModel.Phase, needed: Bool) -> String {
        switch phase {
        case .running:
            return "ModelDeck's proxy is running on this Mac"
                + (needed ? "." : ". Once it stops, ModelDeck won't start it again.")
        case .starting, .restarting:
            return "ModelDeck's proxy is starting."
        case .externalInstanceDetected:
            return "A proxy is running on this Mac, but ModelDeck has not started it since the app last opened. ModelDeck leaves it alone."
        case .notNeeded:
            return "ModelDeck's proxy is not running, and ModelDeck no longer starts it."
        case .idle, .unavailable, .stopped, .failed, .remotePool:
            return "ModelDeck's proxy is not running."
        }
    }

    private static func claudeUse(_ facts: DeckManagedProxy) -> [String] {
        let using = facts.claudeStillUsing
        var lines: [String] = []
        if using.count == 1 {
            lines.append("1 Claude subscription still goes through a proxy on this Mac: \(using[0]).")
        } else if using.count > 1 {
            lines.append("\(using.count) Claude subscriptions still go through a proxy on this Mac: \(names(using)).")
        } else if facts.claudeUnreadable.isEmpty {
            // An older background service sends no answer at all.
            lines.append(facts.needed == nil
                ? "ModelDeck couldn't tell whether a Claude subscription uses it."
                : "No Claude subscription here uses it.")
        }
        if !facts.claudeUnreadable.isEmpty {
            lines.append("ModelDeck couldn't read the Claude settings of \(names(facts.claudeUnreadable)), so it can't tell whether the proxy is in use there.")
        }
        return lines
    }

    private static func contents(_ facts: DeckManagedProxy) -> [String] {
        var lines: [String] = []
        switch facts.otherThanClaude {
        case true?: lines.append("The proxy holds sign-ins or API keys other than Claude's.")
        case false?: lines.append("Nothing other than Claude is in the proxy.")
        case nil: lines.append("ModelDeck couldn't tell what else is in the proxy.")
        }
        if facts.clientKeys == 1 {
            lines.append("1 key for it is still registered for another computer or tool.")
        } else if facts.clientKeys > 1 {
            lines.append("\(facts.clientKeys) keys for it are still registered for other computers or tools.")
        }
        return lines
    }

    // Stop Managing
    public static let stopManagingTitle = "Stop Managing"
    public static let stopManagingConfirmTitle = "Stop Managing the Proxy"

    /// What Stop Managing costs, said before the second click.
    public static func stopManagingQuestion(
        choice: ManagedProxyOnboardingChoice?,
        phase: ManagedProxyModel.Phase,
        facts: DeckManagedProxy?
    ) -> String {
        var text = "ModelDeck stops its proxy for good, and you can't turn it back on here. Codex sent through it stops working until you run your own proxy."
        if let using = facts?.claudeStillUsing, !using.isEmpty {
            // One of them can use another proxy on this Mac, which may lead here.
            text += " Claude for \(names(using)) still goes through a proxy on this Mac, so it may stop too."
        }
        if phase == .externalInstanceDetected {
            text += " The proxy that is running now keeps running until you restart this Mac."
        }
        if choice == .managedEnabled, (facts?.claudeSignins ?? 0) > 0 {
            text += " The old Claude sign-ins below can't be deleted from here afterwards."
        }
        return text
    }

    // Claude sign-ins left in the proxy
    public static let signinsTitle = "Old Claude sign-ins in the proxy"
    public static let signinsInUse = "You can delete these once no Claude subscription uses the proxy."
    public static let deleteQuestionTitle = "Delete this old Claude sign-in?"
    public static let deleteConfirmTitle = "Delete Sign-in"
    public static let deleteCancelTitle = "Keep It"

    /// Names only, where the proxy is not one ModelDeck set up.
    public static func signinsLeftAlone(_ signins: [ProxyClaudeSignin]) -> String {
        "The proxy's folder still holds Claude sign-ins: \(names(signins.map(\.name))). ModelDeck leaves them alone."
    }

    /// `clientKeys`: keys handed to other computers or tools. ModelDeck can't
    /// see whether one of them still sends Claude through the proxy.
    public static func deleteQuestion(_ signin: ProxyClaudeSignin, clientKeys: Int) -> String {
        "This deletes \(signin.file), the proxy's own Claude sign-in"
            + (signin.email.map { " for \($0)" } ?? "")
            + ". It is gone for good: ModelDeck keeps no other copy. ModelDeck does not know whether the sign-in also ends at Anthropic."
            + (clientKeys > 0
                ? " Another computer or tool may still use this proxy. If it sends Claude through it, that stops working."
                : "")
    }

    // The deck, once
    public static let builtInProxyEnding =
        "The next version removes ModelDeck's built-in proxy. If you send Codex through it, see Settings → General → Managed proxy."
}

// MARK: - Model

/// The saved choice, Stop Managing with its restore steps, and the old Claude
/// sign-ins. `ManagedProxyModel` owns every lifecycle mechanic, reached here
/// only through `stopManagedProxy`.
@MainActor
public final class ManagedProxyOnboardingModel: ObservableObject {
    public struct Dependencies {
        public var store: any ManagedProxyOnboardingStoring
        public var signins: any ProxyClaudeSigninServing
        public var uid: UInt32
        public var stopManagedProxy: @MainActor () async -> Void

        public init(
            store: any ManagedProxyOnboardingStoring,
            signins: any ProxyClaudeSigninServing,
            uid: UInt32 = getuid(),
            stopManagedProxy: @escaping @MainActor () async -> Void
        ) {
            self.store = store
            self.signins = signins
            self.uid = uid
            self.stopManagedProxy = stopManagedProxy
        }
    }

    /// What `stopManagingProxy()` printed, until the user dismisses it.
    @Published public private(set) var restoreInstructions: RestoreInstructions?
    @Published public private(set) var claudeSignins: [ProxyClaudeSignin] = []
    /// Why the last read or delete of a sign-in did not happen.
    @Published public private(set) var signinError: String?

    public var choice: ManagedProxyOnboardingChoice? { deps.store.choice }
    /// Only a proxy ModelDeck set up itself offers the delete; the daemon
    /// holds the same rule.
    public var canDeleteSignins: Bool { choice == .managedEnabled }

    private let deps: Dependencies

    public init(dependencies: Dependencies) {
        self.deps = dependencies
        if dependencies.store.restorePending { showRestoreInstructions() }
    }

    // MARK: Stop Managing

    /// Detach cleanly, then PRINT what the user's own setup needs to take
    /// over again.
    public func stopManagingProxy() async {
        await deps.stopManagedProxy()
        // .coexist claims the user runs their OWN proxy: true only when
        // adoption took one over (PR #433 review).
        deps.store.choice = deps.store.adoptedSupervision == nil ? .managedDeclined : .coexist
        deps.store.restorePending = true
        showRestoreInstructions()
    }

    public func dismissRestoreInstructions() {
        deps.store.restorePending = false
        restoreInstructions = nil
    }

    private func showRestoreInstructions() {
        restoreInstructions = managedProxyRestoreInstructions(for: deps.store.adoptedSupervision, uid: deps.uid)
    }

    // MARK: Claude sign-ins

    public func loadClaudeSignins() async {
        await updateSignins { try await self.deps.signins.proxyClaudeSignins() }
    }

    /// One named file, on the user's own click. The saved choice goes with
    /// the request; the daemon refuses it for anything but `managedEnabled`.
    public func deleteClaudeSignin(_ signin: ProxyClaudeSignin) async {
        guard let choice, canDeleteSignins else { return }
        await updateSignins { try await self.deps.signins.deleteProxyClaudeSignin(signin, choice: choice) }
    }

    private func updateSignins(_ request: () async throws -> [ProxyClaudeSignin]) async {
        do {
            claudeSignins = try await request()
            signinError = nil
        } catch {
            signinError = error.localizedDescription
        }
    }
}
