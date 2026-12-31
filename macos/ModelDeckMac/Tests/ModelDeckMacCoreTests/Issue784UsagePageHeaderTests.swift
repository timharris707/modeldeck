import Foundation
import Testing
@testable import ModelDeckMacCore

// Issue #784: a Mac that shows another computer's usage page says so in one
// quiet label beside the wordmark, and nothing else on the deck changes shape.
// `proxy.hub` decides it. A daemon up to 1.1.31 also sends a role, which says
// nothing the app acts on.

@Suite("Issue #784 — the page decides, never the role")
struct Issue784RoleIsIgnoredTests {
    private func state(_ extra: String) throws -> DeckState {
        let json = #"{"accounts": [{"id": "a1", "provider": "claude", "label": "Work", "enabled": true, "isDefault": true}], "usage": []\#(extra)}"#
        return try JSONDecoder().decode(DeckState.self, from: Data(json.utf8))
    }

    @Test("no page means no link, whatever the role says and however the block is malformed")
    func withoutAPage() throws {
        for extra in [
            "",
            #", "proxy": {"role": "remote"}"#,
            #", "proxy": {"role": "host"}"#,
            #", "proxy": {"role": "relay"}"#,
            #", "proxy": {"role": 1}"#,
            #", "proxy": {}"#,
            #", "proxy": "remote""#,
            #", "proxy": null"#,
        ] {
            let decoded = try state(extra)
            #expect(UsagePageLink(hub: decoded.proxy?.hub) == nil, "\(extra)")
            #expect(decoded.accounts.map(\.id) == ["a1"], "\(extra) must not cost the rest of the state")
        }
    }

    @Test("a page alone is enough: a daemon without roles shows the same link")
    func withAPage() throws {
        for role in ["", #""role": "remote", "#, #""role": 1, "#] {
            let decoded = try state(#", "proxy": {\#(role)"hub": {"url": "http://studio:3871"}}"#)
            #expect(UsagePageLink(hub: decoded.proxy?.hub)?.page.absoluteString == "http://studio:3871", "\(role)")
        }
    }
}

// MARK: - TRIPWIRES on the app layer

@Suite("Issue #784 — TRIPWIRES on the app layer")
struct Issue784AppSourceTripwireTests {
    private struct AnchorMissing: Error, CustomStringConvertible {
        let anchor: String
        var description: String { "anchor not found: \(anchor)" }
    }

    private static let packageRoot = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent()
        .deletingLastPathComponent()
        .deletingLastPathComponent()

    private static func source(_ relativePath: String) throws -> String {
        try String(contentsOf: packageRoot.appendingPathComponent(relativePath), encoding: .utf8)
    }

    /// The braced block that opens at `anchor`: from the anchor through the
    /// brace that closes the first one it opens.
    private static func block(in text: Substring, openingAt anchor: String) throws -> Substring {
        guard let start = text.range(of: anchor) else { throw AnchorMissing(anchor: anchor) }
        var depth = 0
        var index = start.lowerBound
        while index < text.endIndex {
            switch text[index] {
            case "{":
                depth += 1
            case "}":
                depth -= 1
                if depth == 0 { return text[start.lowerBound...index] }
            default:
                break
            }
            index = text.index(after: index)
        }
        throw AnchorMissing(anchor: anchor)
    }

    /// Deck space is sacred: the label sits in the header's existing line,
    /// beside the wordmark — after the wordmark's combined accessibility
    /// element closes, so it is never swallowed (#65/#113/#272) — and never
    /// in the deck's vertical stack.
    @Test("TRIPWIRE usage-page-label: in the header line, outside the wordmark's element, not a row")
    func labelLivesInTheHeaderLine() throws {
        let deck = try Self.source("Sources/ModelDeckMac/DeckPopoverView.swift")
        let header = try #require(deck.range(of: "private var header: some View {"))
        let spacer = try #require(deck.range(of: "Spacer()", range: header.upperBound..<deck.endIndex))
        let leading = deck[header.upperBound..<spacer.lowerBound]
        let combine = try #require(leading.range(of: ".accessibilityElement(children: .combine)"))
        let label = try #require(leading.range(
            of: "UsagePageHeaderLabel(link: UsagePageLink(hub: statusModel.deckState?.proxy?.hub))"))
        #expect(combine.upperBound <= label.lowerBound,
                "the label must follow the wordmark's combined element, not sit inside it")

        let bodyStart = try #require(deck.range(of: "var body: some View {"))
        let bodyEnd = try #require(deck.range(of: "Divider()", range: bodyStart.upperBound..<deck.endIndex))
        #expect(!deck[bodyStart.upperBound..<bodyEnd.lowerBound].contains("UsagePageHeaderLabel"),
                "the label moved into the deck's row stack")

        // The label is a leaf with its own spoken name; it combines nothing.
        let view = try Self.block(in: deck[...], openingAt: "struct UsagePageHeaderLabel: View {")
        #expect(view.contains(".accessibilityLabel(UsagePage.accessibilityLabel(freshness: freshness))"))
        #expect(!view.contains(".accessibilityElement("))
    }
}
