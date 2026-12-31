import AppKit
import SwiftUI
import Testing
import ModelDeckMacCore
@testable import ModelDeckMac

/// The Settings row of a Claude subscription that still points at a proxy: its
/// sentence is longer than the window is wide, and the part that would be cut
/// off is the part to act on. Rendered in a hosting view with no window.
@MainActor
struct ClaudeOwnAddressRowTests {
    private func height(
        _ move: DeckAccount.ProxyMove?, inTheWay: [String] = [],
        display: ProxyPoolRowPresentation.Display = .quiet, width: CGFloat = 480
    ) -> CGFloat {
        let account = DeckAccount(
            id: "a1", provider: "claude", label: "Studio", identity: "studio@example.com",
            profileRef: "/Users/example/.claude-accounts/studio", authState: "ok",
            proxyMove: move, proxyMoveInTheWay: inTheWay
        )
        let proxy = ProxyPool.statusText(for: account).map { ProxyPoolRowPresentation(statusText: $0, display: display) }
        let row = AccountRosterRow(
            account: account, isBusy: false, canEdit: true, onEdit: {}, onRemove: {}, proxy: proxy,
            onConnectDirectly: {}
        )
        // 480 is what the 520-point window leaves a row.
        let view = NSHostingView(rootView: row.frame(width: width))
        view.layoutSubtreeIfNeeded()
        return view.fittingSize.height
    }

    @Test func theSentenceWrapsInsteadOfLosingTheName() {
        #expect(height(.ownAddress, inTheWay: ["env.ANTHROPIC_AUTH_TOKEN"]) > height(.ownAddress) + 8)
        #expect(height(.unreadable) > height(.ownAddress) + 8)
    }

    /// The same beside the button, which is itself taller than one line.
    @Test func theSentenceWrapsBesideTheButtonToo() {
        #expect(height(.waiting, display: .connectDirectly)
            > height(.waiting, display: .connectDirectly, width: 900) + 4)
    }

    /// Every other row keeps the height it had before the line existed.
    @Test func aRowWithNothingToSayHasNoLine() {
        #expect(height(.moved) == height(nil))
        #expect(height(.moved) < height(.ownAddress))
    }
}
