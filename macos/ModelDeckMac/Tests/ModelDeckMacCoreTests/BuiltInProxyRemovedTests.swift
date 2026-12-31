import Foundation
import Testing
@testable import ModelDeckMacCore

/// The app has no proxy: it says so once to the people who had one, and there
/// is no way left to start one.
@Suite("The proxy older versions ran is gone")
@MainActor
struct BuiltInProxyRemovedTests {
    private static let withoutPage = DeckState(accounts: [])
    private static let withPage = DeckState(
        accounts: [], proxy: DeckProxyStatus(hub: DeckProxyHub(url: "http://studio:3871")))

    @Test func onlySomeoneWhoHadAProxyIsTold() {
        for (saved, told) in [
            (["managedProxyOnboardingChoice": "managedEnabled"], true),
            (["managedProxyOnboardingChoice": "adopted"], true),
            (["managedProxyRestorePending": true], true),
            (["managedProxyOnboardingChoice": "managedDeclined", "managedProxyRestorePending": true], true),
            (["managedProxyOnboardingChoice": "coexist"], false),
            (["managedProxyOnboardingChoice": "managedDeclined"], false),
            (["managedProxyRestorePending": false], false),
            ([:], false),
        ] as [([String: Any], Bool)] {
            let defaults = ScratchDefaults.make("proxy-removed")
            for (key, value) in saved { defaults.set(value, forKey: key) }
            let model = DeckPopoverModel(defaults: defaults)
            #expect(model.showsBuiltInProxyRemoved(for: Self.withoutPage) == told, "\(saved)")
            // The proxy such a Mac used ran on the other computer.
            #expect(!model.showsBuiltInProxyRemoved(for: Self.withPage), "\(saved)")
            #expect(!model.showsBuiltInProxyRemoved(for: nil), "before the first state")
            // A rollback still needs what an older version saved.
            for (key, value) in saved {
                #expect(defaults.object(forKey: key) as? NSObject == value as? NSObject, "\(key) changed")
            }
        }
    }

    @Test func dismissedItStaysAwayAndTheOldMessagesDismissalDoesNotCount() {
        let defaults = ScratchDefaults.make("proxy-removed-dismissal")
        defaults.set("managedEnabled", forKey: "managedProxyOnboardingChoice")
        // Someone who closed 1.1.31's message about what was going to happen.
        defaults.set(["builtInProxyEnding"], forKey: DeckPopoverModel.dismissedHeaderNoticesDefaultsKey)
        let model = DeckPopoverModel(defaults: defaults)
        #expect(model.showsBuiltInProxyRemoved(for: Self.withoutPage))
        model.dismissHeaderNotice(.builtInProxyRemoved)
        #expect(!model.showsBuiltInProxyRemoved(for: Self.withoutPage))
        #expect(!DeckPopoverModel(defaults: defaults).showsBuiltInProxyRemoved(for: Self.withoutPage))
        // Back on 1.1.31, its own message stays closed.
        #expect(defaults.stringArray(forKey: DeckPopoverModel.dismissedHeaderNoticesDefaultsKey)
            == ["builtInProxyEnding", "builtInProxyRemoved"])
    }

    /// Most people never used it, so that comes first.
    @Test func itSaysFirstWhoHasNothingToDo() {
        #expect(BuiltInProxyRemovedNotice.body.hasPrefix("If you never sent Codex or another tool through it, "
            + "there's nothing to do. If you did, that stops working once you restart this Mac."))
        #expect(BuiltInProxyRemovedNotice.linkTitle == "What to do")
    }

    @Test func theLinkIsThePublicPage() {
        #expect(BuiltInProxyRemovedNotice.linkURL.absoluteString
            == "https://github.com/timharris707/modeldeck/blob/main/docs/after-the-proxy.md")
    }

    /// The one-time header messages share the line that says nothing is new.
    @Test func theDeckShowsItAboveTheContentAndNotBesideNoNews() throws {
        let deck = try Self.sources().first { $0.name == "DeckPopoverView.swift" }?.text ?? ""
        let banner = try #require(deck.range(of: "            builtInProxyRemovedBanner\n"))
        let content = try #require(deck.range(of: "DeckCardScroller { content }"))
        #expect(banner.upperBound < content.lowerBound)
        #expect(deck.contains("if deckModel.showsBuiltInProxyRemoved(for: statusModel.deckState) { return false }"))
    }

    /// Settings and the deck's eye button both say what hiding a card leaves
    /// alone, and the app routes nothing.
    @Test func noTextSaysACardCountsForRouting() throws {
        for (name, text) in try Self.sources() { #expect(!text.contains("count for routing"), "\(name)") }
    }

    // MARK: Nothing starts a proxy

    /// What starting one took: a bundled program, its port, its settings file,
    /// its management key, or any of the lifecycle's own types.
    private static let startsAProxy = [
        "8317", "cliproxyapi\"", "cli-proxy-api", "ManagedProxyModel", "managedProxyModel", "ManagedProxyBundle",
        "remote-management", "auth-dir", "-claude-login", "-codex-login", "/api/managed-proxy",
    ]

    private static func sources() throws -> [(name: String, text: String)] {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Sources")
        let files = try #require(FileManager.default.enumerator(at: root, includingPropertiesForKeys: nil))
        return try files.compactMap { $0 as? URL }.filter { $0.pathExtension == "swift" }
            .map { ($0.lastPathComponent, try String(contentsOf: $0, encoding: .utf8)) }
    }

    private static func found(in text: String) -> [String] { startsAProxy.filter { text.contains($0) } }

    @Test("TRIPWIRE app-starts-no-proxy: no source holds what starting one takes")
    func nothingStartsAProxy() throws {
        let sources = try Self.sources()
        #expect(sources.count > 50, "the scan must not pass on nothing")
        for (name, text) in sources { #expect(Self.found(in: text).isEmpty, "\(name)") }
        // The scan sees one put back.
        #expect(Self.found(in: "Process().executableURL = bundle.url(forAuxiliaryExecutable: \"cliproxyapi\")") == ["cliproxyapi\""])
        #expect(Self.found(in: "let port = 8317") == ["8317"])
    }
}
