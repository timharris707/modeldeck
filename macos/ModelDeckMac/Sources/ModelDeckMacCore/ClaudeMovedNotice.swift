import Foundation

/// The deck message saying which Claude subscriptions ModelDeck took off its
/// proxy. It counts subscriptions rather than claiming all of them moved, and
/// comes back when another one moves after it was dismissed.
public struct ClaudeMovedNotice: Equatable, Sendable {
    public let title: String
    public let body: String
    let movedIDs: Set<String>

    /// Nil when nothing moved, or every move was already dismissed.
    init?(state: DeckState?, dismissedIDs: Set<String>) {
        let accounts = (state?.accounts ?? []).filter(\.enabled)
        movedIDs = Set(accounts.filter { $0.proxyMove == .moved }.map(\.id))
        guard !movedIDs.isSubset(of: dismissedIDs) else { return nil }
        let waiting = accounts.filter(\.needsSignInToLeaveProxy).count
        title = movedIDs.count == 1
            ? "1 Claude subscription now connects directly"
            : "\(movedIDs.count) Claude subscriptions now connect directly"
        body = "ModelDeck no longer sends Claude through its proxy, because Anthropic doesn't allow it. "
            + "Sessions you have open keep working."
            + (waiting == 0 ? "" : " \(waiting)\u{A0}more need\(waiting == 1 ? "s" : "") you to sign in once.")
    }
}
