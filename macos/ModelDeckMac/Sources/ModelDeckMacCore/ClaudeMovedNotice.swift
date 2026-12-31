import Foundation

/// The deck message saying which Claude subscriptions ModelDeck took off its
/// proxy. It counts subscriptions rather than claiming all of them moved, and
/// comes back when another one moves after it was dismissed. One that is quiet
/// because this Mac shows a usage page was not in use here, so it is not news.
public struct ClaudeMovedNotice: Equatable, Sendable {
    public let title: String
    public let body: String
    let movedIDs: Set<String>

    /// Nil when nothing moved, or every move was already dismissed.
    init?(state: DeckState?, dismissedIDs: Set<String>) {
        let accounts = (state?.accounts ?? []).filter {
            $0.enabled && !DeckFreshness.usagePageCovers($0, proxy: state?.proxy)
        }
        let moved = accounts.filter { $0.proxyMove == .moved }
        movedIDs = Set(moved.map(\.id))
        guard !movedIDs.isSubset(of: dismissedIDs) else { return nil }
        // Only what the cards themselves ask for.
        func asksForSignIn(_ account: DeckAccount) -> Bool {
            guard account.proxyMove == .moved || account.needsSignInToLeaveProxy,
                  let card = DeckFreshness.signInRecovery(for: account, proxy: state?.proxy) else { return false }
            return card.wayOut == .signIn && card.tone == .signedOut
        }
        let needSignIn = accounts.filter(asksForSignIn).count
        title = movedIDs.count == 1
            ? "1 Claude subscription now connects directly"
            : "\(movedIDs.count) Claude subscriptions now connect directly"
        body = "ModelDeck no longer sends Claude through its proxy, because Anthropic doesn't allow it."
            + (moved.allSatisfy(asksForSignIn) ? "" : " Sessions you have open keep working.")
            + (needSignIn == 0 ? "" : " \(needSignIn)\u{A0}need\(needSignIn == 1 ? "s" : "") you to sign in once.")
    }
}
