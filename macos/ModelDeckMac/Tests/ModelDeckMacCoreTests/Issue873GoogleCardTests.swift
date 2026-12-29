import Foundation
import Testing
@testable import ModelDeckMacCore

/// Issue #873 (Tim, 2026-12-22): his Google AI plan shows as a read-only card,
/// read by the usage page only when a person opens Model Deck.
@Suite("Issue #873 — the Google page card")
struct Issue873GoogleCardTests {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    private func state(problem: String? = nil, email: String? = nil) throws -> DeckState {
        let observed = ISO8601DateFormatter().string(from: now.addingTimeInterval(-7200))
        let row = { (scope: String, left: Int) in
            #"{"accountId":"page:google:0123456789ab","scope":"\#(scope)","usedPercent":\#(100 - left),"remainingPercent":\#(left),"observedAt":"\#(observed)","source":"pool-hub","stale":false,"detail":{},"hubSource":"Studio · Google"}"#
        }
        let extra = problem.map { #","problem":"\#($0)""# } ?? ""
        let who = email.map { #","email":"\#($0)""# } ?? ""
        let card = #"{"id":"page:google:0123456789ab","provider":"google","label":"Google AI","team":false,"plan":"Ultra"\#(extra)\#(who),"usage":[\#(row("weekly", 75)),\#(row("5h", 90))]}"#
        return try JSONDecoder().decode(DeckState.self, from: Data(#"{"accounts":[],"usage":[],"pageCards":[\#(card)]}"#.utf8))
    }

    @Test func TRIPWIRE_googleCardHasItsOwnColumnOnlyWhileItExists() throws {
        let columns = DeckBuilder.columns(state: try state(), sortOrder: .lowestRemaining, now: now)
        #expect(columns.map(\.provider) == [.claude, .codex, .google])
        let card = try #require(columns.last?.pageCards.first)
        #expect(card.label == "Google AI" && card.tier == "Ultra" && card.provider == .google)
        #expect(card.windows.map(\.title) == ["5-hour limit", "Weekly · all models"])
        #expect(card.sourceText == "Read 2 hr ago · Studio · Google · from the usage page")
        #expect(card.problem == nil)
        let empty = try JSONDecoder().decode(DeckState.self, from: Data(#"{"accounts":[],"usage":[]}"#.utf8))
        #expect(DeckBuilder.columns(state: empty, sortOrder: .lowestRemaining, now: now).map(\.provider) == [.claude, .codex])
    }

    @Test func aFailedReadingKeepsTheNumbersAndSaysWhy() throws {
        let columns = DeckBuilder.columns(state: try state(problem: "Google’s program is signed out"), sortOrder: .lowestRemaining, now: now)
        let card = try #require(columns.last?.pageCards.first)
        #expect(card.problem == "Google’s program is signed out")
        #expect(card.windows.count == 2)
    }

    @Test func TRIPWIRE_aCardNeverReadYetShowsWhyInsteadOfNoSubscriptions() throws {
        for provider in ["google", "codex"] {
            let card = #"{"id":"page:\#(provider):0123456789ab","provider":"\#(provider)","label":"Sample","team":false,"problem":"Not installed here","usage":[]}"#
            let state = try JSONDecoder().decode(DeckState.self, from: Data(#"{"accounts":[],"usage":[],"pageCards":[\#(card)]}"#.utf8))
            let columns = DeckBuilder.columns(state: state, sortOrder: .lowestRemaining, now: now)
            let column = try #require(columns.first { $0.provider.rawValue == provider })
            #expect(column.pageCards.map(\.problem) == ["Not installed here"])
            #expect(column.pageCards.first?.lead == nil)
            #expect(column.emptyText == nil)
        }
    }

    /// Tim, 2026-12-22: the email had replaced where the card was read.
    @Test func aKnownAccountReadsLikeAnAccountCard() throws {
        let columns = DeckBuilder.columns(state: try state(email: "sample@example.invalid"), sortOrder: .lowestRemaining, now: now)
        let card = try #require(columns.last?.pageCards.first)
        #expect(card.sourceText == "Read 2 hr ago · Studio · Google")
        #expect(card.email == "sample@example.invalid", "shown with the deck's email setting on")
    }

    @Test func googleIsNoAccountToAddOrWarnAbout() {
        #expect(!DeckProvider.addableCases.contains(.google))
        #expect(DeckProvider.google.hasAvailabilityHealth == false)
    }

    private final class Calls: @unchecked Sendable, DeckOpenReporting, DeckStateProviding {
        private let lock = NSLock()
        private var log: [String] = []
        let refreshing: Bool
        let holdsReadUntilOpened: Bool
        init(refreshing: Bool, holdsReadUntilOpened: Bool = false) { self.refreshing = refreshing; self.holdsReadUntilOpened = holdsReadUntilOpened }
        var all: [String] { lock.withLock { log } }
        private func note(_ s: String) { lock.withLock { log.append(s) } }
        func reportDeckOpened() async throws -> Bool { note("opened"); return refreshing }
        func deckState() async throws -> DeckState {
            note("state")
            if holdsReadUntilOpened, !all.contains("opened") {
                while !all.contains("opened") { await Task.yield() }
                try? await Task.sleep(nanoseconds: 50_000_000) // still in flight when the follow-up comes
            }
            return try JSONDecoder().decode(DeckState.self, from: Data(#"{"accounts":[],"usage":[]}"#.utf8))
        }
    }

    @MainActor @Test func TRIPWIRE_onlyAnOpenedDeckReportsItAndReadsAgainForANewReading() async {
        for (refreshing, expected) in [(true, ["state", "opened", "state", "state", "state"]), (false, ["state", "opened", "state"])] {
            let calls = Calls(refreshing: refreshing)
            let model = MenuBarStatusModel(evaluator: StubEvaluator(results: [.success(nil)]), stateProvider: calls, deckOpenReporter: calls, openFollowUpDelays: [0, 0])
            await model.deckOpened()
            #expect(calls.all == expected)
            await model.refresh()
            #expect(calls.all == expected + ["state"], "a background refresh never says the deck was opened")
        }
    }

    /// Issue #883: opened while the service restarted after an app update, the
    /// report was refused once and dropped, and Google's numbers stayed a week old.
    @MainActor @Test func TRIPWIRE_anOpenDuringAServiceRestartIsReportedOnceItAnswers() async {
        final class Restarting: @unchecked Sendable, DeckOpenReporting {
            private let lock = NSLock()
            private var tries = 0
            let refusals: Int
            init(refusals: Int) { self.refusals = refusals }
            var count: Int { lock.withLock { tries } }
            func reportDeckOpened() async throws -> Bool {
                if lock.withLock({ tries += 1; return tries <= refusals }) { throw URLError(.cannotConnectToHost) }
                return false
            }
        }
        for (refusals, tries, reads) in [(2, 3, 2), (99, 4, 1)] {
            let service = Restarting(refusals: refusals)
            let calls = Calls(refreshing: false)
            let model = MenuBarStatusModel(evaluator: StubEvaluator(results: [.success(nil)]), stateProvider: calls, deckOpenReporter: service, openFollowUpDelays: [], openRetryDelays: [0.001, 0.001, 0.001])
            await model.deckOpened()
            #expect(service.count == tries)
            #expect(calls.all.count == reads)
        }
    }

    /// PR #874 review: a follow-up that met a read in flight was dropped.
    @MainActor @Test func TRIPWIRE_aFollowUpWaitsForAReadInFlightAndThenReadsAgain() async {
        let calls = Calls(refreshing: false, holdsReadUntilOpened: true)
        let model = MenuBarStatusModel(evaluator: StubEvaluator(results: [.success(nil)]), stateProvider: calls, deckOpenReporter: calls, openFollowUpDelays: [])
        let background = Task { await model.refresh() }
        while calls.all.isEmpty { await Task.yield() }
        await model.deckOpened()
        await background.value
        #expect(calls.all == ["state", "opened", "state"])
    }
}
