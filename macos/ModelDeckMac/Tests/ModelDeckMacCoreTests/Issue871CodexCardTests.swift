import Foundation
import Testing
@testable import ModelDeckMacCore

/// Issue #871 (Tim, 2026-12-22): his ChatGPT plan shows as a read-only Codex
/// card, read from Codex's own session files by the usage page.
@Suite("Issue #871 — the Codex page card")
struct Issue871CodexCardTests {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    private func state(withCard: Bool = true) throws -> DeckState {
        let observed = ISO8601DateFormatter().string(from: now.addingTimeInterval(-120))
        let card = #"{"id":"page:codex:0123456789ab","provider":"codex","label":"Sample Plan","team":false,"plan":"Pro","usage":["#
            + #"{"accountId":"page:codex:0123456789ab","scope":"weekly","usedPercent":21,"remainingPercent":79,"observedAt":"\#(observed)","source":"pool-hub","stale":false,"detail":{},"hubSource":"Linux · Codex"}]}"#
        return try JSONDecoder().decode(DeckState.self, from: Data(#"{"accounts":[],"usage":[],"pageCards":[\#(withCard ? card : "")]}"#.utf8))
    }

    private func codex(_ state: DeckState) throws -> DeckColumn {
        try #require(DeckBuilder.columns(state: state, sortOrder: .lowestRemaining, now: now).first { $0.provider == .codex })
    }

    @Test func TRIPWIRE_codexCardShowsUnderCodexWithItsPlan() throws {
        let state = try state()
        let card = try #require(try codex(state).pageCards.first)
        #expect(card.label == "Sample Plan" && card.tier == "Pro" && !card.team)
        #expect(card.provider == .codex, "the single-column deck shows its Codex mark")
        #expect(card.lead?.remainingPercent == 79)
        #expect(card.sourceText == "Read 2 min ago · Linux · Codex · from the usage page")
        let claude = try #require(DeckBuilder.columns(state: state, sortOrder: .lowestRemaining, now: now).first { $0.provider == .claude })
        #expect(claude.pageCards.isEmpty)
    }

    @Test func aColumnFilledByAPageCardDoesNotSayItIsEmpty() throws {
        let filled = try codex(state())
        #expect(filled.emptyText == nil && filled.subscriptionCountText == "")
        let empty = try codex(state(withCard: false))
        #expect(empty.emptyText == "No subscriptions" && empty.subscriptionCountText == "0 subscriptions")
        let hidden = DeckColumn(provider: .codex, rows: [], hiddenAccountCount: 2, pageCards: filled.pageCards)
        #expect(hidden.emptyText == "All subscriptions hidden" && hidden.subscriptionCountText == "2 subscriptions")
    }
}
