import Foundation
import Testing
@testable import ModelDeckMacCore

// Claude connects directly: no Claude subscription is in the proxy pool, and
// the app says what became of the ones that used it. The card, the Settings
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
    authState: String = "ok",
    signinReason: String? = nil
) -> DeckAccount {
    DeckAccount(
        id: id, provider: "claude", label: "Studio", identity: identity,
        enabled: enabled, authState: authState, signinReason: signinReason,
        proxyMove: move, proxyMoveSignedInAs: signedInAs, proxyMoveInTheWay: inTheWay
    )
}

private func deck(_ accounts: [DeckAccount], role: ProxyRole = .host) -> DeckState {
    DeckState(
        accounts: accounts,
        usage: accounts.map {
            UsageSnapshot(accountId: $0.id, scope: "5h", remainingPercent: 50,
                          observedAt: ISO8601DateFormatter().string(from: now.addingTimeInterval(-60)), stale: false)
        },
        proxy: DeckProxyStatus(role: role, hub: nil)
    )
}

private func row(_ account: DeckAccount, role: ProxyRole = .host) throws -> DeckAccountRow {
    try #require(DeckBuilder.rows(state: deck([account], role: role), now: now).first)
}

private func footer(_ state: DeckState) -> String {
    DeckFreshness.explainedFooterText(DeckFreshness.footerBreakdown(state: state, now: now, autoRefreshInterval: 300))
}

@Suite("TRIPWIRE claude-direct: Claude shows nothing of the proxy pool")
struct ClaudePoolFieldsTests {
    /// What a daemon from before this change sends for a Claude pool member.
    private let olderDaemon = """
    {"accounts":[
      {"id":"a1","provider":"claude","label":"Studio","enabled":true,"isDefault":true,
       "proxyPool":"POOL","proxyWeight":8,"proxyFableExcluded":true,"proxyRouted":true,"cliproxyRouted":true,
       "proxyCredential":"error","proxyCredentialDetail":"unauthorized","proxyRelogin":{"available":true}}],
     "usage":[],
     "memberBlackout":{"threshold":3,"alerts":[
      {"accountId":"a1","provider":"claude","label":"Studio","consecutiveFailures":4,
       "lastFailureAt":"2026-08-14T12:02:00.000Z","statusCode":401,"remedy":"Sign in again."},
      {"accountId":"x1","provider":"codex","label":"Workshop","consecutiveFailures":4,
       "lastFailureAt":"2026-08-14T12:02:00.000Z","statusCode":401,"remedy":"Sign in again."}]}}
    """

    @Test(arguments: ["member", "absent"]) @MainActor
    func anOlderDaemonsPoolFieldsAreIgnored(pool: String) throws {
        let json = olderDaemon.replacingOccurrences(of: "POOL", with: pool)
        let state = try JSONDecoder().decode(DeckState.self, from: Data(json.utf8))
        let account = try #require(state.accounts.first)
        let row = try #require(DeckBuilder.rows(state: state, now: now).first)
        #expect(row.proxyWeightPresentation == nil)
        #expect(ProxyPool.statusText(for: account) == nil)
        #expect(ProxyPool.action(for: account) == nil)
        #expect(ProxyRelogin.credentialText(for: account) == nil)
        #expect(account.proxyRelogin == nil)
        #expect(state.memberBlackout?.alerts.map(\.provider) == ["codex"])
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
        for (word, move) in [("moved", DeckAccount.ProxyMove.moved), ("signin", .signin), ("wrong-login", .wrongLogin),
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

    /// The daemon still calls both of these signed in ("ok") with fresh usage.
    @Test func cardChipAndFooterAgreeThatASignInIsNeeded() throws {
        let signin = claude(move: .signin)
        let card = try #require(row(signin).signInRecovery(now: now, autoRefreshInterval: 300))
        #expect(card.text == "Sign in to keep using this subscription")
        #expect(card.tone == .signedOut)
        #expect(card.tooltip.contains("still goes through the old proxy"))
        #expect(card.tooltip.contains("moves to a direct connection by itself"))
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

    /// The daemon sends "" for a subscription with no saved email.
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

    @Test(arguments: ["", nil])
    func aWrongLoginWithNoSavedEmailNamesNobodyElse(identity: String?) throws {
        let wrong = claude(move: .wrongLogin, signedInAs: "two@example.invalid", identity: identity)
        let card = try #require(row(wrong).signInRecovery)
        #expect(card.text == "Signed in as two@example.invalid")
        #expect(card.tooltip == "This sign-in is also the email of another subscription here. "
            + "Sign in with the email this subscription is for.")
        #expect(card.accessibilityLabel == "\(card.text). \(card.tooltip)")
    }

    @Test(arguments: [DeckAccount.ProxyMove.moved, .ownAddress, .unreadable, nil])
    func nothingElseAsksForASignIn(move: DeckAccount.ProxyMove?) throws {
        let account = claude(move: move)
        #expect(try row(account).signInRecovery == nil)
        #expect(account.healthChip == .healthy)
        #expect(footer(deck([account])) == "Live subscriptions current")
    }

    @Test func aBlockedKeychainKeepsItsOwnExplanation() throws {
        let account = claude(move: .signin, authState: "keychain-denied")
        #expect(try row(account).keychainRecovery != nil)
        #expect(try row(account).signInRecovery == nil)
        #expect(account.healthChip == .unknown)
    }

    /// A Mac that reads another machine's page has no local sign-ins on
    /// purpose. Only one whose own sessions still need the old proxy asks.
    @Test func onARemoteMacOnlyOneThatUsesItsOwnSignInAsksForIt() throws {
        for move in [DeckAccount.ProxyMove.ownAddress, nil] {
            let quiet = claude(move: move, authState: "signin-required", signinReason: "missing")
            #expect(try row(quiet, role: .remote).signInRecovery == nil)
            let notice = try row(quiet, role: .remote).remotePoolNotice(now: now)
            #expect(notice?.text == "Not signed in on this Mac")
            #expect(notice?.isWarning == false)
            #expect(footer(deck([quiet], role: .remote)).isEmpty)
        }
        let signedOutLater = claude(move: .moved, authState: "signin-required", signinReason: "missing")
        #expect(try row(signedOutLater, role: .remote).signInRecovery?.tone == .signedOut)
        #expect(try row(signedOutLater, role: .remote).remotePoolNotice(now: now) == nil)
        let asks = claude(move: .signin, authState: "signin-required", signinReason: "missing")
        #expect(try row(asks, role: .remote).signInRecovery?.text == "Sign in to keep using this subscription")
        #expect(try row(asks, role: .remote).remotePoolNotice(now: now) == nil)
        #expect(footer(deck([asks], role: .remote)) == "1 signed out")
    }

    @Test(arguments: [ProxyRole.host, .remote])
    func settingsNamesTheTwoItLeftAlone(role: ProxyRole) {
        let own = claude(move: .ownAddress)
        #expect(ProxyPool.statusText(for: own, role: role) == ProxyPool.ownAddressText)
        #expect(ProxyPool.action(for: own, role: role) == .connectDirectly)
        let unreadable = claude(move: .unreadable)
        #expect(ProxyPool.statusText(for: unreadable, role: role) == ProxyPool.unreadableText)
        #expect(ProxyPool.action(for: unreadable, role: role) == nil)
        for move in [DeckAccount.ProxyMove.moved, .signin, .wrongLogin, nil] {
            #expect(ProxyPool.statusText(for: claude(move: move), role: role) == nil)
            #expect(ProxyPool.action(for: claude(move: move), role: role) == nil)
        }
    }

    /// The daemon always refuses these, so the row says what to take out
    /// instead of offering the button.
    @Test(arguments: [ProxyRole.host, .remote])
    func aSettingInTheWayIsNamedAndTheButtonIsGone(role: ProxyRole) {
        let text = "Uses an address on this Mac that ModelDeck didn't set. To connect it directly, take "
        for (inTheWay, named) in [
            (["env.ANTHROPIC_AUTH_TOKEN"], "ANTHROPIC_AUTH_TOKEN"),
            (["apiKeyHelper"], "apiKeyHelper"),
            (["apiKeyHelper", "env.ANTHROPIC_API_KEY"], "apiKeyHelper and ANTHROPIC_API_KEY"),
        ] {
            let own = claude(move: .ownAddress, inTheWay: inTheWay)
            #expect(ProxyPool.action(for: own, role: role) == nil)
            #expect(ProxyPool.statusText(for: own, role: role) == text + named + " out of its settings.json first.")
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
        #expect(some?.body.hasSuffix(" 1\u{A0}more needs you to sign in once.") == true)

        let more = notice([claude("a1", move: .moved), claude("a2", move: .signin), claude("a3", move: .wrongLogin)])
        #expect(more?.body.hasSuffix(" 2\u{A0}more need you to sign in once.") == true)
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
        func joinProxyPool(accountID: String) async throws -> ProxyPoolJoin { ProxyPoolJoin() }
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
    }
}
