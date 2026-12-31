import Foundation
import Testing
@testable import ModelDeckMacCore

// Issues #279 + #280 — the UI halves.
//
// #279: the state machine behind a Claude row's "Connect directly": progress,
// the daemon's answer at the click site, and a fresh read after it. What such
// a row says is in ClaudeDirectTests.swift.
//
// #280: the seeded pill finally has an exit. The button's state machine
// lives here; the daemon owns the promotion.
//
// Placeholder labels/identities only — this repo mirrors publicly.

private func account(
    id: String = "a1",
    provider: String = "codex",
    label: String = "Studio",
    identity: String? = nil,
    proxyMove: DeckAccount.ProxyMove? = nil,
    metadata: DeckAccountMetadata? = nil
) -> DeckAccount {
    DeckAccount(
        id: id, provider: provider, label: label,
        identity: identity,
        enabled: true, isDefault: false,
        metadata: metadata,
        authState: "ok",
        proxyMove: proxyMove
    )
}

// MARK: - #279 derivations and decoding

@Suite("Connect directly: words and decoding (issue #279)")
struct ProxyPoolDerivationTests {
    @Test func anAccountWithNothingToSayRendersNothing() {
        #expect(ProxyPool.statusText(for: account()) == nil)
        #expect(!ProxyPool.offersConnectDirectly(for: account()))
    }

    @Test func theConfirmationStatesWhatHappens() {
        // Tim: "ask each time rather than make it automatic".
        let direct = ProxyPool.connectDirectlyConfirmation(label: "LoanMeld")
        #expect(direct.contains("New LoanMeld sessions"))
        // A changed address reaches a session that is already open.
        #expect(direct.hasSuffix("and sessions you have open switch over too. They use this subscription's own "
            + "Claude sign-in. If Claude asks, sign in once."))
    }

    @Test func everyPreExistingFieldStillDecodes() throws {
        // The custom decoder replaced a synthesized one — the pre-#279
        // fields must be byte-compatible, so pin a fully populated account.
        let json = """
        {"id":"a1","provider":"codex","label":"Studio","identity":"placeholder@example.test",
         "purpose":"work","color":"blue","profileRef":"/tmp/p","enabled":true,"isDefault":true,
         "authState":"signin-required","signinReason":"expired",
         "lastRefreshError":{"message":"boom"},
         "claudeStatusline":{"installed":true},
         "renew":{"available":true,"authOverride":false}}
        """
        let a = try JSONDecoder().decode(DeckAccount.self, from: Data(json.utf8))
        #expect(a.identity == "placeholder@example.test")
        #expect(a.purpose == "work")
        #expect(a.color == "blue")
        #expect(a.profileRef == "/tmp/p")
        #expect(a.isDefault)
        #expect(a.authState == "signin-required")
        #expect(a.signinReason == "expired")
        #expect(a.lastRefreshError?.message == "boom")
        #expect(a.claudeStatusline?.installed == true)
        #expect(a.renew?.available == true)
    }
}

// MARK: - #279 state machine

@Suite("Connect directly relays decided outcomes (issue #279)")
@MainActor
struct ProxyPoolModelTests {
    @Test func connectingDirectlyReReadsTheDaemonsTruth() async {
        let manager = ProxyManagerStub()
        let states = StateStub()
        let model = ProxyPoolModel(manager: manager, stateProvider: states)
        var applied = 0
        model.onStateChanged = { _ in applied += 1 }
        let a = account(provider: "claude", proxyMove: .ownAddress)

        await model.connectDirectly(account: a)

        #expect(manager.connectedIDs == ["a1"])
        #expect(model.phase(for: a.id) == nil)
        #expect(applied == 1, "the status line must render re-read state, never an optimistic echo")
    }

    @Test func aRefusedConnectDirectlyRendersTheRefusal() async {
        let manager = ProxyManagerStub(connectFailure: DaemonClientError.daemonError(
            message: "a renewal is in flight for this subscription", status: 409
        ))
        let model = ProxyPoolModel(manager: manager, stateProvider: StateStub())
        let a = account(provider: "claude", proxyMove: .ownAddress)

        await model.connectDirectly(account: a)

        #expect(model.presentation(for: a)?.display
            == .error("a renewal is in flight for this subscription"))
        // And the armed action is NOT re-offered over an unread refusal.
        #expect(model.presentation(for: a)?.display != .connectDirectly)
    }

    @Test func anUnreadOutcomeOutranksTheArmedAction() async {
        let manager = ProxyManagerStub(connectFailure: DaemonClientError.daemonError(
            message: "nope", status: 409
        ))
        let model = ProxyPoolModel(manager: manager, stateProvider: StateStub())
        let a = account(provider: "claude", proxyMove: .ownAddress)
        await model.connectDirectly(account: a)
        #expect(model.presentation(for: a)?.display == .error("nope"))
        model.dismissOutcome(accountID: a.id)
        #expect(model.presentation(for: a)?.display == .connectDirectly)
    }

    @Test func aLateFailureStillAnswersEvenIfTheRowGoesQuiet() async {
        // #199's rule: a click's answer lands at the click site. If the
        // daemon stops reporting the state mid-attempt, the row must still
        // show what happened rather than silently rendering nothing.
        let manager = ProxyManagerStub(connectFailure: DaemonClientError.daemonError(
            message: "gone", status: 409
        ))
        let model = ProxyPoolModel(manager: manager, stateProvider: StateStub())
        await model.connectDirectly(account: account(provider: "claude", proxyMove: .ownAddress))
        let presentation = model.presentation(for: account())
        #expect(presentation?.display == .error("gone"))
        #expect(presentation?.statusText == "")
    }

    @Test func noAttemptAndNothingToSayMeansNoRow() {
        let model = ProxyPoolModel(manager: ProxyManagerStub(), stateProvider: StateStub())
        #expect(model.presentation(for: account()) == nil)
    }

    @Test func aFailedPostMutationRefreshSaysSo() async {
        // Adversarial review M7: the mandatory post-mutation re-read used
        // `try?` — a failure left the row rendering pre-mutation state with
        // no hint until the next auto-refresh. It must land on the row.
        let manager = ProxyManagerStub()
        let model = ProxyPoolModel(manager: manager, stateProvider: FailingStateStub())
        let a = account(provider: "claude", proxyMove: .ownAddress)

        await model.connectDirectly(account: a)

        #expect(model.presentation(for: a)?.display == .note(ProxyPool.stateRefreshFailedText))
    }

    @Test func aFailedRefreshRidesAnUnreadError() async {
        // An unread error outranks notes in `presentation`, so the refresh
        // failure appends there — a note behind the error would never render.
        let manager = ProxyManagerStub(connectFailure: DaemonClientError.daemonError(
            message: "nope", status: 409
        ))
        let model = ProxyPoolModel(manager: manager, stateProvider: FailingStateStub())
        let a = account(provider: "claude", proxyMove: .ownAddress)

        await model.connectDirectly(account: a)

        #expect(model.presentation(for: a)?.display
            == .error("nope " + ProxyPool.stateRefreshFailedText))
    }

    @Test func aStaleRefreshNeverOverwritesANewerOne() async {
        // Adversarial review M6: two settled mutations close together mean
        // two refreshes in flight; the older response arriving LAST must not
        // roll the deck back to the state the newer one already replaced.
        let older = DeckState(accounts: [account(id: "older")])
        let newer = DeckState(accounts: [account(id: "newer")])
        let states = GatedStateStub(first: older, second: newer)
        let model = ProxyPoolModel(manager: ProxyManagerStub(), stateProvider: states)
        var applied: [String?] = []
        model.onStateChanged = { applied.append($0.accounts.first?.id) }

        let stale = Task { await model.refreshState(accountID: "a1") }
        while states.calls < 1 { await Task.yield() }
        await model.refreshState(accountID: "a1")  // newer attempt settles first
        states.release()
        await stale.value

        #expect(applied == ["newer"], "the stale refresh overwrote the newer applied state")
    }
}

// MARK: - #280

@Suite("Seeded identity gets a Verify exit (issue #280)")
struct IdentityVerifyCopyTests {
    @Test func thePillTooltipNamesBothExits() {
        // Tim's complaint: the tooltip promised a "yet" that no code path
        // could ever deliver. Both arrival stories are now named.
        #expect(IdentityVerify.pillTooltip.contains("Verify checks now"))
        #expect(IdentityVerify.pillTooltip.contains("next auto-renewal will"))
        #expect(IdentityVerify.pillAccessibilityLabel.contains("Verify checks now"))
        #expect(IdentityVerify.pillAccessibilityLabel.contains("next auto-renewal will"))
        // The button promises a read-only check — no sign-in, no quota.
        #expect(IdentityVerify.buttonTooltip.contains("read-only"))
        #expect(IdentityVerify.buttonTooltip.contains("no usage spent"))
    }

    @Test func decidedOutcomesReadHonestly() {
        #expect(IdentityVerify.failureText(for: IdentityVerification(outcome: "verified")) == nil)
        let mismatch = IdentityVerify.failureText(for: IdentityVerification(
            outcome: "mismatch", reported: "other@example.test"
        ))
        // Adversarial review MINOR-e: the roster's identity notice exists
        // only for the provider's ACTIVE account, so the line never points
        // at it — it names the identities itself.
        #expect(mismatch == "The provider is signed in as other@example.test, not this subscription's saved identity.")
        #expect(IdentityVerify.failureText(
            for: IdentityVerification(outcome: "mismatch", reported: "other@example.test"),
            expected: "placeholder@example.test"
        ) == "The provider is signed in as other@example.test, not placeholder@example.test.")
        #expect(IdentityVerify.failureText(for: IdentityVerification(outcome: "mismatch"))?
            .contains("reports a different identity") == true)
        #expect(IdentityVerify.failureText(for: IdentityVerification(
            outcome: "unavailable", detail: "Claude CLI not found."
        )) == "Claude CLI not found.")
        #expect(IdentityVerify.failureText(for: IdentityVerification(outcome: "unavailable"))
            == "Couldn't check with the provider right now.")
        // Tolerate-unknowns: never a fake success.
        #expect(IdentityVerify.failureText(for: IdentityVerification(outcome: "future-state")) != nil)
        #expect(IdentityVerify.failureText(for: IdentityVerification()) != nil)
    }

    @Test func theVerificationEnvelopeDecodesTolerantly() throws {
        let good = try JSONDecoder().decode(
            IdentityVerification.self,
            from: Data(#"{"outcome":"mismatch","reported":"other@example.test"}"#.utf8)
        )
        #expect(good.outcome == "mismatch")
        #expect(good.reported == "other@example.test")
        let odd = try JSONDecoder().decode(
            IdentityVerification.self, from: Data(#"{"outcome":42}"#.utf8)
        )
        #expect(odd.outcome == nil)
        #expect(IdentityVerify.failureText(for: odd) != nil)
    }
}

@Suite("Verify button state machine (issue #280)")
@MainActor
struct IdentityVerifyModelTests {
    private var seeded: DeckAccount {
        account(metadata: DeckAccountMetadata(identitySource: "seed"))
    }

    @Test func theButtonRendersOnlyBesideThePill() {
        let model = IdentityVerifyModel(verifier: VerifyStub(), stateProvider: StateStub())
        #expect(seeded.isIdentitySeeded)
        #expect(model.presentation(for: seeded)?.display == .verify)
        // A verified (or never-seeded) account shows neither pill nor button.
        #expect(model.presentation(for: account()) == nil)
        #expect(model.presentation(
            for: account(metadata: DeckAccountMetadata(identitySource: "verified"))
        ) == nil)
    }

    @Test func aVerifiedIdentityLetsThePillDisappear() async {
        // The daemon promotes seed → verified itself; the fresh state drops
        // the pill, and the disappearance IS the success feedback.
        let states = StateStub()
        let model = IdentityVerifyModel(
            verifier: VerifyStub(result: .success(IdentityVerification(outcome: "verified"))),
            stateProvider: states
        )
        var applied = 0
        model.onStateChanged = { _ in applied += 1 }

        await model.verify(account: seeded)

        #expect(applied == 1)
        // Rendered against the PROMOTED account the refresh brings back.
        #expect(model.presentation(for: account()) == nil)
    }

    @Test func aMismatchNeverPromotesAndNamesBothIdentities() async {
        // Adversarial review MINOR-e: "see the identity notice above" named
        // a banner that exists only for the provider's active account — on
        // any other row it pointed at nothing. The line stands alone now.
        let model = IdentityVerifyModel(
            verifier: VerifyStub(result: .success(IdentityVerification(
                outcome: "mismatch", reported: "other@example.test"
            ))),
            stateProvider: StateStub()
        )
        let seededWithIdentity = account(
            identity: "placeholder@example.test",
            metadata: DeckAccountMetadata(identitySource: "seed")
        )
        await model.verify(account: seededWithIdentity)
        guard case .failure(let text)? = model.presentation(for: seededWithIdentity)?.display else {
            Issue.record("expected a quiet inline failure"); return
        }
        #expect(text == "The provider is signed in as other@example.test, not placeholder@example.test.")
        #expect(!text.contains("identity notice above"))
    }

    @Test func aDaemonWithoutTheEndpointFailsQuietlyAndKeepsTheButton() async {
        // The endpoint ships in a parallel lane: an app running against a
        // daemon that lacks it must degrade to a plain failure, never a
        // crash and never a fake success.
        let model = IdentityVerifyModel(
            verifier: VerifyStub(result: .failure(
                DaemonClientError.daemonError(message: "not found", status: 404)
            )),
            stateProvider: StateStub()
        )
        await model.verify(account: seeded)
        #expect(model.presentation(for: seeded)?.display == .failure("not found"))
        model.dismissOutcome(accountID: seeded.id)
        #expect(model.presentation(for: seeded)?.display == .verify)
    }

    @Test func aFailedRefreshAfterVerifySurfacesOnTheRow() async {
        // Adversarial review M7: the daemon promoted seed → verified, the
        // re-read failed, and `try?` said nothing — the pill kept rendering
        // against the daemon's truth until the next auto-refresh.
        let model = IdentityVerifyModel(
            verifier: VerifyStub(result: .success(IdentityVerification(outcome: "verified"))),
            stateProvider: FailingStateStub()
        )
        await model.verify(account: seeded)
        #expect(model.presentation(for: seeded)?.display
            == .failure(ProxyPool.stateRefreshFailedText))
        // Dismissible like every other decided outcome.
        model.dismissOutcome(accountID: seeded.id)
        #expect(model.presentation(for: seeded)?.display == .verify)
    }

    @Test func aStaleRefreshNeverOverwritesANewerVerify() async {
        // Adversarial review M6: verifies of two accounts overlap; the
        // older refresh answering LAST must not roll back the newer state.
        let older = DeckState(accounts: [account(id: "older")])
        let newer = DeckState(accounts: [account(id: "newer")])
        let states = GatedStateStub(first: older, second: newer)
        let model = IdentityVerifyModel(
            verifier: VerifyStub(result: .success(IdentityVerification(outcome: "verified"))),
            stateProvider: states
        )
        var applied: [String?] = []
        model.onStateChanged = { applied.append($0.accounts.first?.id) }
        let first = account(id: "s1", metadata: DeckAccountMetadata(identitySource: "seed"))
        let second = account(id: "s2", metadata: DeckAccountMetadata(identitySource: "seed"))

        let stale = Task { await model.verify(account: first) }
        while states.calls < 1 { await Task.yield() }
        await model.verify(account: second)  // newer attempt settles first
        states.release()
        await stale.value

        #expect(applied == ["newer"], "the stale refresh overwrote the newer applied state")
    }

    @Test func aBusyAccountIsRefusedVerbatim() async {
        let model = IdentityVerifyModel(
            verifier: VerifyStub(result: .failure(DaemonClientError.daemonError(
                message: "a renewal is in flight for this subscription", status: 409
            ))),
            stateProvider: StateStub()
        )
        await model.verify(account: seeded)
        #expect(model.presentation(for: seeded)?.display
            == .failure("a renewal is in flight for this subscription"))
    }
}

// MARK: - Stubs

private final class ProxyManagerStub: ProxyPoolManaging, @unchecked Sendable {
    private let connectFailure: Error?
    private(set) var connectedIDs: [String] = []

    init(connectFailure: Error? = nil) {
        self.connectFailure = connectFailure
    }

    func connectDirectly(accountID: String) async throws {
        connectedIDs.append(accountID)
        if let connectFailure { throw connectFailure }
    }
}

private final class VerifyStub: IdentityVerifying, @unchecked Sendable {
    enum Result { case success(IdentityVerification), failure(Error) }

    private let result: Result

    init(result: Result = .success(IdentityVerification(outcome: "verified"))) {
        self.result = result
    }

    func verifyIdentity(accountID: String) async throws -> IdentityVerification {
        switch result {
        case .success(let value): return value
        case .failure(let error): throw error
        }
    }
}

private struct StateStub: DeckStateProviding {
    func deckState() async throws -> DeckState { DeckState(accounts: [], usage: []) }
}

/// The post-mutation re-read fails (adversarial review M7).
private struct FailingStateStub: DeckStateProviding {
    func deckState() async throws -> DeckState {
        throw DaemonClientError.daemonError(message: "state unavailable", status: 500)
    }
}

/// The FIRST read parks until `release()` and answers `first`; later reads
/// answer `second` immediately — models the older refresh whose response
/// arrives after a newer one already applied (adversarial review M6).
private final class GatedStateStub: DeckStateProviding, @unchecked Sendable {
    private let first: DeckState
    private let second: DeckState
    private(set) var calls = 0
    private let stream: AsyncStream<Void>
    private let releaseGate: () -> Void

    init(first: DeckState, second: DeckState) {
        self.first = first
        self.second = second
        var continuation: AsyncStream<Void>.Continuation?
        self.stream = AsyncStream { continuation = $0 }
        let held = continuation
        self.releaseGate = { held?.finish() }
    }

    func release() { releaseGate() }

    func deckState() async throws -> DeckState {
        calls += 1
        if calls == 1 {
            for await _ in stream { break }
            return first
        }
        return second
    }
}
