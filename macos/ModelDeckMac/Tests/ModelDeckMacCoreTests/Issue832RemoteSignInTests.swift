import Foundation
import Testing
@testable import ModelDeckMacCore

/// A Mac that shows another computer's usage page: a subscription with no
/// sign-in here is quiet, and one that was signed in here is not.
@Suite("Issue #832 — sign-ins on a Mac that shows a usage page")
struct Issue832RemoteSignInTests {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    private func state(page: Bool = true, active: Bool = false, failed: Bool = false, readOk: Bool = true, reason: String = "missing") -> DeckState {
        let answered = ISO8601DateFormatter().string(from: now.addingTimeInterval(-60))
        let failure = ISO8601DateFormatter().string(from: now)
        return DeckState(
            accounts: [DeckAccount(id: "test", provider: "codex", label: "Test", isDefault: active, authState: "signin-required", signinReason: reason)],
            usage: [UsageSnapshot(accountId: "test", scope: "5h", remainingPercent: 50, observedAt: answered, stale: true)],
            proxy: DeckProxyStatus(hub: page ? DeckProxyHub(
                url: "https://usage.example.test/usage", lastAnsweredAt: answered,
                lastFailedAt: failed ? failure : nil, lastReadOk: readOk
            ) : nil)
        )
    }

    private func footer(_ state: DeckState) -> String {
        DeckFreshness.explainedFooterText(DeckFreshness.footerBreakdown(
            state: state, now: now, autoRefreshInterval: 300
        ))
    }

    @Test func missingWithAHealthyPageIsNotSignedOut() throws {
        let state = state()
        let row = try #require(DeckBuilder.rows(state: state, now: now).first)
        #expect(row.signInRecovery == nil)
        #expect(row.usagePageNotice(now: now)?.text == "Not signed in on this Mac")
        #expect(row.usagePageNotice(now: now)?.isWarning == false)
        #expect(row.staleness(now: now, autoRefreshInterval: 300) == nil)
        #expect(row.signInRecovery(now: now, autoRefreshInterval: 300) == nil)
        #expect(footer(state).isEmpty)
        #expect(DeckPopoverModel.signInAgainTarget(accountID: "test", state: state) == nil)
    }

    @Test func missingWithAFailingPageDoesNotAskForLocalSignIn() throws {
        let state = state(failed: true)
        let row = try #require(DeckBuilder.rows(state: state, now: now).first)
        #expect(row.signInRecovery == nil)
        #expect(footer(state).isEmpty)
        #expect(row.usagePageNotice(now: now)?.text == "Usage page on usage.example.test is not answering")
        #expect(row.usagePageNotice(now: now)?.isWarning == true)
        #expect(UsagePage.freshness(try #require(state.proxy?.hub), now: now) == UsagePage.notAnswering)
    }

    @Test func aPageWithNoFreshDataWarnsWithoutLocalSignIn() throws {
        let state = state(readOk: false)
        let row = try #require(DeckBuilder.rows(state: state, now: now).first)
        #expect(row.signInRecovery == nil)
        #expect(footer(state).isEmpty)
        #expect(row.usagePageNotice(now: now)?.text == "Usage page on usage.example.test has no fresh data")
        #expect(row.usagePageNotice(now: now)?.isWarning == true)
    }

    /// Sessions on this Mac use the active subscription, so the page does not
    /// stand in for its sign-in.
    @Test func theActiveOneAsksAlsoBesideAPage() throws {
        let state = state(active: true)
        let row = try #require(DeckBuilder.rows(state: state, now: now).first)
        #expect(row.usagePageNotice(now: now) == nil)
        #expect(row.signInRecovery?.tone == .signedOut)
        #expect(footer(state) == "1 signed out")
        #expect(DeckPopoverModel.signInAgainTarget(accountID: "test", state: state) != nil)
    }

    @Test func missingWithoutAPageKeepsRecoveryAndCount() throws {
        let state = state(page: false)
        let row = try #require(DeckBuilder.rows(state: state, now: now).first)
        #expect(row.usagePageNotice(now: now) == nil)
        #expect(row.signInRecovery?.tone == .signedOut)
        #expect(footer(state) == "1 signed out")
        #expect(DeckPopoverModel.signInAgainTarget(accountID: "test", state: state) != nil)
    }

    @Test(arguments: ["expired", "revoked"])
    func otherReasonsKeepRecovery(reason: String) throws {
        for page in [false, true] {
            let state = state(page: page, reason: reason)
            let row = try #require(DeckBuilder.rows(state: state, now: now).first)
            #expect(row.usagePageNotice(now: now) == nil)
            #expect(row.signInRecovery != nil)
            #expect(footer(state) == (reason == "expired" ? "1 idle" : "1 signed out"))
        }
    }
}
