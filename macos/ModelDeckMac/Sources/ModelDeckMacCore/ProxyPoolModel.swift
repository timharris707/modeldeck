import Foundation
import Observation

// What is left of the proxy in the app: a Claude subscription ModelDeck could
// not take off a proxy address by itself. Its Settings row says why and, where
// that can work, offers "Connect directly"; so does the deck card while
// ModelDeck cannot tell whose sign-in it is. The daemon owns every mutation;
// this model asks, renders progress, and relays decided outcomes calmly — the
// AccountRenewModel / AccountSignInModel presentation pattern, one shared
// instance so the deck and Settings can never diverge.

/// Daemon seam for "Connect directly"; `DaemonClient` conforms, tests stub.
public protocol ProxyPoolManaging: Sendable {
    /// `POST /api/accounts/:id/proxy-routing/unwire`.
    func connectDirectly(accountID: String) async throws
}

extension DaemonClient: ProxyPoolManaging {}

/// Pure derivations + single-source strings for "Connect directly". Every
/// sentence a confirmation speaks lives here, tested.
public enum ProxyPool {
    /// The row's quiet status text, or nil when there is nothing to say.
    public static func statusText(for account: DeckAccount) -> String? {
        switch account.proxyMove {
        case .waiting: return waitingText
        case .ownAddress: return ownAddressText(inTheWay: account.proxyMoveInTheWay)
        case .unreadable: return unreadableTitle + ": " + unreadableText(for: account)
        default: return nil
        }
    }

    /// Whether the row offers "Connect directly".
    public static func offersConnectDirectly(for account: DeckAccount) -> Bool {
        account.proxyMove == .waiting
            || (account.proxyMove == .ownAddress && account.proxyMoveInTheWay.isEmpty)
    }

    static let waitingTitle = "Claude can't connect here"
    public static let waitingText = waitingTitle + ": this subscription still points at the old proxy"
    /// Claude rows ModelDeck left as they were, and why.
    public static let ownAddressText = "Uses an address on this Mac that ModelDeck didn't set"
    /// The daemon refuses while the person's own key is in the settings, so
    /// the row names it instead of offering a button that cannot work.
    private static func ownAddressText(inTheWay settings: [String]) -> String {
        guard !settings.isEmpty else { return ownAddressText }
        let names = settings.map { $0.hasPrefix("env.") ? String($0.dropFirst(4)) : $0 }
        return ownAddressText + ". To connect it directly, take \(names.joined(separator: " and ")) "
            + "out of its settings.json first."
    }
    /// Also for a file it can read and not safely change, such as a link. The
    /// daemon does not say which it is, so the advice has to help with both.
    static let unreadableTitle = "Claude may not work here"
    static func unreadableText(for account: DeckAccount) -> String {
        let file = account.profileRef.map { ($0 as NSString).abbreviatingWithTildeInPath + "/settings.json" }
            ?? "this subscription's settings.json"
        return "ModelDeck can't change \(file): it may have a typing mistake, or be a link to a file that still "
            + "sends Claude to an address on this Mac. Fix the mistake, or take ANTHROPIC_BASE_URL and "
            + "apiKeyHelper out of it."
    }

    /// In plain words, what will happen (Tim: "ask each time").
    public static func connectDirectlyConfirmation(label: String) -> String {
        "New \(label) sessions will stop using that address and connect straight "
            + "to Claude, and sessions you have open switch over too. They use this subscription's "
            + "own Claude sign-in. If Claude asks, sign in once."
    }

    // MARK: - Progress + outcome copy

    public static let connectingDirectlyText = "Updating settings…"

    /// Adversarial review M7: the mandatory post-mutation re-read failed, so
    /// the row may keep rendering pre-mutation state. Said out loud on the
    /// existing note/error line — never dropped silently.
    public static let stateRefreshFailedText =
        "State refresh failed — the deck may lag until the next auto-refresh."
}

/// Everything a Settings row needs to render its proxy line: derived by
/// `ProxyPoolModel.presentation(for:)`, plain values so the view stays dumb.
public struct ProxyPoolRowPresentation: Equatable, Sendable {
    /// The ONE thing the line's trailing slot shows right now, in strict
    /// precedence — the #199 rule: progress, then an unread outcome/error,
    /// and only then the armed action.
    public enum Display: Equatable, Sendable {
        /// The settings write is in flight.
        case connectingDirectly
        /// The deck could not be re-read after a click, until dismissed.
        case note(String)
        /// A daemon refusal/failure (its sanitized message verbatim).
        case error(String)
        /// The armed "Connect directly".
        case connectDirectly
        /// Status line only — nothing actionable in the trailing slot.
        case quiet
    }

    /// Why this Claude row still points at a proxy.
    public var statusText: String
    public var display: Display

    public init(statusText: String, display: Display) {
        self.statusText = statusText
        self.display = display
    }
}

/// "Connect directly" state machine, the `AccountRenewModel` shape:
/// per-account phases, decided outcomes held until dismissed, and a fresh
/// `GET /api/state` after every settled attempt so the status line renders
/// the daemon's truth — a moved account's line simply goes, which IS the calm
/// feedback.
@MainActor
public final class ProxyPoolModel: ObservableObject {
    public enum Phase: Equatable, Sendable {
        case connectingDirectly
    }

    @Published public private(set) var phases: [String: Phase] = [:]
    /// Calm informational outcomes.
    @Published public private(set) var notes: [String: String] = [:]
    /// Daemon refusals/failures, verbatim.
    @Published public private(set) var errors: [String: String] = [:]

    /// Fresh daemon state after a settled attempt; the app pushes it into
    /// `MenuBarStatusModel.apply(deckState:)` like every other mutation.
    public var onStateChanged: ((DeckState) -> Void)?
    /// The account a person just connected directly. The deck does not need to
    /// tell them about their own click.
    public var onConnectedDirectly: ((String) -> Void)?

    private let manager: any ProxyPoolManaging
    private let stateProvider: any DeckStateProviding
    public init(manager: any ProxyPoolManaging, stateProvider: any DeckStateProviding) {
        self.manager = manager
        self.stateProvider = stateProvider
    }

    public func phase(for accountID: String) -> Phase? { phases[accountID] }

    /// The row's complete rendering state; nil when there is nothing to say AND
    /// no attempt state is held (a late failure must still answer even if the
    /// state moved on).
    public func presentation(for account: DeckAccount) -> ProxyPoolRowPresentation? {
        let status = ProxyPool.statusText(for: account)
        let phase = phases[account.id]
        let note = notes[account.id]
        let error = errors[account.id]
        guard status != nil || phase != nil || note != nil || error != nil else { return nil }
        let display: ProxyPoolRowPresentation.Display
        switch phase {
        case .connectingDirectly: display = .connectingDirectly
        case nil:
            if let error { display = .error(error) }
            else if let note { display = .note(note) }
            else if ProxyPool.offersConnectDirectly(for: account) { display = .connectDirectly }
            else { display = .quiet }
        }
        return ProxyPoolRowPresentation(
            statusText: status ?? "",
            display: display
        )
    }

    /// Take this Claude subscription off the address its settings point at,
    /// after the view's confirmation. The daemon refuses with 409 while a
    /// renewal/activation is in flight; the message renders verbatim.
    public func connectDirectly(account: DeckAccount) async {
        guard phases[account.id] == nil else { return }
        phases[account.id] = .connectingDirectly
        notes[account.id] = nil
        errors[account.id] = nil
        do {
            try await manager.connectDirectly(accountID: account.id)
            phases[account.id] = nil
            onConnectedDirectly?(account.id)
        } catch {
            phases[account.id] = nil
            errors[account.id] = SettingsSyncModel.message(for: error)
        }
        // Either way, re-read state: the status line renders the daemon's
        // re-read truth, never an optimistic echo.
        await refreshState(accountID: account.id)
    }

    /// Clear a finished note or error (the line's dismiss affordance).
    public func dismissOutcome(accountID: String) {
        guard phases[accountID] == nil else { return }
        notes[accountID] = nil
        errors[accountID] = nil
    }

    /// Post-mutation refresh generation (adversarial review M6): captured
    /// before the await so an older attempt's late response can never
    /// overwrite state a newer attempt already applied.
    private var refreshGeneration = 0

    /// Internal (not private) so tests can drive overlapping refreshes.
    func refreshState(accountID: String) async {
        refreshGeneration += 1
        let generation = refreshGeneration
        do {
            let fresh = try await stateProvider.deckState()
            guard generation == refreshGeneration else { return }
            onStateChanged?(fresh)
        } catch {
            guard generation == refreshGeneration else { return }
            // Adversarial review M7: `try?` dropped this failure and the row
            // contradicted the daemon until the next auto-refresh. Ride the
            // row's existing note/error line — an unread error outranks
            // notes in `presentation`, so append to whichever renders.
            let line = ProxyPool.stateRefreshFailedText
            if let existing = errors[accountID] {
                if !existing.contains(line) { errors[accountID] = existing + " " + line }
            } else if let existing = notes[accountID] {
                if !existing.contains(line) { notes[accountID] = existing + " " + line }
            } else {
                notes[accountID] = line
            }
        }
    }
}
