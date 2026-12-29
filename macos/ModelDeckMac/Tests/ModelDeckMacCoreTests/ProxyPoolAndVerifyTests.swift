import Foundation
import Testing
@testable import ModelDeckMacCore

// Issues #279 + #280 — the UI halves.
//
// #279: pool membership, a state machine for the daemon ops, and — the
// discipline that governs the whole feature — a machine WITHOUT the proxy
// renders nothing anywhere (#149/#174). What a Claude row says is in
// ClaudeDirectTests.swift.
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
    proxyPool: String? = nil,
    proxyMove: DeckAccount.ProxyMove? = nil,
    metadata: DeckAccountMetadata? = nil
) -> DeckAccount {
    DeckAccount(
        id: id, provider: provider, label: label,
        identity: identity,
        enabled: true, isDefault: false,
        metadata: metadata,
        authState: "ok",
        proxyPool: proxyPool, proxyMove: proxyMove
    )
}

// MARK: - #279 derivations

@Suite("Proxy pool derivations (issue #279)")
struct ProxyPoolDerivationTests {
    @Test func aMachineWithoutTheProxyRendersNothing() {
        // THE rule of this feature. No `proxyPool` key means the daemon
        // could not know pool state — not "absent". Nothing may render.
        #expect(ProxyPool.statusText(for: account()) == nil)
        #expect(ProxyPool.action(for: account()) == nil)
    }

    @Test func aMemberIsTheSettledStateAndAbsentOffersTheJoin() {
        let member = account(proxyPool: "member")
        #expect(ProxyPool.statusText(for: member) == "In pool")
        #expect(ProxyPool.action(for: member) == nil)
        let absent = account(proxyPool: "absent")
        #expect(ProxyPool.statusText(for: absent) == "Not in pool")
        #expect(ProxyPool.action(for: absent) == .join)
    }

    @Test func anUnknownPoolWordRendersNothing() {
        // Forward skew: a value this build doesn't know is not a state it
        // may guess at (the #229/#235 downgrade contract in its own
        // direction).
        let a = account(proxyPool: "quarantined")
        #expect(ProxyPool.statusText(for: a) == nil)
        #expect(ProxyPool.action(for: a) == nil)
    }

    /// Issue #784: membership and joining are the pool host's business.
    @Test func aRemoteRoleMacNeverSaysPoolOrOffersTheJoin() {
        for pool: String? in [nil, "member", "absent"] {
            #expect(ProxyPool.statusText(for: account(proxyPool: pool), role: .remote) == nil)
            #expect(ProxyPool.action(for: account(proxyPool: pool), role: .remote) == nil)
        }
    }

    /// Decision 0047: once ModelDeck's own proxy is down and won't be started,
    /// a join could only fail, and there is no pool to be outside of.
    @Test @MainActor func aProxyThatWontStartOffersNoJoin() {
        let absent = account(proxyPool: "absent")
        #expect(ProxyPool.statusText(for: absent, proxyNotNeeded: true) == nil)
        #expect(ProxyPool.action(for: absent, proxyNotNeeded: true) == nil)
        let model = ProxyPoolModel(manager: ProxyManagerStub(join: .success(ProxyPoolJoin())), stateProvider: StateStub())
        #expect(model.presentation(for: absent, proxyNotNeeded: true) == nil)
        #expect(model.presentation(for: absent)?.display == .action(.join))
        // A Claude row's own way out has nothing to do with that proxy.
        let own = account(provider: "claude", proxyMove: .ownAddress)
        #expect(model.presentation(for: own, proxyNotNeeded: true)?.display == .action(.connectDirectly))
    }

    /// Both deck layouts and the Settings row ask the lifecycle's phase. Not
    /// `proxyNeeded` or the saved choice: a proxy the person runs, and the old
    /// one while it still runs, can take a join.
    @Test func TRIPWIRE_everySurfaceAsksWhetherTheProxyWontStart() throws {
        let sources = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().appendingPathComponent("../../Sources/ModelDeckMac")
        let deck = try String(contentsOf: sources.appendingPathComponent("DeckPopoverView.swift"), encoding: .utf8)
        #expect(deck.contains("proxyNotNeeded: proxyModel.phase == .notNeeded,"), "two columns")
        #expect(deck.contains("row: row.with(proxyNotNeeded: proxyNotNeeded),"), "two columns, the card")
        #expect(deck.contains("row: row.with(proxyNotNeeded: proxyModel.phase == .notNeeded),"), "one column")
        #expect(!deck.contains("row: row,"), "a card that leaves it out")
        let settings = try String(contentsOf: sources.appendingPathComponent("SettingsWindowView.swift"), encoding: .utf8)
        #expect(settings.contains("proxyNotNeeded: managedProxyModel.phase == .notNeeded"))
    }

    @Test func aJoinThatConfirmsNoMembershipIsNotReportedAsSuccess() {
        // CodeRabbit (PR #285): decoding is shape-tolerant by policy, so an
        // older or changed daemon can answer 200 with no membership fields.
        // Claiming "Added to the proxy pool" there would be a lie the user
        // acts on.
        #expect(ProxyPool.joinOutcomeText(ProxyPoolJoin(proxyPool: "member"))
            .hasPrefix("Added to the proxy pool"))
        #expect(ProxyPool.joinOutcomeText(ProxyPoolJoin(alreadyMember: true))
            == "Already in the proxy pool.")
        let undecided = ProxyPool.joinOutcomeText(ProxyPoolJoin())
        #expect(!undecided.hasPrefix("Added to the proxy pool"))
        #expect(undecided.contains("not confirmed membership"))
    }

    @Test func everyConfirmationSentenceStatesWhatHappens() {
        // Tim: "ask each time rather than make it automatic". The join's
        // sentence must name the browser sign-in for THAT account — the
        // browser opening is the surprising part.
        let join = ProxyPool.joinConfirmation(label: "Click AI")
        #expect(join.contains("browser sign-in for Click AI"))
        #expect(join.contains("Nothing changes until"))
        let direct = ProxyPool.connectDirectlyConfirmation(label: "LoanMeld")
        #expect(direct.contains("New LoanMeld sessions"))
        // A changed address reaches a session that is already open.
        #expect(direct.hasSuffix("Sessions you have open switch over too, so this subscription "
            + "needs its own Claude sign-in."))
        // The cancel copy never claims to abort an OAuth the daemon is
        // still watching for.
        #expect(ProxyPool.joinWaitStoppedText.contains("joins the pool on its own"))
        #expect(ProxyPool.joinWaitingText == "Waiting for browser sign-in…")
    }
}

// MARK: - #279 decoding

@Suite("Proxy pool fields decode tolerantly (issue #279)")
struct ProxyPoolDecodingTests {
    private func decode(_ extra: String) throws -> DeckAccount {
        let json = """
        {"id":"a1","provider":"codex","label":"Studio","enabled":true,"isDefault":false\(extra)}
        """
        return try JSONDecoder().decode(DeckAccount.self, from: Data(json.utf8))
    }

    @Test func anOldDaemonRendersExactlyTodaysUI() throws {
        let a = try decode("")
        #expect(a.proxyPool == nil)
        #expect(ProxyPool.statusText(for: a) == nil)
    }

    @Test func theNewFieldsDecode() throws {
        #expect(try decode(#","proxyPool":"member""#).proxyPool == "member")
    }

    @Test func anUnexpectedShapeNeverFailsTheAccount() throws {
        // The AccountRenewAttempt policy: a field this build can't read is
        // an absent field, never a dead roster row.
        let a = try decode(#","proxyPool":7"#)
        #expect(a.label == "Studio")
        #expect(a.proxyPool == nil)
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
         "renew":{"available":true,"authOverride":false},
         "proxyWeight":8}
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
        #expect(a.proxyWeight == 8)
    }
}

// MARK: - #279 state machine

@Suite("Proxy pool model relays decided outcomes (issue #279)")
@MainActor
struct ProxyPoolModelTests {
    @Test func aSettledJoinShowsTheOutcomeAndRefreshesState() async {
        let manager = ProxyManagerStub(join: .success(ProxyPoolJoin(proxyPool: "member")))
        let states = StateStub()
        let model = ProxyPoolModel(manager: manager, stateProvider: states)
        var applied = 0
        model.onStateChanged = { _ in applied += 1 }
        let a = account(proxyPool: "absent")

        model.beginJoin(account: a)
        #expect(model.phase(for: a.id) == .joining)
        #expect(model.presentation(for: a)?.display == .joinWaiting)
        await model.joinTasks[a.id]?.value

        #expect(model.phase(for: a.id) == nil)
        #expect(model.presentation(for: a)?.display
            == .note("Added to the proxy pool — a routing weight arrives with the next rebalance."))
        #expect(applied == 1)
        #expect(manager.joinedIDs == ["a1"])
    }

    @Test func anAlreadyMemberJoinSaysSo() async {
        let manager = ProxyManagerStub(
            join: .success(ProxyPoolJoin(proxyPool: "member", alreadyMember: true))
        )
        let model = ProxyPoolModel(manager: manager, stateProvider: StateStub())
        let a = account(proxyPool: "absent")
        model.beginJoin(account: a)
        await model.joinTasks[a.id]?.value
        #expect(model.presentation(for: a)?.display == .note("Already in the proxy pool."))
    }

    @Test func aRefusedJoinShowsTheDaemonsSanitizedSentence() async {
        // 409 concurrent / 502 early exit / 504 timeout all arrive as the
        // standard daemon error; the detail is sanitized daemon-side (the
        // child's output may carry tokened OAuth URLs) and renders verbatim.
        let manager = ProxyManagerStub(join: .failure(DaemonClientError.daemonError(
            message: "CLIProxyAPI codex login timed out before a matching auth file appeared",
            status: 504
        )))
        let model = ProxyPoolModel(manager: manager, stateProvider: StateStub())
        let a = account(proxyPool: "absent")
        model.beginJoin(account: a)
        await model.joinTasks[a.id]?.value
        #expect(model.presentation(for: a)?.display
            == .error("CLIProxyAPI codex login timed out before a matching auth file appeared"))
    }

    // Issue #784: a join the daemon set aside because the role moved to
    // remote while it waited. The daemon's sentence is the reason, not a
    // failure.
    @Test func aRemoteRoleRefusalReadsAsTheDaemonsReasonNotAFailure() async {
        let manager = ProxyManagerStub(join: .failure(DaemonClientError.daemonCodedError(
            message: ProxyRoleCopy.remoteReason,
            code: ProxyRoleCopy.remoteRefusalCode,
            status: 409
        )))
        let model = ProxyPoolModel(manager: manager, stateProvider: StateStub())
        let a = account(proxyPool: "absent")
        model.beginJoin(account: a)
        await model.joinTasks[a.id]?.value
        #expect(model.errors[a.id] == nil)
        #expect(model.presentation(for: a)?.display == .note(ProxyRoleCopy.remoteReason))
    }

    @Test func stoppingTheWaitIsHonestAboutTheDaemonStillWatching() async {
        let manager = ProxyManagerStub(join: .success(ProxyPoolJoin()))
        let model = ProxyPoolModel(manager: manager, stateProvider: StateStub())
        let a = account(proxyPool: "absent")
        model.beginJoin(account: a)
        model.cancelJoinWait(accountID: a.id)
        #expect(model.phase(for: a.id) == nil)
        #expect(model.presentation(for: a)?.display == .note(ProxyPool.joinWaitStoppedText))
    }

    @Test func aRestartedJoinIsNotOverwrittenByTheAbandonedOne() async {
        // CodeRabbit (PR #285): stop waiting, start a SECOND join, and the
        // first task can still resume — its await had already returned — see
        // the new attempt's state, and overwrite it. The two attempts return
        // DIFFERENT outcomes here so the winner is unambiguous: if the
        // abandoned attempt writes, the note reads "Already in the pool".
        let manager = ProxyManagerStub()
        manager.queuedJoins = [
            .success(ProxyPoolJoin(proxyPool: "member", alreadyMember: true)),  // abandoned
            .success(ProxyPoolJoin(proxyPool: "member")),                       // live
        ]
        manager.parksFirstJoin = true
        let model = ProxyPoolModel(manager: manager, stateProvider: StateStub())
        let a = account(proxyPool: "absent")

        model.beginJoin(account: a)              // attempt 1 — heads for the gate
        // Issue #311: the attempts' tasks run their stub calls concurrently
        // off the main actor, so attempt 1 must have TAKEN its queued outcome
        // and parked before anything else moves — otherwise attempt 2 can win
        // the race to queuedJoins[0] and complete with (or park on) the
        // abandoned attempt's outcome.
        while !manager.firstJoinParked { await Task.yield() }
        let abandoned = model.joinTasks[a.id]    // held: cancelJoinWait drops it
        model.cancelJoinWait(accountID: a.id)    // user stops waiting
        #expect(model.presentation(for: a)?.display == .note(ProxyPool.joinWaitStoppedText))

        model.beginJoin(account: a)              // attempt 2 — runs to completion
        await model.joinTasks[a.id]?.value
        #expect(model.presentation(for: a)?.display
            == .note("Added to the proxy pool — a routing weight arrives with the next rebalance."))

        manager.releaseFirstJoin()               // attempt 1 finally resumes
        await abandoned?.value                   // and runs to the end

        // The abandoned attempt must not have overwritten the live result.
        #expect(model.presentation(for: a)?.display
            == .note("Added to the proxy pool — a routing weight arrives with the next rebalance."),
            "the abandoned attempt overwrote the live one's outcome")
    }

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
        #expect(model.presentation(for: a)?.display != .action(.connectDirectly))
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
        #expect(model.presentation(for: a)?.display == .action(.connectDirectly))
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

    @Test func noAttemptAndNoPoolMeansNoRow() {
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

// MARK: - #279 deck badge

@Suite("Deck ⑂ badge gains the absent state (issue #279)")
struct ProxyAbsentBadgeTests {
    private func row(_ a: DeckAccount) -> DeckAccountRow {
        DeckAccountRow(account: a, provider: .codex, windows: [], isActive: false)
    }

    @Test func absentRendersTheGlyphWithNoNumber() {
        let presentation = row(account(proxyPool: "absent")).proxyWeightPresentation
        #expect(presentation?.absentFromPool == true)
        #expect(presentation?.weight == 0)
    }

    @Test func membershipWithoutAWeightYetRendersNothing() {
        // A fresh join has no weight until the external rebalance job's next
        // tick; a badge would claim a routing weight that doesn't exist.
        #expect(row(account(proxyPool: "member")).proxyWeightPresentation == nil)
        // And a machine with no proxy at all is unchanged from pre-#279.
        #expect(row(account()).proxyWeightPresentation == nil)
    }

    @Test func theAbsentStateIsSpokenOnTheRowItself() {
        // THE trap this codebase has hit three times (#65, #113, #272): the
        // deck row button carries an EXPLICIT accessibility label, which
        // suppresses every child element's label. Any new spoken state must
        // be folded into the Core derivation or VoiceOver never hears it.
        let label = row(account(proxyPool: "absent"))
            .accessibilityLabel(showsIdentity: false, isMenuBarSource: false)
        #expect(label.contains("not in the proxy pool"))
        // A weighted row keeps its pre-#279 wording exactly.
        let weighted = DeckAccountRow(
            account: DeckAccount(
                id: "a1", provider: "codex", label: "Studio",
                enabled: true, isDefault: false, authState: "ok", proxyWeight: 3
            ),
            provider: .codex, windows: [], isActive: false
        )
        #expect(weighted.accessibilityLabel(showsIdentity: false, isMenuBarSource: false)
            .contains("proxy routing weight 3"))
    }

    /// Decision 0047: the mark and the spoken label go together.
    @Test func aProxyThatWontStartLeavesNoMark() {
        let absent = row(account(proxyPool: "absent")).with(proxyNotNeeded: true)
        #expect(absent.proxyWeightPresentation == nil)
        #expect(!absent.accessibilityLabel(showsIdentity: false).contains("proxy pool"))
    }

    @Test func theBadgeTooltipNamesTheAbsentState() {
        #expect(ProxyPool.notInPoolTooltip == "Not in the proxy pool")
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
    enum JoinResult { case success(ProxyPoolJoin), failure(Error) }

    private let join: JoinResult
    private let connectFailure: Error?
    private let lock = NSLock()
    private var _joinedIDs: [String] = []
    var joinedIDs: [String] { lock.withLock { _joinedIDs } }
    private(set) var connectedIDs: [String] = []

    /// Optional gate: when true, the FIRST join takes its queued outcome and
    /// parks — atomically, under the lock — until `releaseFirstJoin()`, so a
    /// test can model a task still in flight while a second attempt starts
    /// (CodeRabbit, PR #285). The park is a held continuation, deliberately
    /// IMMUNE to task cancellation: the abandoned attempt must genuinely
    /// stay in flight until the test releases it. The AsyncStream park this
    /// replaces ended the instant `cancelJoinWait` cancelled the task, which
    /// let the two attempts race for the queued outcomes (issue #311).
    var parksFirstJoin = false
    private var gateConsumed = false
    private var gateReleased = false
    private var gateContinuation: CheckedContinuation<Void, Never>?
    private var _firstJoinParked = false
    /// True once the first join holds its outcome and is parked in the gate
    /// — the test's cue that a second attempt can no longer race it.
    var firstJoinParked: Bool { lock.withLock { _firstJoinParked } }

    func releaseFirstJoin() {
        let held: CheckedContinuation<Void, Never>? = lock.withLock {
            gateReleased = true
            let held = gateContinuation
            gateContinuation = nil
            return held
        }
        held?.resume()
    }

    init(
        join: JoinResult = .success(ProxyPoolJoin()),
        connectFailure: Error? = nil
    ) {
        self.join = join
        self.connectFailure = connectFailure
    }

    /// Per-attempt results, consumed in order; falls back to `join` when
    /// exhausted. Lets a test tell an abandoned attempt's write apart from
    /// the live one's (CodeRabbit, PR #285). Set before the first attempt
    /// starts; consumed under the lock.
    var queuedJoins: [JoinResult] = []

    func joinProxyPool(accountID: String) async throws -> ProxyPoolJoin {
        // Take the outcome and claim the gate in ONE critical section —
        // dequeue order and park order can never disagree (issue #311).
        let (outcome, park): (JoinResult, Bool) = lock.withLock {
            _joinedIDs.append(accountID)
            let outcome = queuedJoins.isEmpty ? join : queuedJoins.removeFirst()
            let park = parksFirstJoin && !gateConsumed
            if park { gateConsumed = true }
            return (outcome, park)
        }
        if park {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                let resumeNow: Bool = lock.withLock {
                    _firstJoinParked = true
                    if gateReleased { return true }
                    gateContinuation = continuation
                    return false
                }
                if resumeNow { continuation.resume() }
            }
        }
        switch outcome {
        case .success(let value): return value
        case .failure(let error): throw error
        }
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
