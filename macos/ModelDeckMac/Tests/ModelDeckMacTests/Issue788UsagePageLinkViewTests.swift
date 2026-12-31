import AppKit
import SwiftUI
import Testing
import ModelDeckMacCore
@testable import ModelDeckMac

/// Issue #788: the header's "Usage page" link, rendered for real in an
/// offscreen window that is never ordered front (the #719 precedent). Copy,
/// guard and spoken label are pinned in Core (Issue788UsagePageTests); these
/// pin what the view draws.
@MainActor
struct Issue788UsagePageLinkViewTests {
    private final class Width { var value = CGFloat.nan }

    /// A page that answered `answeredAgo` seconds before now. The view words
    /// the age from its own timeline, so the stamp is taken from the clock.
    private static func hub(url: String = "http://studio:3871", answeredAgo: TimeInterval) -> DeckProxyHub {
        let stamp = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-answeredAgo))
        return DeckProxyHub(url: url, lastAttemptAt: stamp, lastAnsweredAt: stamp, lastReadOk: true)
    }

    /// A page that has neither answered nor failed yet: the words alone.
    private static let unasked = DeckProxyHub(url: "http://studio:3871")

    /// The width the link takes when offered `offered` points, or all it
    /// wants when nil.
    private func width(_ hub: DeckProxyHub?, offered: CGFloat? = nil) -> CGFloat {
        let width = Width()
        let label = UsagePageHeaderLabel(link: UsagePageLink(hub: hub))
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width.value = $0 }
        let root = offered.map { AnyView(label.frame(width: $0, alignment: .leading)) } ?? AnyView(label.fixedSize())
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 600, height: 40),
            styleMask: [.borderless], backing: .buffered, defer: false
        )
        window.contentView = NSHostingView(rootView: root)
        for _ in 0..<3 {
            window.contentView?.layoutSubtreeIfNeeded()
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
        }
        return withExtendedLifetime(window) { width.value }
    }

    private func fittingSize(_ hub: DeckProxyHub?) -> NSSize {
        let view = NSHostingView(rootView: UsagePageHeaderLabel(link: UsagePageLink(hub: hub)))
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 600, height: 40),
            styleMask: [.borderless], backing: .buffered, defer: false
        )
        window.contentView = view
        view.layoutSubtreeIfNeeded()
        return withExtendedLifetime(window) { view.fittingSize }
    }

    /// An address this Mac may not open gives no label at all: words that look
    /// like a link and do nothing would be worse than none.
    @Test func noPageOrOneThatMayNotOpenRendersNothing() {
        #expect(fittingSize(nil) == .zero)
        #expect(fittingSize(Self.hub(url: "javascript:alert(1)", answeredAgo: 60)) == .zero)
        #expect(fittingSize(Self.unasked).width > 0)
    }

    @Test func theFreshnessFollowsTheLabelWhenThereIsRoom() {
        let label = width(Self.unasked)
        let link = width(Self.hub(answeredAgo: 3 * 60))
        // "answered 3 min ago" at 10 pt is far wider than 20 pt.
        #expect(link > label + 20)
        #expect(width(Self.hub(answeredAgo: 3 * 60), offered: 400) == link)
    }

    /// The single-column deck has no room for the freshness: it drops from
    /// view and the label keeps its full width rather than truncating.
    @Test func aNarrowHeaderDropsTheFreshnessAndKeepsTheLabel() {
        let label = width(Self.unasked)
        #expect(width(Self.hub(answeredAgo: 3 * 60), offered: label + 10) == label)
    }
}
