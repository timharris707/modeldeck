import Foundation
import Testing
@testable import ModelDeckMacCore

// Claude connects directly, nothing on the deck speaks of a proxy pool, and the
// app says what became of the ones that used it. The card, the Settings
// chip and the footer read the same field, so they cannot disagree.
//
// Placeholder labels and emails only.

private let now = Date(timeIntervalSince1970: 1_800_000_000)

private func claude(
    _ id: String = "a1",
    move: DeckAccount.ProxyMove?,
    signedInAs: String? = nil,
    inTheWay: [String] = [],
    identity: String? = "studio@example.com",
    enabled: Bool = true,
    isDefault: Bool = false,
    authState: String = "ok",
    signinReason: String? = nil
) -> DeckAccount {
    DeckAccount(
        id: id, provider: "claude", label: "Studio", identity: identity,
        profileRef: "/placeholder/studio", enabled: enabled, isDefault: isDefault,
        authState: authState, signinReason: signinReason,
        proxyMove: move, proxyMoveSignedInAs: signedInAs, proxyMoveInTheWay: inTheWay
    )
}

private let page = DeckProxyHub(url: "http://studio:3871")

private func deck(_ accounts: [DeckAccount], hub: DeckProxyHub? = nil) -> DeckState {
    DeckState(
        accounts: accounts,
        usage: accounts.map {
            UsageSnapshot(accountId: $0.id, scope: "5h", remainingPercent: 50,
                          observedAt: ISO8601DateFormatter().string(from: now.addingTimeInterval(-60)), stale: false)
        },
        proxy: DeckProxyStatus(hub: hub)
    )
}

private func row(_ account: DeckAccount, hub: DeckProxyHub? = nil) throws -> DeckAccountRow {
    try #require(DeckBuilder.rows(state: deck([account], hub: hub), now: now).first)
}

private func footer(_ state: DeckState) -> String {
    DeckFreshness.explainedFooterText(DeckFreshness.footerBreakdown(state: state, now: now, autoRefreshInterval: 300))
}

@Suite("TRIPWIRE no-proxy-pool: what a daemon up to 1.1.31 still sends about its pool is ignored")
@MainActor
struct OldDaemonPoolFieldsTests {
    /// Every pool, proxy and credential field a 1.1.31 daemon can send, all of
    /// them saying something is wrong. The same state without them follows.
    private func state(poolFields: Bool) throws -> DeckState {
        let account = poolFields ? """
        ,"proxyPool":"absent","proxyWeight":0,"proxyFableExcluded":true,"proxyRouted":true,"cliproxyRouted":true,
         "proxyCredential":"error","proxyCredentialDetail":"unauthorized","proxyRelogin":{"available":true}
        """ : ""
        let top = poolFields ? """
        ,"proxy":{"role":"remote"},
         "managedProxy":{"managed":true,"phase":"running","needed":true,"appReport":{"accepted":true}},
         "memberBlackout":{"threshold":3,"alerts":[
          {"accountId":"x1","provider":"codex","label":"Workshop","consecutiveFailures":4,
           "lastFailureAt":"2026-08-14T12:02:00.000Z","statusCode":401,"remedy":"Sign in again."}]}
        """ : ""
        return try JSONDecoder().decode(DeckState.self, from: Data("""
        {"accounts":[
          {"id":"a1","provider":"claude","label":"Studio","enabled":true,"isDefault":true,"authState":"ok"\(account)},
          {"id":"x1","provider":"codex","label":"Workshop","enabled":true,"isDefault":false,"authState":"ok"\(account)}],
         "usage":[
          {"accountId":"a1","scope":"weekly","remainingPercent":40,"stale":false},
          {"accountId":"x1","scope":"weekly","remainingPercent":70,"stale":false}]\(top)}
        """.utf8))
    }

    @Test func theDeckIsTheSameWithAndWithoutThem() throws {
        let with = try state(poolFields: true)
        let without = try state(poolFields: false)
        #expect(with.accounts.count == 2)
        #expect(with.accounts == without.accounts)
        #expect(with.usage == without.usage)
        let model = DeckPopoverModel(defaults: ScratchDefaults.make("old-daemon-pool-fields"))
        #expect(UsagePageLink(hub: with.proxy?.hub) == nil)
        #expect(!model.showsBuiltInProxyRemoved(for: with))
        #expect(footer(with) == footer(without))
        for (old, new) in zip(DeckBuilder.rows(state: with, now: now), DeckBuilder.rows(state: without, now: now)) {
            #expect(old.signInRecovery == nil)
            #expect(old.usagePageNotice(now: now) == nil)
            #expect(old.accessibilityLabel(showsIdentity: false) == new.accessibilityLabel(showsIdentity: false))
            #expect(ProxyPool.statusText(for: old.account) == nil)
            #expect(!ProxyPool.offersConnectDirectly(for: old.account))
        }
        // A card is never hidden or left out of a total for its old weight of 0.
        #expect(model.columns(for: with, now: now).map(\.hiddenAccountCount).allSatisfy { $0 == 0 })
        #expect(WorstRemainingCalculator.worstRemaining(in: with, now: now)
            == WorstRemainingCalculator.worstRemaining(in: without, now: now))
    }

    /// The role alone used to quiet a missing sign-in. Without a page there is
    /// nothing else to show those numbers, so the card asks.
    @Test func aRemoteRoleWithoutAPageKeepsTheSignInWarnings() throws {
        let state = try JSONDecoder().decode(DeckState.self, from: Data("""
        {"accounts":[{"id":"x1","provider":"codex","label":"Workshop","enabled":true,"isDefault":false,
          "authState":"signin-required","signinReason":"missing"}],"usage":[],"proxy":{"role":"remote"}}
        """.utf8))
        let row = try #require(DeckBuilder.rows(state: state, now: now).first)
        #expect(row.signInRecovery?.tone == .signedOut)
        #expect(row.usagePageNotice(now: now) == nil)
    }
}

@Suite("What a Claude row says about leaving the proxy")
struct ClaudeProxyMoveTests {
    @Test func theFieldDecodesAndAnUnknownWordReadsAsMissing() throws {
        func decode(_ value: String) throws -> DeckAccount {
            try JSONDecoder().decode(DeckAccount.self, from: Data("""
            {"id":"a1","provider":"claude","label":"Studio","enabled":true,"isDefault":false,"proxyMove":\(value),
             "proxyMoveSignedInAs":"other@example.com"}
            """.utf8))
        }
        for (word, move) in [("moved", DeckAccount.ProxyMove.moved), ("signin", .signin), ("wrong-login", .wrongLogin), ("waiting", .waiting),
                             ("own-address", .ownAddress), ("unreadable", .unreadable)] {
            #expect(try decode("\"\(word)\"").proxyMove == move)
        }
        #expect(try decode("\"a-later-word\"").proxyMove == nil)
        #expect(try decode("7").proxyMove == nil)
        #expect(try decode("\"wrong-login\"").proxyMoveSignedInAs == "other@example.com")
    }

    @Test func theSettingsInTheWayDecodeAndABadShapeReadsAsNone() throws {
        func decode(_ extra: String) throws -> DeckAccount {
            try JSONDecoder().decode(DeckAccount.self, from: Data("""
            {"id":"a1","provider":"claude","label":"Studio","enabled":true,"isDefault":false,"proxyMove":"own-address"\(extra)}
            """.utf8))
        }
        #expect(try decode("").proxyMoveInTheWay == [])
        #expect(try decode(#","proxyMoveInTheWay":["env.ANTHROPIC_API_KEY","apiKeyHelper"]"#).proxyMoveInTheWay
            == ["env.ANTHROPIC_API_KEY", "apiKeyHelper"])
        for bad in ["null", "7", #""apiKeyHelper""#, "[7]"] {
            let account = try decode(#","proxyMoveInTheWay":"# + bad)
            #expect(account.proxyMoveInTheWay == [])
            #expect(account.proxyMove == .ownAddress)
        }
    }

    /// The daemon calls both of these signed in ("ok") with fresh usage. Only a
    /// 1.1.31 one sends `signin`.
    @Test func cardChipAndFooterAgreeThatASignInIsNeeded() throws {
        let signin = claude(move: .signin)
        let card = try #require(row(signin).signInRecovery(now: now, autoRefreshInterval: 300))
        #expect(card.text == "Sign in to keep using this subscription")
        #expect(card.tone == .signedOut)
        #expect(card.tooltip.contains("Sign in once and it connects directly."))
        #expect(signin.healthChip == .signInAgain)
        #expect(footer(deck([signin, claude("a2", move: .moved)])) == "Live subscriptions current · 1 signed out")
        #expect(DeckPopoverModel.signInAgainTarget(accountID: "a1", state: deck([signin])) != nil)

        let wrong = claude(move: .wrongLogin, signedInAs: "other@example.com")
        let wrongCard = try #require(row(wrong).signInRecovery)
        #expect(wrongCard.text == "Signed in as other@example.com")
        #expect(wrongCard.tooltip.contains("Sign in as studio@example.com"))
        #expect(wrong.healthChip == .signInAgain)
        #expect(footer(deck([wrong])) == "1 signed in as someone else")
        let explained = DeckFreshness.footerFreshnessExplanation(state: deck([wrong]), now: now, autoRefreshInterval: 300)
        #expect(explained.body.contains("Paused, or needs a sign-in:\n• Studio"))
    }

    /// The tool check behind Settings → General says "ok" for any sign-in that
    /// works, also somebody else's.
    @Test func theActiveSubscriptionsRowInGeneralAgrees() throws {
        let probe = ToolProbe(installed: true, version: "2.1.356", authState: "ok")
        for move in [DeckAccount.ProxyMove.wrongLogin, .signin] {
            #expect(probe.healthChip(active: claude(move: move)) == .signInAgain)
        }
        for move in [DeckAccount.ProxyMove.moved, .ownAddress, .unreadable, nil] {
            #expect(probe.healthChip(active: claude(move: move)) == .healthy)
        }
        #expect(probe.healthChip(active: nil) == .healthy)
        let view = try String(contentsOf: URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../Sources/ModelDeckMac/SettingsWindowView.swift"), encoding: .utf8)
        #expect(!view.contains("probe.healthChip)"), "a row that leaves the subscription out")
        // VoiceOver hears the reason the tooltip shows.
        #expect(view.contains(#"return "\(recovery.accessibilityLabel) Sign in again: \(account.label)""#))
    }

    /// The daemon sends "" for a subscription with no saved email.
    @Test(arguments: ["", nil])
    func aWrongLoginWithNoSavedEmailNamesNobodyElse(identity: String?) throws {
        let wrong = claude(move: .wrongLogin, signedInAs: "two@example.invalid", identity: identity)
        let card = try #require(row(wrong).signInRecovery)
        #expect(card.text == "Signed in as two@example.invalid")
        #expect(card.tooltip == "This subscription still points at the old proxy, because its sign-in is also the email "
            + "of another subscription here. Sign in with the email this subscription is for and it connects directly.")
        #expect(card.accessibilityLabel == "\(card.text). \(card.tooltip)")
    }

    @Test(arguments: [DeckAccount.ProxyMove.moved, .ownAddress, nil])
    func nothingElseAsksForASignIn(move: DeckAccount.ProxyMove?) throws {
        let account = claude(move: move)
        #expect(try row(account).signInRecovery == nil)
        #expect(account.healthChip == .healthy)
        #expect(footer(deck([account])) == "Live subscriptions current")
    }

    @Test(arguments: [DeckAccount.ProxyMove.signin, .waiting])
    func aBlockedKeychainKeepsItsOwnExplanation(move: DeckAccount.ProxyMove) throws {
        let account = claude(move: move, authState: "keychain-denied")
        #expect(try row(account).keychainRecovery != nil)
        #expect(try row(account).signInRecovery == nil)
        #expect(account.healthChip == .unknown)
    }

    /// ModelDeck cannot tell whose sign-in it is, so it left the address in. If
    /// nothing runs there, Claude cannot work: the card says so, and the same
    /// button is on the card and on the Settings row.
    @Test @MainActor func aWaitingOneSaysClaudeCantConnectAndOffersTheWayOut() throws {
        let waiting = claude(move: .waiting)
        let card = try #require(row(waiting).signInRecovery(now: now, autoRefreshInterval: 300))
        #expect(card.text == "Claude can't connect here")
        #expect(card.wayOut == .connectDirectly)
        // Nothing happens until the button is clicked, and the text says so.
        #expect(card.tooltip == "This subscription still points at the proxy ModelDeck used to have. Connect it directly and "
            + "it uses its own Claude sign-in. If Claude asks, sign in once.")
        #expect(card.accessibilityLabel == "\(card.text). \(card.tooltip)")
        #expect(ProxyPool.statusText(for: waiting) == ProxyPool.waitingText)
        #expect(ProxyPool.offersConnectDirectly(for: waiting))
        #expect(waiting.healthChip == .healthy, "it is signed in")
        #expect(footer(deck([waiting])) == "Live subscriptions current")

        let model = DeckPopoverModel(defaults: ScratchDefaults.make("claude-waiting"))
        var asked: [String] = []
        model.onConnectDirectly = { asked.append($0) }
        model.requestConnectDirectly(for: try row(waiting))
        #expect(asked == ["a1"])
        #expect(model.settingsPane == .accounts, "progress and a refusal show on the Settings row")
        // It moved between the card's drawing and the click.
        model.requestConnectDirectly(for: try row(claude(move: .moved)))
        #expect(asked == ["a1"])
    }

    /// ModelDeck could not change the settings file, so an old address may
    /// still be in it. The card says what to edit and offers no button.
    @Test func anUnreadableOneSaysClaudeMayNotWorkAndWhatToEdit() throws {
        let unreadable = claude(move: .unreadable)
        let card = try #require(row(unreadable).signInRecovery(now: now, autoRefreshInterval: 300))
        #expect(card.text == "Claude may not work here")
        #expect(ProxyPool.statusText(for: unreadable) == "\(card.text): \(card.tooltip)")
        #expect(card.wayOut == .editSettings)
        #expect(unreadable.healthChip == .healthy, "it is signed in")
        #expect(footer(deck([unreadable])) == "Live subscriptions current")
        // "Renews on next use" would be a promise it may not keep.
        let idle = claude(move: .unreadable, authState: "signin-required", signinReason: "expired")
        #expect(try row(idle).signInRecovery?.wayOut == .editSettings)
        // Nobody signed in, or a blocked Keychain, comes first.
        let signedOut = claude(move: .unreadable, authState: "signin-required", signinReason: "missing")
        #expect(try row(signedOut).signInRecovery?.wayOut == .signIn)
        let blocked = try row(claude(move: .unreadable, authState: "keychain-denied"))
        #expect(blocked.keychainRecovery != nil)
        #expect(blocked.signInRecovery == nil)
    }

    /// The notice is about the settings, so the card still says how old its
    /// numbers are and the column total leaves them out.
    @Test(arguments: [DeckAccount.ProxyMove.waiting, .unreadable])
    @MainActor func oldNumbersBehindASettingsNoticeAreNotCountedAsCurrent(move: DeckAccount.ProxyMove) throws {
        func reading(_ id: String, _ percent: Double, hoursAgo: Double) -> UsageSnapshot {
            UsageSnapshot(accountId: id, scope: "5h", remainingPercent: percent,
                          observedAt: ISO8601DateFormatter().string(from: now.addingTimeInterval(-hoursAgo * 3_600)), stale: false)
        }
        let state = DeckState(accounts: [claude("a1", move: move), claude("a2", move: nil)],
                              usage: [reading("a1", 90, hoursAgo: 16), reading("a2", 20, hoursAgo: 0)])
        let old = try #require(DeckBuilder.rows(state: state, now: now).first { $0.id == "a1" })
        #expect(old.signInRecovery != nil)
        #expect(old.staleness(now: now, autoRefreshInterval: 300)?.text == "Data from 16 hr ago")
        let model = DeckPopoverModel(defaults: ScratchDefaults.make("claude-old-numbers"))
        let column = try #require(model.columns(for: state, now: now).first { $0.provider == .claude })
        let total = try #require(DeckColumnUsageHeadline.display(
            for: column, isStale: { $0.staleness(now: now, autoRefreshInterval: 300) != nil }))
        #expect(total.text == "20% left")
        #expect(!total.isComplete)
        #expect(DeckFreshness.footerBreakdown(state: state, now: now, autoRefreshInterval: 300).hasUnexplained)
    }

    /// A Mac that shows another computer's page has no local sign-ins on
    /// purpose, whatever became of the move. Only the active one asks: sessions
    /// here use its sign-in.
    @Test(arguments: [DeckAccount.ProxyMove.moved, .waiting, .wrongLogin, .signin, .ownAddress, .unreadable, nil])
    func withAUsagePageOnlyTheActiveOneAsksForASignIn(move: DeckAccount.ProxyMove?) throws {
        func signedOut(active: Bool = false) -> DeckAccount {
            claude(move: move, isDefault: active, authState: "signin-required", signinReason: "missing")
        }
        #expect(try row(signedOut(), hub: page).signInRecovery == nil)
        let notice = try row(signedOut(), hub: page).usagePageNotice(now: now)
        #expect(notice?.text == "Not signed in on this Mac")
        #expect(notice?.isWarning == false)
        #expect(footer(deck([signedOut()], hub: page)).isEmpty)
        // The same subscription without a page, and the active one with it.
        #expect(try row(signedOut()).signInRecovery?.tone == .signedOut)
        #expect(try row(signedOut(active: true), hub: page).signInRecovery?.tone == .signedOut)
        #expect(try row(signedOut(active: true), hub: page).usagePageNotice(now: now) == nil)
    }

    @Test func settingsNamesTheTwoItLeftAlone() {
        let own = claude(move: .ownAddress)
        #expect(ProxyPool.statusText(for: own) == ProxyPool.ownAddressText)
        #expect(ProxyPool.offersConnectDirectly(for: own))
        let unreadable = claude(move: .unreadable)
        #expect(ProxyPool.statusText(for: unreadable) == "Claude may not work here: ModelDeck can't change "
            + "/placeholder/studio/settings.json: it may have a typing mistake, or be a link to a file that still "
            + "sends Claude to an address on this Mac. Fix the mistake, or take ANTHROPIC_BASE_URL and apiKeyHelper out of it.")
        #expect(!ProxyPool.offersConnectDirectly(for: unreadable))
        for move in [DeckAccount.ProxyMove.moved, .signin, .wrongLogin, nil] {
            #expect(ProxyPool.statusText(for: claude(move: move)) == nil)
            #expect(!ProxyPool.offersConnectDirectly(for: claude(move: move)))
        }
    }

    /// The daemon always refuses these, so the row says what to take out
    /// instead of offering the button.
    @Test func aSettingInTheWayIsNamedAndTheButtonIsGone() {
        let text = "Uses an address on this Mac that ModelDeck didn't set. To connect it directly, take "
        for (inTheWay, named) in [
            (["env.ANTHROPIC_AUTH_TOKEN"], "ANTHROPIC_AUTH_TOKEN"),
            (["env.ANTHROPIC_CUSTOM_HEADERS"], "ANTHROPIC_CUSTOM_HEADERS"),
            (["apiKeyHelper"], "apiKeyHelper"),
            (["apiKeyHelper", "env.ANTHROPIC_API_KEY"], "apiKeyHelper and ANTHROPIC_API_KEY"),
        ] {
            let own = claude(move: .ownAddress, inTheWay: inTheWay)
            #expect(!ProxyPool.offersConnectDirectly(for: own))
            #expect(ProxyPool.statusText(for: own) == text + named + " out of its settings.json first.")
        }
    }

    @Test func connectDirectlyCallsTheUnwireRoute() async throws {
        let transport = StubTransport(stubs: [
            .init(status: 200, body: #"{"token":"placeholder-session-token"}"#),
            .init(status: 200, body: #"{"accountId":"a1","proxyRouted":false}"#),
        ])
        let client = DaemonClient(configuration: DaemonConfiguration(port: 43287), transport: transport)
        try await client.connectDirectly(accountID: "a1")
        let post = try #require(transport.requests.last)
        #expect(post.httpMethod == "POST")
        #expect(post.url?.path == "/api/accounts/a1/proxy-routing/unwire")
        // Another account's renewal can hold the daemon's lock for 60 s.
        #expect(post.timeoutInterval == 120)
    }
}

@Suite("TRIPWIRE claude-moved-message: said once, and again only for a further move")
@MainActor
struct ClaudeMovedNoticeTests {
    private func model(_ defaults: UserDefaults) -> DeckPopoverModel { DeckPopoverModel(defaults: defaults) }

    @Test func itCountsWhatMovedAndWhatWaits() {
        let model = model(ScratchDefaults.make("claude-moved-counts"))
        func notice(_ accounts: [DeckAccount]) -> ClaudeMovedNotice? { model.claudeMovedNotice(for: deck(accounts)) }
        #expect(notice([claude("a1", move: nil), claude("a2", move: .signin), claude("a3", move: .moved, enabled: false)]) == nil)
        #expect(model.claudeMovedNotice(for: nil) == nil)

        let one = notice([claude("a1", move: .moved), claude("a2", move: .ownAddress)])
        #expect(one?.title == "1 Claude subscription now connects directly")
        #expect(one?.body.contains("sign in once") == false)

        let some = notice([claude("a1", move: .moved), claude("a2", move: .moved), claude("a3", move: .signin)])
        #expect(some?.title == "2 Claude subscriptions now connect directly")
        #expect(some?.body.hasSuffix(" 1\u{A0}needs you to sign in once.") == true)

        let more = notice([claude("a1", move: .moved), claude("a2", move: .signin), claude("a3", move: .wrongLogin)])
        #expect(more?.body.hasSuffix(" 2\u{A0}need you to sign in once.") == true)
    }

    /// A signed-out one moves too. It is counted as moved and as needing a
    /// sign-in, and "sessions keep working" is not said of it.
    @Test func aSignedOutOneThatMovedIsAskedToSignIn() {
        let model = model(ScratchDefaults.make("claude-moved-signed-out"))
        let out = claude("a1", move: .moved, authState: "signin-required", signinReason: "missing")
        let only = model.claudeMovedNotice(for: deck([out]))
        #expect(only?.title == "1 Claude subscription now connects directly")
        #expect(only?.body.contains("keep working") == false)
        #expect(only?.body.hasSuffix(" 1\u{A0}needs you to sign in once.") == true)
        let both = model.claudeMovedNotice(for: deck([out, claude("a2", move: .moved)]))
        #expect(both?.body.contains("Sessions you have open keep working.") == true)
    }

    /// The number is of cards that ask for a sign-in because of the move.
    @Test func onlyCardsThatAskForASignInAreCounted() {
        let model = model(ScratchDefaults.make("claude-moved-asks"))
        let moved = claude("a1", move: .moved)
        func others(hub: DeckProxyHub? = nil, _ accounts: DeckAccount...) -> String? {
            model.claudeMovedNotice(for: deck([moved] + accounts, hub: hub))?.body
        }
        let quiet = "ModelDeck no longer sends Claude through its proxy, because Anthropic doesn't allow it. "
            + "Sessions you have open keep working."
        func missing(_ id: String, _ move: DeckAccount.ProxyMove?, active: Bool = false) -> DeckAccount {
            claude(id, move: move, isDefault: active, authState: "signin-required", signinReason: "missing")
        }
        // Renews by itself, blocked by the Keychain, asks for something else, or
        // never had to do with the move.
        #expect(others(claude("a2", move: .moved, authState: "signin-required", signinReason: "expired"),
                       claude("a3", move: .moved, authState: "keychain-denied"),
                       claude("a4", move: .wrongLogin, authState: "keychain-denied"),
                       claude("a5", move: .waiting), claude("a6", move: .unreadable), missing("a7", .waiting),
                       missing("a8", nil), missing("a9", .ownAddress)) == quiet)
        #expect(others(claude("a2", move: .wrongLogin), missing("a3", .moved)) == quiet + " 2\u{A0}need you to sign in once.")
        // Beside a usage page only the active one's card asks.
        #expect(others(hub: page, missing("a2", .moved), missing("a3", .moved, active: true))
            == quiet + " 1\u{A0}needs you to sign in once.")
    }

    /// Quiet beside a usage page, then signed in: the move is never announced.
    @Test func signingInToAQuietOneLaterDoesNotAnnounceTheMove() throws {
        let defaults = ScratchDefaults.make("claude-moved-quiet")
        let quiet = claude("a1", move: .moved, authState: "signin-required", signinReason: "missing")
        let signedIn = claude("a1", move: .moved)
        let model = model(defaults)
        for account in [quiet, signedIn] {
            model.noteQuietClaudeMoves(in: deck([account], hub: page))
            #expect(model.claudeMovedNotice(for: deck([account], hub: page)) == nil)
        }
        #expect(self.model(defaults).claudeMovedNotice(for: deck([signedIn], hub: page)) == nil)

        // Without a page the move is news, and only what the card asks counts.
        let other = self.model(ScratchDefaults.make("claude-moved-not-quiet"))
        for account in [quiet, signedIn] { other.noteQuietClaudeMoves(in: deck([account])) }
        #expect(other.claudeMovedNotice(for: deck([quiet]))?.body.contains("sign in once") == true)
        #expect(other.claudeMovedNotice(for: deck([signedIn]))?.body.contains("sign in once") == false)
    }

    @Test func onceDismissedItStaysAwayUntilAnotherSubscriptionMoves() throws {
        let defaults = ScratchDefaults.make("claude-moved-dismissal")
        let first = deck([claude("a1", move: .moved), claude("a2", move: .signin)])
        let shown = model(defaults)
        shown.dismiss(try #require(shown.claudeMovedNotice(for: first)))
        #expect(shown.claudeMovedNotice(for: first) == nil)
        // The key is the saved format. Renaming it would show the message
        // again to everyone who dismissed it.
        #expect(defaults.stringArray(forKey: "modeldeck.popover.dismissedClaudeMoves") == ["a1"])

        let relaunched = model(defaults)
        #expect(relaunched.claudeMovedNotice(for: first) == nil)
        let second = deck([claude("a1", move: .moved), claude("a2", move: .moved)])
        #expect(relaunched.claudeMovedNotice(for: second)?.title == "2 Claude subscriptions now connect directly")
        relaunched.dismiss(try #require(relaunched.claudeMovedNotice(for: second)))
        #expect(relaunched.claudeMovedNotice(for: second) == nil)
        #expect(relaunched.claudeMovedNotice(for: first) == nil)
    }

    private struct Connector: ProxyPoolManaging {
        var refuses = false
        func connectDirectly(accountID: String) async throws {
            if refuses { throw DaemonClientError.daemonError(message: "busy", status: 409) }
        }
    }

    private struct States: DeckStateProviding {
        func deckState() async throws -> DeckState { DeckState(accounts: []) }
    }

    /// Presses "Connect directly" on a2 and returns the deck's own model.
    private func afterConnecting(_ defaults: UserDefaults, refuses: Bool = false) async -> DeckPopoverModel {
        let deckModel = model(defaults)
        let pool = ProxyPoolModel(manager: Connector(refuses: refuses), stateProvider: States())
        pool.onConnectedDirectly = { deckModel.dismissClaudeMoves([$0]) }
        await pool.connectDirectly(account: claude("a2", move: .ownAddress))
        return deckModel
    }

    @Test func aPersonsOwnClickNeitherShowsItNorBringsItBack() async throws {
        let mine = deck([claude("a2", move: .moved)])
        let both = deck([claude("a1", move: .moved), claude("a2", move: .moved)])

        let never = ScratchDefaults.make("claude-moved-own-click")
        #expect(await afterConnecting(never).claudeMovedNotice(for: mine) == nil)
        #expect(model(never).claudeMovedNotice(for: mine) == nil, "saved, so a relaunch keeps quiet too")

        let dismissed = ScratchDefaults.make("claude-moved-own-click-later")
        let before = model(dismissed)
        before.dismiss(try #require(before.claudeMovedNotice(for: deck([claude("a1", move: .moved)]))))
        #expect(await afterConnecting(dismissed).claudeMovedNotice(for: both) == nil)

        // A move ModelDeck made itself and nobody read yet still shows.
        let unread = await afterConnecting(ScratchDefaults.make("claude-moved-own-click-unread"))
        #expect(unread.claudeMovedNotice(for: both) != nil)
    }

    @Test func aRefusedClickDismissesNothing() async {
        let deckModel = await afterConnecting(ScratchDefaults.make("claude-moved-refused"), refuses: true)
        #expect(deckModel.claudeMovedNotice(for: deck([claude("a2", move: .moved)])) != nil)
    }

    /// The app is where the two models meet, and no test can start the app.
    @Test func theAppTellsTheDeckAboutTheClick() throws {
        let packageRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let app = try String(
            contentsOf: packageRoot.appendingPathComponent("Sources/ModelDeckMac/ModelDeckMacApp.swift"), encoding: .utf8
        )
        let hook = try #require(app.range(of: "proxyPoolModel.onConnectedDirectly = {"))
        #expect(app[hook.upperBound...].prefix(120).contains("deckModel?.dismissClaudeMoves([accountID])"))
        let update = try #require(app.range(of: "statusModel.onStateUpdate = {"))
        #expect(app[update.upperBound...].contains("deckModel.noteQuietClaudeMoves(in: state)"))
        // And the card's button reaches the same model as the Settings row's.
        let button = try #require(app.range(of: "deckModel.onConnectDirectly = {"))
        #expect(app[button.upperBound...].prefix(420).contains("await proxyPoolModel?.connectDirectly(account: account)"))
    }
}
