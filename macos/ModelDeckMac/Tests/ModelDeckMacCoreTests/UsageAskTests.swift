import Foundation
import Testing
@testable import ModelDeckMacCore

// The service asks Claude Code for a subscription's numbers, at most every 5
// minutes. It renews no sign-in and reads none from the Keychain, so the app no
// longer speaks of either. Placeholder labels and emails only.

private let now = Date(timeIntervalSince1970: 1_800_000_000)

private func deck(_ provider: String, secondsAgo: TimeInterval, error: String? = nil) -> DeckState {
    DeckState(
        accounts: [DeckAccount(
            id: "a1", provider: provider, label: "Studio", authState: "ok",
            lastRefreshError: error.map { AccountRefreshError(message: $0) }
        )],
        usage: [UsageSnapshot(
            accountId: "a1", scope: "weekly", remainingPercent: 50,
            observedAt: ISO8601DateFormatter().string(from: now.addingTimeInterval(-secondsAgo))
        )]
    )
}

@Suite("TRIPWIRE claude-card-age: a short refresh interval does not make a Claude card look old between two asks")
struct ClaudeCardAgeTests {
    /// The card and the footer judge by the same rule.
    private func isOld(_ provider: String, secondsAgo: TimeInterval, interval: TimeInterval) throws -> Bool {
        let state = deck(provider, secondsAgo: secondsAgo)
        let card = try #require(DeckBuilder.rows(state: state, now: now).first)
            .staleness(now: now, autoRefreshInterval: interval) != nil
        let footer = DeckFreshness.footerBreakdown(state: state, now: now, autoRefreshInterval: interval)
        #expect(footer.hasUnexplained == card)
        return card
    }

    @Test func withAOneMinuteInterval() throws {
        #expect(try !isOld("claude", secondsAgo: 600, interval: 60))
        #expect(try isOld("claude", secondsAgo: 601, interval: 60))
        for provider in ["codex", "grok"] {
            #expect(try !isOld(provider, secondsAgo: 120, interval: 60))
            #expect(try isOld(provider, secondsAgo: 121, interval: 60))
        }
    }

    @Test(arguments: ["claude", "codex"])
    func aLongerIntervalCountsForEveryProvider(provider: String) throws {
        #expect(try !isOld(provider, secondsAgo: 3_600, interval: 1_800))
        #expect(try isOld(provider, secondsAgo: 3_601, interval: 1_800))
    }
}

@Suite("What the card says after a failed ask")
struct FailedAskWordsTests {
    private static let tooOld = "Update Claude Code to 2.1.352 or newer to see this subscription's numbers."

    @Test func theAgeLineAndTheFooterCarryTheServicesOwnSentence() throws {
        let state = deck("claude", secondsAgo: 2_400, error: Self.tooOld)
        let line = try #require(DeckBuilder.rows(state: state, now: now).first?.staleness(now: now, autoRefreshInterval: 300))
        #expect(line.text == "Data from 40 min ago")
        #expect(DeckWarningExplanation.stale(line).body == "Data from 40 min ago — Last refresh failed: \(Self.tooOld)")
        #expect(DeckFreshness.footerFreshnessExplanation(state: state, now: now, autoRefreshInterval: 300).body
            .hasSuffix("• Studio — data from 40 min ago · last refresh failed: \(Self.tooOld)"))
    }

    /// The open card of a subscription that never had a reading.
    private func openCard(_ error: String?, signedIn: Bool = true, page: Bool = false) throws -> DeckAccountRow {
        var state = deck("claude", secondsAgo: 0, error: error)
        state.usage = []
        if !signedIn {
            state.accounts[0].authState = "signin-required"
            state.accounts[0].signinReason = "missing"
        }
        if page { state.proxy = DeckProxyStatus(hub: DeckProxyHub(url: "http://studio:3871")) }
        return try #require(DeckBuilder.rows(state: state, now: now).first)
    }

    @Test("TRIPWIRE no-reading-says-why: a card that never had a number shows the refresh error itself")
    func aCardWithoutAReadingSaysWhy() throws {
        let card = try openCard(Self.tooOld)
        #expect(card.noWindowsText == Self.tooOld)
        // No other line on the card would say it.
        #expect(card.staleness(now: now, autoRefreshInterval: 300) == nil)
        #expect(card.signInRecovery == nil)
        #expect(try openCard("spawn /private/var/x/modeldeckd ENOENT").noWindowsText == DeckFreshness.helperMissingReason)
    }

    @Test func otherEmptyCardsKeepTheirLine() throws {
        let usual = "No usage windows reported"
        #expect(try openCard(nil).noWindowsText == usual)
        #expect(try openCard("").noWindowsText == usual)
        let signedOut = try openCard("This subscription is signed out", signedIn: false)
        #expect(signedOut.noWindowsText == usual)
        #expect(signedOut.signInRecovery?.text == "Sign in needed")
        let onThePage = try openCard("This subscription is signed out", signedIn: false, page: true)
        #expect(onThePage.noWindowsText == usual)
        #expect(onThePage.usagePageNotice(now: now) != nil)
        // It had a reading, only without a window to draw: the age line has the error.
        var read = try openCard(Self.tooOld)
        read.newestObservedAt = now.addingTimeInterval(-2_400)
        #expect(read.noWindowsText == usual)
        #expect(read.staleness(now: now, autoRefreshInterval: 300)?.tooltip.contains(Self.tooOld) == true)
    }

    /// One Claude Code may take 60 s to answer and 15 s more to end.
    @Test func refreshWaitsTwoMinutes() async throws {
        let transport = StubTransport(stubs: [
            .init(status: 200, body: #"{"token":"placeholder-session-token"}"#),
            .init(status: 200, body: #"{"checkedAt":"2026-12-31T00:00:00.000Z"}"#),
        ])
        try await DaemonClient(configuration: DaemonConfiguration(port: 43287), transport: transport).refreshUsage()
        let post = try #require(transport.requests.last)
        #expect(post.url?.path == "/api/refresh")
        #expect(post.timeoutInterval == 120)
    }
}

@Suite("TRIPWIRE service-1.1.32: what an older service still sends about renewal and the Keychain")
struct OlderServiceTests {
    private func account(_ fields: String) throws -> DeckAccount {
        try JSONDecoder().decode(DeckAccount.self, from: Data("""
        {"id":"a1","provider":"claude","label":"Studio","enabled":true,"isDefault":false,\(fields)}
        """.utf8))
    }

    @Test func aRenewObjectOfAnyShapeIsIgnored() throws {
        let plain = try account(#""authState":"signin-required","signinReason":"expired""#)
        #expect(plain.healthChip == .idleSignIn)
        for renew in [#"{"available":true,"consecutiveFailures":3,"lastAttempt":{"outcome":"failed","detail":"no"}}"#, #""odd""#, "7"] {
            #expect(try account(#""authState":"signin-required","signinReason":"expired","renew":\#(renew)"#) == plain)
        }
    }

    /// Not Healthy and not signed out: the age line carries the service's reason.
    @Test func aBlockedKeychainIsUnknownWithTheServicesReason() throws {
        let blocked = try account(#""authState":"keychain-denied","lastRefreshError":{"message":"macOS blocked the read"}"#)
        #expect(blocked.healthChip == .unknown)
        var state = deck("claude", secondsAgo: 57_600)
        state.accounts = [blocked]
        let row = try #require(DeckBuilder.rows(state: state, now: now).first)
        #expect(row.signInRecovery == nil)
        #expect(row.staleness(now: now, autoRefreshInterval: 300)?.tooltip
            == "Data from 16 hr ago — Last refresh failed: macOS blocked the read")
        #expect(AvailabilityHealthEngine.pool(for: .claude, state: state, now: now).accounts.isEmpty)
    }
}
