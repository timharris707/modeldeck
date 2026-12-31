import AppKit
import SwiftUI
import Testing
import ModelDeckMacCore
@testable import ModelDeckMac

/// The real card of a subscription that never had a reading, as wide as in a
/// two-column deck, with the refresh error in place of its windows.
@MainActor
struct NoReadingCardTests {
    private static let tooOld = "Update Claude Code to 2.1.352 or newer to see this subscription's numbers."

    private func size(_ error: String?, isExpanded: Bool) -> NSSize {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("modeldeck-no-reading-\(UUID().uuidString)")
        let account = DeckAccount(id: "c1", provider: "claude", label: "Studio", authState: "ok",
                                  lastRefreshError: error.map { AccountRefreshError(message: $0) })
        let card = DeckAccountRowView(
            row: DeckBuilder.rows(state: DeckState(accounts: [account], usage: []))[0],
            deckModel: DeckPopoverModel(defaults: UserDefaults(suiteName: folder.path)!),
            showsProviderMark: false, isMenuBarSource: false, isExpanded: isExpanded, onToggle: {}
        )
        return NSHostingView(rootView: card.frame(width: 300)).fittingSize
    }

    @Test func theOpenCardWrapsTheMessageAndStopsAtTenLines() {
        let usual = size(nil, isExpanded: true)
        let line = size("a\nb", isExpanded: true).height - usual.height
        #expect(line > 8)
        #expect(size(Self.tooOld, isExpanded: true).height >= usual.height + line)
        let tenLines = usual.height + 9 * line
        #expect(abs(size(String(repeating: "a long answer from a failed command ", count: 200), isExpanded: true).height - tenLines) <= 2)
        // The longest text ModelDeck itself writes here fits.
        #expect(size("spawn /private/var/x/modeldeckd ENOENT", isExpanded: true).height < tenLines)
    }

    @Test func theClosedCardStaysAsItIs() {
        #expect(size(Self.tooOld, isExpanded: false) == size(nil, isExpanded: false))
    }
}
