import AppKit
import SwiftUI
import Testing
import ModelDeckMacCore
@testable import ModelDeckMac

/// Issue #784: the deck header's "Usage page" label, rendered for real in an
/// offscreen window that is never ordered front (the #719 precedent). A Mac
/// that shows another computer's page has it; without one nothing renders.
/// Its placement and spoken name are pinned at source level in
/// Issue784UsagePageHeaderTests: offscreen, SwiftUI builds no accessibility
/// tree without an assistive client to ask for one.
@MainActor
struct Issue784UsagePageLabelTests {
    private func fittingSize(_ hub: DeckProxyHub?) -> NSSize {
        let view = NSHostingView(rootView: UsagePageHeaderLabel(link: UsagePageLink(hub: hub)))
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 200, height: 40),
            styleMask: [.borderless], backing: .buffered, defer: false
        )
        window.contentView = view
        view.layoutSubtreeIfNeeded()
        return withExtendedLifetime(window) { view.fittingSize }
    }

    @Test func aPageRendersTheLabel() {
        let size = fittingSize(DeckProxyHub(url: "http://studio:3871"))
        #expect(size.width > 0)
        #expect(size.height > 0)
    }

    @Test func noPageRendersNothing() {
        #expect(fittingSize(nil) == .zero)
    }
}
