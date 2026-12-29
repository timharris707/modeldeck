import AppKit
import SwiftUI
import Testing
import ModelDeckMacCore
@testable import ModelDeckMac

/// The Settings row that names a setting to take out is longer than the
/// window is wide, and the name sits in the part that would be cut off.
/// Rendered in a hosting view with no window.
@MainActor
struct ClaudeOwnAddressRowTests {
    private func height(inTheWay: [String]) -> CGFloat {
        let account = DeckAccount(
            id: "a1", provider: "claude", label: "Studio", identity: "studio@example.com", authState: "ok",
            proxyMove: .ownAddress, proxyMoveInTheWay: inTheWay
        )
        let proxy = ProxyPoolRowPresentation(statusText: ProxyPool.statusText(for: account) ?? "", display: .quiet)
        let row = AccountRosterRow(
            account: account, isBusy: false, canEdit: true, onEdit: {}, onRemove: {}, proxy: proxy
        )
        // What the 520-point window leaves a row.
        let view = NSHostingView(rootView: row.frame(width: 480))
        view.layoutSubtreeIfNeeded()
        return view.fittingSize.height
    }

    @Test func theSentenceWrapsInsteadOfLosingTheName() {
        #expect(height(inTheWay: ["env.ANTHROPIC_AUTH_TOKEN"]) > height(inTheWay: []) + 8)
    }
}
