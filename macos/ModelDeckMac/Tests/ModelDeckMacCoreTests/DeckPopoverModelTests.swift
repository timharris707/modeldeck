import Foundation
import Testing
@testable import ModelDeckMacCore

// Placeholder names/emails only — never real identities (spec privacy rule).

private let now = Date(timeIntervalSince1970: 1_800_000_000)

private func iso(_ offset: TimeInterval) -> String {
    ISO8601DateFormatter().string(from: now.addingTimeInterval(offset))
}

private func account(
    _ id: String,
    provider: String,
    label: String,
    enabled: Bool = true,
    isDefault: Bool = false
) -> DeckAccount {
    DeckAccount(
        id: id,
        provider: provider,
        label: label,
        identity: "\(id)@example.com",
        enabled: enabled,
        isDefault: isDefault
    )
}

private func snapshot(
    _ accountId: String,
    scope: String,
    remaining: Double?,
    resetsIn: TimeInterval? = nil,
    stale: Bool = false
) -> UsageSnapshot {
    UsageSnapshot(
        accountId: accountId,
        scope: scope,
        remainingPercent: remaining,
        resetsAt: resetsIn.map { iso($0) },
        stale: stale
    )
}

/// Fixture mirroring the mockups' account roster shape (placeholder data).
private func fixtureState() -> DeckState {
    DeckState(
        accounts: [
            account("c1", provider: "claude", label: "Studio", isDefault: true),
            account("c2", provider: "claude", label: "Client"),
            account("c3", provider: "claude", label: "Personal"),
            account("x1", provider: "codex", label: "Studio", isDefault: true),
            account("x2", provider: "codex", label: "Personal"),
        ],
        usage: [
            snapshot("c1", scope: "5h", remaining: 72, resetsIn: 57 * 60),
            snapshot("c1", scope: "week", remaining: 63, resetsIn: 2 * 86_400),
            snapshot("c1", scope: "week:fable", remaining: 32, resetsIn: 2 * 86_400),
            snapshot("c2", scope: "week:fable", remaining: 8, resetsIn: 3 * 86_400),
            snapshot("c3", scope: "week", remaining: 88, resetsIn: 4 * 86_400),
            snapshot("x1", scope: "week", remaining: 99, resetsIn: 6 * 86_400),
            snapshot("x2", scope: "week", remaining: 22, resetsIn: 5 * 86_400),
        ]
    )
}

@Suite("DeckBuilder")
struct DeckBuilderTests {
    @Test func worstWindowIsLowestRemaining() {
        let rows = DeckBuilder.rows(state: fixtureState(), now: now)
        let studio = rows.first { $0.id == "c1" }
        #expect(studio?.worstWindow?.scope == "week:fable")
        #expect(studio?.worstWindow?.remainingPercent == 32)
        #expect(studio?.lowestRemaining == 32)
    }

    @Test func windowsOrderFiveHourThenWeeklyThenModelScoped() {
        let rows = DeckBuilder.rows(state: fixtureState(), now: now)
        let studio = rows.first { $0.id == "c1" }
        #expect(studio?.windows.map(\.scope) == ["5h", "week", "week:fable"])
        #expect(studio?.windows.map(\.title) == ["5-hour limit", "Weekly · all models", "Weekly · Fable"])
    }

    @Test func disabledAccountsAreExcluded() {
        var state = fixtureState()
        state.accounts.append(account("c9", provider: "claude", label: "Disabled", enabled: false))
        let rows = DeckBuilder.rows(state: state, now: now)
        #expect(!rows.contains { $0.id == "c9" })
    }

    @Test func activeFlagFollowsIsDefault() {
        let columns = DeckBuilder.columns(state: fixtureState(), sortOrder: .nextReset, now: now)
        for column in columns {
            #expect(column.rows.filter(\.isActive).count == 1, "one ACTIVE badge per column")
        }
        #expect(columns[0].rows.first { $0.isActive }?.id == "c1")
        #expect(columns[1].rows.first { $0.isActive }?.id == "x1")
    }

    @Test func twoColumnSplitsClaudeLeftCodexRight() {
        let columns = DeckBuilder.columns(state: fixtureState(), sortOrder: .nextReset, now: now)
        #expect(columns.count == 2)
        #expect(columns[0].provider == .claude)
        #expect(columns[1].provider == .codex)
        #expect(columns[0].rows.map(\.id) == ["c1", "c2", "c3"])
        #expect(columns[1].rows.map(\.id) == ["x2", "x1"])
        #expect(columns[0].subscriptionCountText == "3 subscriptions")
    }

    // Issue #43: the Reset sort keys on the DISPLAYED binding (worst)
    // window's reset — the time the collapsed card shows — never a hidden
    // window's sooner reset.
    @Test func resetSortUsesTheDisplayedBindingWindow() {
        // c1's binding window is week:fable (32%, resets in 2 days) even
        // though its hidden 5-hour window resets in 57 min; c2 3 d, c3 4 d.
        let columns = DeckBuilder.columns(state: fixtureState(), sortOrder: .nextReset, now: now)
        #expect(columns[0].rows.map(\.id) == ["c1", "c2", "c3"])
    }

    @Test func resetSortNeverKeysOnAHiddenWindow() {
        // Tim's live repro shape: "early"'s binding weekly resets Tue-ish
        // (3 days) while its idle 5-hour window resets in 16 min; "soon"'s
        // binding window resets in 2h55m. The displayed times demand soon
        // first — the old soonest-across-all key put early first.
        let state = DeckState(
            accounts: [
                account("early", provider: "claude", label: "Studio"),
                account("soon", provider: "claude", label: "Client"),
            ],
            usage: [
                snapshot("early", scope: "5h", remaining: 96, resetsIn: 16 * 60),
                snapshot("early", scope: "week", remaining: 12, resetsIn: 3 * 86_400),
                snapshot("soon", scope: "5h", remaining: 25, resetsIn: 2 * 3_600 + 55 * 60),
            ]
        )
        let columns = DeckBuilder.columns(state: state, sortOrder: .nextReset, now: now)
        #expect(columns[0].rows.map(\.id) == ["soon", "early"])
        // And the key each row sorted by is exactly the displayed reset.
        #expect(columns[0].rows.map { $0.displayedReset == $0.worstWindow?.resetsAt } == [true, true])
    }

    @Test func bindingWindowWithoutResetDataSortsLast() {
        let state = DeckState(
            accounts: [
                account("nodata", provider: "claude", label: "Aardvark"),
                account("dated", provider: "claude", label: "Zebra"),
            ],
            usage: [
                // Binding window (8%) has no reset data; a healthier window
                // does — the row still sorts by its DISPLAYED (binding)
                // window, i.e. last.
                snapshot("nodata", scope: "week", remaining: 8, resetsIn: nil),
                snapshot("nodata", scope: "5h", remaining: 90, resetsIn: 600),
                snapshot("dated", scope: "week", remaining: 50, resetsIn: 5 * 86_400),
            ]
        )
        let columns = DeckBuilder.columns(state: state, sortOrder: .nextReset, now: now)
        #expect(columns[0].rows.map(\.id) == ["dated", "nodata"])
    }

    // Issue #53: among windows tied at the worst % left, the headline pick
    // prefers one with a real upcoming reset — "no reset data" only when no
    // eligible window carries one. Tim's repro: everything at 100%, the
    // 5-hour window has no resetsAt (no active session) but the weekly
    // resets Sunday; the collapsed card must show the weekly's reset.
    @Test func worstWindowTieBreakPrefersResetBearingWindow() {
        let state = DeckState(
            accounts: [account("m1", provider: "claude", label: "Studio")],
            usage: [
                snapshot("m1", scope: "5h", remaining: 100, resetsIn: nil),
                snapshot("m1", scope: "week", remaining: 100, resetsIn: 5 * 86_400),
            ]
        )
        let row = DeckBuilder.rows(state: state, now: now).first
        #expect(row?.worstWindow?.scope == "week")
        #expect(row?.worstWindow?.resetsAt != nil)
        #expect(row?.worstSummary?.contains("no reset data") == false)
        // #43's Reset sort key follows the displayed window automatically.
        #expect(row?.displayedReset == now.addingTimeInterval(5 * 86_400))
    }

    @Test func worstWindowTieBreakPicksSoonestResetAmongTies() {
        let state = DeckState(
            accounts: [account("m1", provider: "claude", label: "Studio")],
            usage: [
                snapshot("m1", scope: "5h", remaining: 100, resetsIn: nil),
                snapshot("m1", scope: "week", remaining: 100, resetsIn: 5 * 86_400),
                snapshot("m1", scope: "week:fable", remaining: 100, resetsIn: 2 * 86_400),
            ]
        )
        let row = DeckBuilder.rows(state: state, now: now).first
        #expect(row?.worstWindow?.scope == "week:fable") // soonest reset wins the tie
    }

    @Test func worstWindowTieBreakOnlyAppliesAmongTiedWindows() {
        // A strictly-worse window without a reset still wins — the tie-break
        // never lets a healthier window steal the headline.
        let state = DeckState(
            accounts: [account("m1", provider: "claude", label: "Studio")],
            usage: [
                snapshot("m1", scope: "5h", remaining: 40, resetsIn: nil),
                snapshot("m1", scope: "week", remaining: 90, resetsIn: 86_400),
            ]
        )
        let row = DeckBuilder.rows(state: state, now: now).first
        #expect(row?.worstWindow?.scope == "5h")
        #expect(row?.worstWindow?.resetText == "no reset data")
    }

    @Test func noResetAnywhereFallsBackToDisplayOrder() {
        // No tied window carries a real reset, so the pick is display order.
        // Issue #247: both windows are full with no resetsAt — a fresh
        // window — so the headline says so instead of going blank.
        let state = DeckState(
            accounts: [account("m1", provider: "claude", label: "Studio")],
            usage: [
                snapshot("m1", scope: "5h", remaining: 100, resetsIn: nil),
                snapshot("m1", scope: "week", remaining: 100, resetsIn: nil),
            ]
        )
        let row = DeckBuilder.rows(state: state, now: now).first
        #expect(row?.worstWindow?.scope == "5h") // display-order fallback
        #expect(row?.worstWindow?.resetText == "Starts on first use")
    }

    @Test func spendStaysExcludedFromTieBreak() {
        // Issue #28 exclusion unchanged: a reset-bearing spend row tied at
        // the worst percent never becomes the headline.
        let state = DeckState(
            accounts: [account("m1", provider: "claude", label: "Studio")],
            usage: [
                snapshot("m1", scope: "5h", remaining: 100, resetsIn: nil),
                snapshot("m1", scope: "spend", remaining: 100, resetsIn: 86_400),
            ]
        )
        let row = DeckBuilder.rows(state: state, now: now).first
        #expect(row?.worstWindow?.scope == "5h")
    }

    // Issue #53 knock-on for #43: a repro-shaped card previously sorted
    // "no data last"; with the tie-break it sorts by its real weekly reset.
    @Test func resetSortUsesTieBrokenResetInsteadOfSinkingToLast() {
        let state = DeckState(
            accounts: [
                account("repro", provider: "claude", label: "Studio"),
                account("later", provider: "claude", label: "Client"),
            ],
            usage: [
                snapshot("repro", scope: "5h", remaining: 100, resetsIn: nil),
                snapshot("repro", scope: "week", remaining: 100, resetsIn: 2 * 86_400),
                snapshot("later", scope: "week", remaining: 100, resetsIn: 6 * 86_400),
            ]
        )
        let columns = DeckBuilder.columns(state: state, sortOrder: .nextReset, now: now)
        #expect(columns[0].rows.map(\.id) == ["repro", "later"])
    }

    @Test func resetSortTieBreaksByLabelStable() {
        let state = DeckState(
            accounts: [
                account("b", provider: "claude", label: "Studio"),
                account("a", provider: "claude", label: "Client"),
            ],
            usage: [
                snapshot("b", scope: "week", remaining: 40, resetsIn: 86_400),
                snapshot("a", scope: "week", remaining: 60, resetsIn: 86_400),
            ]
        )
        let columns = DeckBuilder.columns(state: state, sortOrder: .nextReset, now: now)
        #expect(columns[0].rows.map(\.id) == ["a", "b"]) // Client before Studio
    }

    @Test func sortByLowestRemaining() {
        let columns = DeckBuilder.columns(state: fixtureState(), sortOrder: .lowestRemaining, now: now)
        #expect(columns[0].rows.map(\.id) == ["c2", "c1", "c3"]) // 8, 32, 88
        #expect(columns[1].rows.map(\.id) == ["x2", "x1"]) // 22, 99
    }

    @Test func accountsWithoutUsageSortLast() {
        var state = fixtureState()
        state.accounts.append(account("c4", provider: "claude", label: "Aardvark"))
        let byReset = DeckBuilder.columns(state: state, sortOrder: .nextReset, now: now)
        #expect(byReset[0].rows.last?.id == "c4")
        let byRemaining = DeckBuilder.columns(state: state, sortOrder: .lowestRemaining, now: now)
        #expect(byRemaining[0].rows.last?.id == "c4")
    }

    @Test func singleColumnInterleavesProvidersBySort() {
        let rows = DeckBuilder.interleavedRows(state: fixtureState(), sortOrder: .lowestRemaining, now: now)
        #expect(rows.map(\.id) == ["c2", "x2", "c1", "c3", "x1"]) // 8, 22, 32, 88, 99
    }

    // Issue #30: Provider sort groups accounts by provider even in
    // single-column mode — Claude block first, Codex second, unknown
    // providers last; within a group rows keep the next-reset order.
    @Test func providerSortGroupsSingleColumnByProvider() {
        var state = fixtureState()
        state.accounts.append(account("g1", provider: "gemini", label: "Other"))
        let rows = DeckBuilder.interleavedRows(state: state, sortOrder: .provider, now: now)
        // Claude by next reset (c1 57 min, c2 3 d, c3 4 d), then Codex by
        // next reset (x2 5 d, x1 6 d), then the unknown provider.
        #expect(rows.map(\.id) == ["c1", "c2", "c3", "x2", "x1", "g1"])
    }

    @Test func providerSortDegradesToNextResetWithinColumns() {
        let byProvider = DeckBuilder.columns(state: fixtureState(), sortOrder: .provider, now: now)
        let byReset = DeckBuilder.columns(state: fixtureState(), sortOrder: .nextReset, now: now)
        #expect(byProvider.map { $0.rows.map(\.id) } == byReset.map { $0.rows.map(\.id) })
    }

    @Test func providerSortDisplayName() {
        #expect(DeckSortOrder.provider.displayName == "Provider")
        #expect(DeckSortOrder.allCases.contains(.provider))
    }

    // MARK: - Issue #178: sort direction

    // Defaults-unchanged regression: omitting `direction` is byte-identical
    // to passing `.ascending` in every mode and both layouts.
    @Test func omittedDirectionIsAscendingEverywhere() {
        let state = fixtureState()
        for order in DeckSortOrder.allCases {
            let implicit = DeckBuilder.columns(state: state, sortOrder: order, now: now)
            let explicit = DeckBuilder.columns(state: state, sortOrder: order, direction: .ascending, now: now)
            #expect(implicit.map { $0.rows.map(\.id) } == explicit.map { $0.rows.map(\.id) })
            let implicitRows = DeckBuilder.interleavedRows(state: state, sortOrder: order, now: now)
            let explicitRows = DeckBuilder.interleavedRows(state: state, sortOrder: order, direction: .ascending, now: now)
            #expect(implicitRows.map(\.id) == explicitRows.map(\.id))
        }
    }

    @Test func lowestRemainingDescendingPutsMostAvailableFirst() {
        let columns = DeckBuilder.columns(state: fixtureState(), sortOrder: .lowestRemaining, direction: .descending, now: now)
        #expect(columns[0].rows.map(\.id) == ["c3", "c1", "c2"]) // 88, 32, 8
        #expect(columns[1].rows.map(\.id) == ["x1", "x2"]) // 99, 22
        let rows = DeckBuilder.interleavedRows(state: fixtureState(), sortOrder: .lowestRemaining, direction: .descending, now: now)
        #expect(rows.map(\.id) == ["x1", "c3", "c1", "x2", "c2"]) // 99, 88, 32, 22, 8
    }

    @Test func nextResetDescendingPutsLatestResetFirst() {
        let columns = DeckBuilder.columns(state: fixtureState(), sortOrder: .nextReset, direction: .descending, now: now)
        #expect(columns[0].rows.map(\.id) == ["c3", "c2", "c1"]) // 4 d, 3 d, 2 d
        #expect(columns[1].rows.map(\.id) == ["x1", "x2"]) // 6 d, 5 d
    }

    // Provider grouping is a layout decision, fixed in BOTH directions
    // (Claude, Codex, unknown — mirroring the two-column order); direction
    // flips only the within-group reset order.
    @Test func providerDescendingKeepsGroupingAndFlipsWithinGroups() {
        var state = fixtureState()
        state.accounts.append(account("g1", provider: "gemini", label: "Other"))
        let rows = DeckBuilder.interleavedRows(state: state, sortOrder: .provider, direction: .descending, now: now)
        #expect(rows.map(\.id) == ["c3", "c2", "c1", "x1", "x2", "g1"])
    }

    // #53-era tie-break stability in both directions: rows tied on the key
    // keep the SAME label-ascending relative order whichever way the
    // primary key points.
    @Test func tieBreakStaysLabelAscendingInBothDirections() {
        let state = DeckState(
            accounts: [
                account("b", provider: "claude", label: "Studio"),
                account("a", provider: "claude", label: "Client"),
            ],
            usage: [
                snapshot("b", scope: "week", remaining: 40, resetsIn: 86_400),
                snapshot("a", scope: "week", remaining: 40, resetsIn: 86_400),
            ]
        )
        for order in DeckSortOrder.allCases {
            for direction in DeckSortDirection.allCases {
                let columns = DeckBuilder.columns(state: state, sortOrder: order, direction: direction, now: now)
                #expect(columns[0].rows.map(\.id) == ["a", "b"], "\(order) \(direction): Client before Studio")
            }
        }
    }

    // A row with no data never floats to the top because the arrow flipped:
    // no-key rows sink in BOTH directions.
    @Test func accountsWithoutUsageSortLastInBothDirections() {
        var state = fixtureState()
        state.accounts.append(account("c4", provider: "claude", label: "Aardvark"))
        for order in [DeckSortOrder.nextReset, .lowestRemaining] {
            for direction in DeckSortDirection.allCases {
                let columns = DeckBuilder.columns(state: state, sortOrder: order, direction: direction, now: now)
                #expect(columns[0].rows.last?.id == "c4", "\(order) \(direction): no-data row sinks")
            }
        }
    }

    @Test func directionFlipIsAnInvolution() {
        #expect(DeckSortDirection.ascending.flipped == .descending)
        #expect(DeckSortDirection.descending.flipped == .ascending)
        for direction in DeckSortDirection.allCases {
            #expect(direction.flipped.flipped == direction)
        }
    }

    // Issue #178: pinned accessibility/tooltip vocabulary for the direction
    // indicator — VoiceOver users hear exactly these per-mode words.
    @Test func directionDescriptionsArePinned() {
        #expect(DeckSortOrder.nextReset.directionDescription(.ascending) == "soonest reset first")
        #expect(DeckSortOrder.nextReset.directionDescription(.descending) == "latest reset first")
        #expect(DeckSortOrder.lowestRemaining.directionDescription(.ascending) == "lowest remaining first")
        #expect(DeckSortOrder.lowestRemaining.directionDescription(.descending) == "most remaining first")
        #expect(DeckSortOrder.provider.directionDescription(.ascending) == "soonest reset first within each provider")
        #expect(DeckSortOrder.provider.directionDescription(.descending) == "latest reset first within each provider")
    }

    // Issue #30 item 10: the popover's compact sort control renders icon
    // segments; every order carries a distinct symbol and keeps its
    // display name for tooltips/accessibility.
    @Test func sortOrderIconsAreDistinct() {
        let icons = DeckSortOrder.allCases.map(\.iconName)
        #expect(Set(icons).count == icons.count)
        #expect(DeckSortOrder.nextReset.iconName == "clock")
        #expect(DeckSortOrder.lowestRemaining.iconName == "percent")
        #expect(DeckSortOrder.provider.iconName == "square.grid.2x2")
    }

    @Test func unknownProviderStaysOutOfColumnsButInSingleColumn() {
        var state = fixtureState()
        state.accounts.append(account("g1", provider: "gemini", label: "Other"))
        let columns = DeckBuilder.columns(state: state, sortOrder: .nextReset, now: now)
        #expect(columns.allSatisfy { column in !column.rows.contains { $0.id == "g1" } })
        let rows = DeckBuilder.interleavedRows(state: state, sortOrder: .nextReset, now: now)
        #expect(rows.contains { $0.id == "g1" })
    }

    @Test func severityFollowsThresholds() {
        #expect(UsageSeverity.severity(remainingPercent: 72, thresholds: .default) == .healthy)
        #expect(UsageSeverity.severity(remainingPercent: 25, thresholds: .default) == .warning)
        #expect(UsageSeverity.severity(remainingPercent: 10, thresholds: .default) == .critical)
        #expect(UsageSeverity.severity(remainingPercent: nil, thresholds: .default) == .unknown)
    }

    @Test func barsFillWithUsageNumberReadsPercentLeft() {
        let rows = DeckBuilder.rows(state: fixtureState(), now: now)
        let worst = rows.first { $0.id == "c2" }?.worstWindow
        #expect(worst?.usedFraction == 0.92)
        #expect(worst?.remainingText == "8% left")
    }

    @Test func remainingDerivedFromUsedPercentWhenMissing() {
        let state = DeckState(
            accounts: [account("c1", provider: "claude", label: "Studio")],
            usage: [UsageSnapshot(accountId: "c1", scope: "5h", usedPercent: 30)]
        )
        let rows = DeckBuilder.rows(state: state, now: now)
        #expect(rows.first?.worstWindow?.remainingPercent == 70)
    }

    @Test func windowTitles() {
        #expect(DeckBuilder.windowTitle(for: "5h") == "5-hour limit")
        #expect(DeckBuilder.windowTitle(for: "week") == "Weekly · all models")
        #expect(DeckBuilder.windowTitle(for: "week:fable") == "Weekly · Fable")
        #expect(DeckBuilder.windowTitle(for: "week_opus") == "Weekly · Opus")
        // Daemon-labelled model-scoped weeklies (issue #28's limits parsing).
        #expect(DeckBuilder.windowTitle(for: "Fable weekly") == "Weekly · Fable")
        #expect(DeckBuilder.windowTitle(for: "spend") == "Spend")
        #expect(DeckBuilder.windowTitle(for: "custom-scope") == "custom-scope")
    }

    // MARK: - Issue #28: spend deprioritization

    /// State mirroring the live-use bug report: spend 0% left with no reset
    /// data beside healthy 5-hour (71%) and weekly (50%) windows.
    private func spendState(
        spendRemaining: Double? = 0,
        spendResetsIn: TimeInterval? = nil
    ) -> DeckState {
        DeckState(
            accounts: [account("c1", provider: "claude", label: "Studio", isDefault: true)],
            usage: [
                snapshot("c1", scope: "5h", remaining: 71, resetsIn: 57 * 60),
                snapshot("c1", scope: "week", remaining: 50, resetsIn: 2 * 86_400),
                snapshot("c1", scope: "spend", remaining: spendRemaining, resetsIn: spendResetsIn),
            ]
        )
    }

    @Test func spendNeverHeadlinesWhileRateLimitWindowsExist() {
        let row = DeckBuilder.rows(state: spendState(), now: now)[0]
        // A spend row at 0% left must not headline red over a healthy weekly.
        #expect(row.worstWindow?.scope == "week")
        #expect(row.worstWindow?.remainingPercent == 50)
        #expect(row.lowestRemaining == 50, "Lowest sort key ignores spend")
        #expect(row.worstSummary?.contains("Weekly") == true)
    }

    @Test func spendRendersLastAsTertiaryRow() {
        // With a reset date, spend stays visible — but always last.
        let row = DeckBuilder.rows(state: spendState(spendResetsIn: 5 * 86_400), now: now)[0]
        #expect(row.windows.map(\.scope) == ["5h", "week", "spend"])
        #expect(row.windows.last?.isSpend == true)
        #expect(row.windows.dropLast().allSatisfy { !$0.isSpend })
    }

    @Test func meaninglessSpendIsHiddenEntirely() {
        // No reset data + zero usage (100% left): hidden.
        let zeroUsage = DeckBuilder.rows(state: spendState(spendRemaining: 100), now: now)[0]
        #expect(zeroUsage.windows.map(\.scope) == ["5h", "week"])
        // No reset data + unknown usage: hidden.
        let unknown = DeckBuilder.rows(state: spendState(spendRemaining: nil), now: now)[0]
        #expect(unknown.windows.map(\.scope) == ["5h", "week"])
        // No reset data but real usage: visible (still tertiary).
        let used = DeckBuilder.rows(state: spendState(spendRemaining: 40), now: now)[0]
        #expect(used.windows.map(\.scope) == ["5h", "week", "spend"])
        // Reset data present: visible even at zero usage.
        let withReset = DeckBuilder.rows(state: spendState(spendRemaining: 100, spendResetsIn: 86_400), now: now)[0]
        #expect(withReset.windows.map(\.scope) == ["5h", "week", "spend"])
    }

    // MARK: - Issue #621: unknown-kind windows with nothing to say

    private func unknownKindState(
        remaining: Double? = 100,
        resetsIn: TimeInterval? = nil
    ) -> DeckState {
        DeckState(
            accounts: [account("c1", provider: "claude", label: "Studio", isDefault: true)],
            usage: [
                snapshot("c1", scope: "5h", remaining: 71, resetsIn: 57 * 60),
                snapshot("c1", scope: "week", remaining: 50, resetsIn: 2 * 86_400),
                snapshot("c1", scope: "nimbus quill", remaining: remaining, resetsIn: resetsIn),
            ]
        )
    }

    /// TRIPWIRE #621 / #745: a limit kind the deck cannot name is hidden
    /// until the provider states real usage on it. A reset date alone does
    /// not earn it a row (#745: "iguana_necktie" arrived with an expiry
    /// date at 0% used). Known kinds are never hidden by this.
    @Test func unknownKindWindowHiddenUntilItSaysSomething() {
        // Zero usage, no reset: hidden.
        let zero = DeckBuilder.rows(state: unknownKindState(remaining: 100), now: now)[0]
        #expect(zero.windows.map(\.scope) == ["5h", "week"])
        // Unknown usage, no reset: hidden.
        let unknown = DeckBuilder.rows(state: unknownKindState(remaining: nil), now: now)[0]
        #expect(unknown.windows.map(\.scope) == ["5h", "week"])
        // Real usage: visible, ranked with the model-scoped windows.
        let used = DeckBuilder.rows(state: unknownKindState(remaining: 60), now: now)[0]
        #expect(used.windows.map(\.scope) == ["5h", "week", "nimbus quill"])
        // Issue #745: a stated reset at zero usage is still hidden — the
        // exact "iguana necktie" shape (100% left, resets in four weeks).
        let reset = DeckBuilder.rows(state: unknownKindState(remaining: 100, resetsIn: 28 * 86_400), now: now)[0]
        #expect(reset.windows.map(\.scope) == ["5h", "week"])
        // The first point of real usage brings it back, reset and all.
        let touched = DeckBuilder.rows(state: unknownKindState(remaining: 99, resetsIn: 28 * 86_400), now: now)[0]
        #expect(touched.windows.map(\.scope) == ["5h", "week", "nimbus quill"])
        #expect(touched.windows.last?.resetsAt != nil)
    }

    /// TRIPWIRE #621: the hide rule must not swallow a known window that
    /// happens to be untouched and unanchored — the 5-hour row reads
    /// "Starts on first use" at 100% left and must stay.
    @Test func knownKindsAreNeverHiddenForBeingEmpty() {
        let state = DeckState(
            accounts: [account("c1", provider: "claude", label: "Studio", isDefault: true)],
            usage: [
                snapshot("c1", scope: "5h", remaining: 100),
                snapshot("c1", scope: "week", remaining: 100),
                snapshot("c1", scope: "Fable weekly", remaining: 100),
                // Mixed case on purpose: its title equals the scope text, so
                // recognition must not be inferred from the rendered title.
                snapshot("c1", scope: "Usage period", remaining: 100),
            ]
        )
        let row = DeckBuilder.rows(state: state, now: now)[0]
        #expect(row.windows.map(\.scope) == ["5h", "Usage period", "week", "Fable weekly"])
        #expect(DeckBuilder.isKnownKind("Usage period"))
        #expect(DeckBuilder.isKnownKind("5h"))
        #expect(DeckBuilder.isKnownKind("GPT-5.3-Codex-Spark weekly"))
        #expect(!DeckBuilder.isKnownKind("nimbus quill"))
    }

    // MARK: - Issue #139: payload-stated spend dollar amounts

    private let enUS = Locale(identifier: "en_US")

    private func spendAmountsState(
        remaining: Double? = 51,
        amounts: SpendAmounts?
    ) -> DeckState {
        DeckState(
            accounts: [account("c1", provider: "claude", label: "Studio", isDefault: true)],
            usage: [
                snapshot("c1", scope: "5h", remaining: 71, resetsIn: 57 * 60),
                UsageSnapshot(
                    accountId: "c1",
                    scope: "spend",
                    remainingPercent: remaining,
                    stale: false,
                    detail: UsageSnapshotDetail(spend: amounts)
                ),
            ]
        )
    }

    @Test func spendAmountTextMatchesClaudeCodePresentation() {
        // Pinned locale (repo convention, PR #137) so the assertion is
        // machine-independent. Placeholder amounts only.
        let text = DeckBuilder.spendAmountText(
            SpendAmounts(usedMinor: 24563, limitMinor: 50000, currency: "USD", exponent: 2),
            locale: enUS
        )
        #expect(text == "$245.63 of $500.00")
    }

    @Test func spendAmountTextUsesThePayloadCurrencyNeverAssumes() {
        // A non-USD budget renders with ITS currency symbol.
        let eur = DeckBuilder.spendAmountText(
            SpendAmounts(usedMinor: 1005, limitMinor: 20000, currency: "EUR", exponent: 2),
            locale: enUS
        )
        #expect(eur == "€10.05 of €200.00")
        // No stated currency → no dollar copy at all.
        #expect(DeckBuilder.spendAmountText(
            SpendAmounts(usedMinor: 24563, limitMinor: 50000, currency: nil, exponent: 2),
            locale: enUS
        ) == nil)
        // Missing amounts or non-positive limit → nil.
        #expect(DeckBuilder.spendAmountText(
            SpendAmounts(usedMinor: nil, limitMinor: 50000, currency: "USD", exponent: 2),
            locale: enUS
        ) == nil)
        #expect(DeckBuilder.spendAmountText(
            SpendAmounts(usedMinor: 0, limitMinor: 0, currency: "USD", exponent: 2),
            locale: enUS
        ) == nil)
        #expect(DeckBuilder.spendAmountText(nil, locale: enUS) == nil)
    }

    @Test func spendRowValueShowsDollarsWhenAmountsExist() {
        let amounts = SpendAmounts(usedMinor: 24500, limitMinor: 50000, currency: "USD", exponent: 2)
        let row = DeckBuilder.rows(state: spendAmountsState(amounts: amounts), now: now)[0]
        let spend = row.windows.first { $0.isSpend }
        // The value slot replaces the bare percent with the dollar copy…
        #expect(spend?.spendText != nil)
        #expect(spend?.valueText == spend?.spendText)
        // …while the meter keeps the utilization fraction and non-spend rows
        // keep the locked "% left" convention.
        #expect(spend?.remainingPercent == 51)
        let fiveHour = row.windows.first { !$0.isSpend }
        #expect(fiveHour?.spendText == nil)
        #expect(fiveHour?.valueText == "71% left")
    }

    @Test func spendRowWithoutAmountsKeepsPercentOnlyCopy() {
        let row = DeckBuilder.rows(state: spendAmountsState(amounts: nil), now: now)[0]
        let spend = row.windows.first { $0.isSpend }
        #expect(spend?.spendText == nil)
        #expect(spend?.valueText == "51% left")
        #expect(spend?.resetText == "no reset data")
    }

    @Test func spendRowWithBudgetOmitsNoResetPlaceholder() {
        // Issue #143 (live v0.3.3): the row rendered "$353.51 of $500.00"
        // AND "no reset data" side by side. When the dollar budget renders,
        // the placeholder is vestigial — the budget IS the row's data.
        let amounts = SpendAmounts(usedMinor: 35351, limitMinor: 50000, currency: "USD", exponent: 2)
        let row = DeckBuilder.rows(state: spendAmountsState(amounts: amounts), now: now)[0]
        let spend = row.windows.first { $0.isSpend }
        #expect(spend?.spendText != nil)
        // The stored resetText is untouched; the DISPLAYED slot is empty.
        #expect(spend?.resetText == "no reset data")
        #expect(spend?.displayedResetText == nil)
        // A spend-only account's collapsed summary drops the placeholder
        // tail too — bare title, no "Spend · no reset data".
        let spendOnly = DeckState(
            accounts: [account("c1", provider: "claude", label: "Studio", isDefault: true)],
            usage: [
                UsageSnapshot(
                    accountId: "c1",
                    scope: "spend",
                    remainingPercent: 29,
                    stale: false,
                    detail: UsageSnapshotDetail(spend: amounts)
                ),
            ]
        )
        let summary = DeckBuilder.rows(state: spendOnly, now: now)[0].worstSummary
        #expect(summary == "Spend")
        // A real reset timestamp, should the payload ever carry one,
        // renders normally — suppression is placeholder-only.
        let withReset = DeckState(
            accounts: [account("c1", provider: "claude", label: "Studio", isDefault: true)],
            usage: [
                UsageSnapshot(
                    accountId: "c1",
                    scope: "spend",
                    remainingPercent: 29,
                    resetsAt: iso(30 * 60),
                    stale: false,
                    detail: UsageSnapshotDetail(spend: amounts)
                ),
            ]
        )
        let anchored = DeckBuilder.rows(state: withReset, now: now)[0].windows.first { $0.isSpend }
        #expect(anchored?.displayedResetText == "Resets in 30 min")
    }

    @Test func percentOnlySpendRowAlsoDropsPlaceholder() {
        // Issue #145 (supersedes #143's percent-only carve-out): the
        // placeholder is gone from EVERY row kind — a percent-only spend
        // row without a reset renders an empty slot too. The stored
        // resetText string is untouched; only the displayed slot empties.
        let row = DeckBuilder.rows(state: spendAmountsState(amounts: nil), now: now)[0]
        let spend = row.windows.first { $0.isSpend }
        #expect(spend?.spendText == nil)
        #expect(spend?.resetText == "no reset data")
        #expect(spend?.displayedResetText == nil)
    }

    @Test func amountBearingSpendRowIsNeverMeaningless() {
        let amounts = SpendAmounts(usedMinor: 0, limitMinor: 50000, currency: "USD", exponent: 2)
        // Zero usage + no reset would hide an amount-free spend row (#28);
        // "$0.00 of $500.00" is a live budget and must stay visible.
        let zero = DeckBuilder.rows(state: spendAmountsState(remaining: 100, amounts: amounts), now: now)[0]
        #expect(zero.windows.contains { $0.isSpend })
        // Percent-less amounts-only row (daemon-created, #139) is visible too.
        let unknown = DeckBuilder.rows(state: spendAmountsState(remaining: nil, amounts: amounts), now: now)[0]
        #expect(unknown.windows.contains { $0.isSpend })
        // CodeRabbit (PR #142): filter survival is not enough — the
        // collapsed card must actually HEADLINE the dollars. But only as a
        // last resort: here a percent-bearing 5-hour window exists, so it
        // keeps the headline and the amount-only spend row stays tertiary.
        #expect(unknown.headlineWindow(isExpanded: false)?.scope == "5h")
        // Without amounts the #28 hiding rules stand.
        let hidden = DeckBuilder.rows(state: spendAmountsState(remaining: nil, amounts: nil), now: now)[0]
        #expect(!hidden.windows.contains { $0.isSpend })
    }

    @Test func amountOnlySpendRowHeadlinesItsDollarsWhenNothingElseIsMeasurable() {
        // CodeRabbit (PR #142, Major): the daemon's amount-only spend row
        // (dollars stated, no percent) left worstWindow nil, so the
        // collapsed card rendered NO headline and the budget was invisible
        // until expand. The fallback must surface the actual dollar copy.
        let amounts = SpendAmounts(usedMinor: 0, limitMinor: 50000, currency: "USD", exponent: 2)
        let state = DeckState(
            accounts: [account("c1", provider: "claude", label: "Studio", isDefault: true)],
            usage: [
                UsageSnapshot(
                    accountId: "c1",
                    scope: "spend",
                    remainingPercent: nil,
                    stale: false,
                    detail: UsageSnapshotDetail(spend: amounts)
                ),
            ]
        )
        // Deterministic dollars for the assertion: build the row's windows
        // via DeckBuilder, then check the headline against the en_US-pinned
        // formatter output (DeckBuilder.window formats via .current, so the
        // headline expectation compares to the same formatter's result).
        let row = DeckBuilder.rows(state: state, now: now)[0]
        let expected = DeckBuilder.spendAmountText(amounts)
        #expect(expected != nil)
        let headline = row.headlineWindow(isExpanded: false)
        #expect(headline?.isSpend == true)
        #expect(headline?.remainingPercent == nil)
        #expect(headline?.valueText == expected)
        #expect(DeckBuilder.spendAmountText(amounts, locale: enUS) == "$0.00 of $500.00")
        // The truly empty card (no windows at all) still shows no headline.
        let empty = DeckState(
            accounts: [account("c1", provider: "claude", label: "Studio")],
            usage: [snapshot("c1", scope: "5h", remaining: nil)]
        )
        #expect(DeckBuilder.rows(state: empty, now: now)[0].headlineWindow(isExpanded: false) == nil)
    }

    @Test func allUnknownUsageYieldsNoHeadlineWindow() {
        // Post-#53 tie-break: when every window's remaining is unknown there
        // is no honest worst pick — the headline shows nothing rather than an
        // arbitrary window (intended change from the pre-#53 first-window
        // fallback).
        let state = DeckState(
            accounts: [account("c1", provider: "claude", label: "Studio")],
            usage: [
                snapshot("c1", scope: "5h", remaining: nil),
                snapshot("c1", scope: "week", remaining: nil, resetsIn: 86_400),
            ]
        )
        let row = DeckBuilder.rows(state: state, now: now)[0]
        #expect(row.worstWindow == nil)
        #expect(row.lowestRemaining == nil)
    }

    @Test func headlineFallsBackToSpendWhenNothingElseExists() {
        let state = DeckState(
            accounts: [account("c1", provider: "claude", label: "Studio")],
            usage: [snapshot("c1", scope: "spend", remaining: 8, resetsIn: 86_400)]
        )
        let row = DeckBuilder.rows(state: state, now: now)[0]
        #expect(row.worstWindow?.scope == "spend")
        #expect(row.lowestRemaining == 8)
    }

    @Test func spendLosesLowestSortToRealRateLimits() {
        // Account whose ONLY low number is spend must not sort above an
        // account with a genuinely low weekly.
        let state = DeckState(
            accounts: [
                account("c1", provider: "claude", label: "SpendZero"),
                account("c2", provider: "claude", label: "WeeklyLow"),
            ],
            usage: [
                snapshot("c1", scope: "spend", remaining: 0, resetsIn: 86_400),
                snapshot("c1", scope: "week", remaining: 90, resetsIn: 2 * 86_400),
                snapshot("c2", scope: "week", remaining: 30, resetsIn: 2 * 86_400),
            ]
        )
        let columns = DeckBuilder.columns(state: state, sortOrder: .lowestRemaining, now: now)
        #expect(columns[0].rows.map(\.id) == ["c2", "c1"]) // 30 beats 90; spend's 0 ignored
    }

    /// Issue #28 (scoped weekly): a critical model-scoped weekly from the
    /// limits payload IS headline-eligible, unlike spend.
    @Test func modelScopedWeeklyIsHeadlineEligible() {
        let state = DeckState(
            accounts: [account("c1", provider: "claude", label: "Studio")],
            usage: [
                snapshot("c1", scope: "weekly", remaining: 49, resetsIn: 6 * 86_400),
                snapshot("c1", scope: "Fable weekly", remaining: 4, resetsIn: 4 * 86_400),
            ]
        )
        let row = DeckBuilder.rows(state: state, now: now)[0]
        #expect(row.worstWindow?.scope == "Fable weekly")
        #expect(row.worstWindow?.severity == .critical)
        #expect(row.windows.map(\.title) == ["Weekly · all models", "Weekly · Fable"])
    }

    @Test func resetTextBuckets() {
        // Claude Code usage-panel style (issue #28).
        #expect(DeckBuilder.resetText(for: nil, now: now) == "no reset data")
        #expect(DeckBuilder.resetText(for: now.addingTimeInterval(-5), now: now) == "resetting now")
        #expect(DeckBuilder.resetText(for: now.addingTimeInterval(57 * 60), now: now) == "Resets in 57 min")
        #expect(DeckBuilder.resetText(for: now.addingTimeInterval(3 * 3_600 + 10 * 60), now: now) == "Resets in 3 hr 10 min")
        #expect(DeckBuilder.resetText(for: now.addingTimeInterval(4 * 3_600), now: now) == "Resets in 4 hr")
        #expect(DeckBuilder.resetText(for: now.addingTimeInterval(3 * 86_400), now: now).hasPrefix("Resets "))
    }

    // Issue #137 (supersedes #30's zone suffix): reset times are always the
    // viewer's local clock, so row copy carries NO time-zone abbreviation —
    // "Resets Mon 12:00 AM", not "Resets Mon 12:00 AM PST".
    @Test func resetTextRowCopyCarriesNoTimeZoneAbbreviation() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "America/Los_Angeles")!
        // Pin the locale so the exact weekday/month assertions below are
        // deterministic on any host (CodeRabbit, PR #138).
        calendar.locale = Locale(identifier: "en_US")
        // `now` is 1_800_000_000 = 2027-01-15T08:00:00Z = Fri midnight PST.
        let withinWeek = DeckBuilder.resetText(
            for: now.addingTimeInterval(3 * 86_400), now: now, calendar: calendar
        )
        #expect(withinWeek == "Resets Mon 12:00 AM", "got \(withinWeek)")
        #expect(!withinWeek.contains("PST") && !withinWeek.contains("PT"),
                "row copy must be zone-free: \(withinWeek)")
        let beyondWeek = DeckBuilder.resetText(
            for: now.addingTimeInterval(10 * 86_400), now: now, calendar: calendar
        )
        #expect(beyondWeek == "Resets Jan 25", "got \(beyondWeek)")
        #expect(!beyondWeek.contains("PST"), "date-only form stays zone-free: \(beyondWeek)")
    }

    // Issue #67 + #137: the hover-tooltip backstop — the FULL absolute
    // timestamp (weekday, date, clock time, zone). With row copy now
    // zone-free (#137), the tooltip is the ONLY place the zone renders and
    // MUST retain the abbreviation.
    @Test func absoluteResetTooltipRetainsTimeZoneAbbreviation() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "America/Los_Angeles")!
        // Pinned locale for deterministic symbols (CodeRabbit, PR #138).
        calendar.locale = Locale(identifier: "en_US")
        // 1_800_000_000 = 2027-01-15T08:00:00Z = Fri Jan 15, midnight PST.
        let text = DeckBuilder.absoluteResetText(for: now, calendar: calendar)
        #expect(text == "Fri Jan 15, 12:00 AM PST", "got \(String(describing: text))")
        #expect(DeckBuilder.absoluteResetText(for: nil) == nil)
    }

    @Test func lenientDateParsing() {
        #expect(DeckDateParsing.date(from: "2027-01-15T06:00:00Z") != nil)
        #expect(DeckDateParsing.date(from: "2027-01-15T06:00:00.123Z") != nil)
        #expect(DeckDateParsing.date(from: "1800000000000") == Date(timeIntervalSince1970: 1_800_000_000))
        #expect(DeckDateParsing.date(from: nil) == nil)
        #expect(DeckDateParsing.date(from: "not a date") == nil)
    }
}

@Suite("DeckPopoverModel")
@MainActor
struct DeckPopoverModelTests {
    private func freshDefaults() -> UserDefaults {
        ScratchDefaults.make("deck-tests")
    }

    @Test func defaultsToTwoColumnAndNextReset() {
        let model = DeckPopoverModel(defaults: freshDefaults())
        #expect(model.layout == .twoColumn)
        #expect(model.sortOrder == .nextReset)
    }

    // Issue #73: deck email visibility is opt-in — the toggle MUST default
    // off (restores the pre-#62 look) and persist app-locally.
    @Test func showAccountEmailsDefaultsOff() {
        let model = DeckPopoverModel(defaults: freshDefaults())
        #expect(model.showAccountEmails == false)
    }

    @Test func showAccountEmailsPersistsAcrossInstances() {
        let defaults = freshDefaults()
        let model = DeckPopoverModel(defaults: defaults)
        model.showAccountEmails = true
        #expect(DeckPopoverModel(defaults: defaults).showAccountEmails == true)
        model.showAccountEmails = false
        #expect(DeckPopoverModel(defaults: defaults).showAccountEmails == false)
    }

    // Issue #254: the header's weekly-window toggle is a view preference
    // like the rest — default off (so no install's headline changes on
    // upgrade), flipped by the header button, persisted app-locally so the
    // choice survives closing the popover.
    @Test func weeklyFocusDefaultsOffAndTogglesBothWays() {
        let model = DeckPopoverModel(defaults: freshDefaults())
        #expect(model.focusGeneralWeeklyHeadline == false)
        model.toggleGeneralWeeklyFocus()
        #expect(model.focusGeneralWeeklyHeadline == true)
        model.toggleGeneralWeeklyFocus()
        #expect(model.focusGeneralWeeklyHeadline == false)
    }

    @Test func weeklyFocusPersistsAcrossInstances() {
        let defaults = freshDefaults()
        let model = DeckPopoverModel(defaults: defaults)
        model.toggleGeneralWeeklyFocus()
        #expect(DeckPopoverModel(defaults: defaults).focusGeneralWeeklyHeadline == true)
        model.toggleGeneralWeeklyFocus()
        #expect(DeckPopoverModel(defaults: defaults).focusGeneralWeeklyHeadline == false)
    }

    @Test func weeklyFocusIsIndependentOfTheSettingsLeadWindow() {
        // The two are layered, not exclusive: the header toggle overrides
        // the Settings choice while it's on and hands it back when off.
        let defaults = freshDefaults()
        let model = DeckPopoverModel(defaults: defaults)
        model.leadWindow = .modelWeekly
        model.toggleGeneralWeeklyFocus()
        #expect(model.leadWindow == .modelWeekly)
        #expect(model.focusGeneralWeeklyHeadline == true)
        model.toggleGeneralWeeklyFocus()
        #expect(model.leadWindow == .modelWeekly)
    }

    // Issue #226: the deck's "Add Account…" entry points (empty-state CTA
    // and populated footer affordance) route to Settings → Accounts through
    // the model — same navigation contract as #118's sign-in path.
    @Test func requestAddAccountRoutesToAccountsPaneAndMarksPending() {
        let model = DeckPopoverModel(defaults: freshDefaults())
        model.settingsPane = .general
        model.toggleWarning(DeckWarningID(topic: .footerFreshness))
        model.requestAddAccount()
        #expect(model.settingsPane == .accounts)
        #expect(model.pendingAddAccountRequest == true)
        // Leaving the popover for Settings dismisses whatever explanation
        // was up, like every other deck action that routes away.
        #expect(model.presentedWarning == nil)
    }

    @Test func addAccountRequestConsumesExactlyOnce() {
        let model = DeckPopoverModel(defaults: freshDefaults())
        #expect(model.consumeAddAccountRequest() == false, "no request yet")
        model.requestAddAccount()
        #expect(model.consumeAddAccountRequest() == true)
        #expect(model.pendingAddAccountRequest == false)
        #expect(model.consumeAddAccountRequest() == false,
            "one-shot: a pane re-appear must never re-present the sheet")
    }

    // Issue #226: the empty-state CTA keys on the rows VISIBLE in the
    // current layout — the same derivation each layout renders from — so
    // the CTA and the rendered deck can never disagree about emptiness.
    @Test(arguments: [DeckLayout.twoColumn, .singleColumn])
    func deckEmptinessKeysOnVisibleRows(layout: DeckLayout) {
        #expect(DeckPopoverModel.isDeckEmpty(
            state: DeckState(accounts: [], usage: []), layout: layout, now: now))
        #expect(!DeckPopoverModel.isDeckEmpty(
            state: fixtureState(), layout: layout, now: now))
        let disabledOnly = DeckState(
            accounts: [account("c9", provider: "claude", label: "Parked", enabled: false)],
            usage: []
        )
        #expect(DeckPopoverModel.isDeckEmpty(state: disabledOnly, layout: layout, now: now),
            "disabled subscriptions render no rows — the fresh-install CTA must still show")
    }

    // CodeRabbit on PR #232: an enabled unknown-provider account is omitted
    // by the two-column layout but rendered by single-column mode — the
    // emptiness verdict must match what each layout actually shows.
    @Test func unknownProviderEmptinessIsLayoutAware() {
        let unknownOnly = DeckState(
            accounts: [account("m1", provider: "mystery", label: "Mystery")],
            usage: []
        )
        #expect(DeckPopoverModel.isDeckEmpty(state: unknownOnly, layout: .twoColumn, now: now),
            "two-column mode renders no unknown-provider rows — the deck IS empty there")
        #expect(!DeckPopoverModel.isDeckEmpty(state: unknownOnly, layout: .singleColumn, now: now),
            "single-column mode shows the row — no CTA over a visible card")
    }

    // The view-facing instance form follows the model's CURRENT layout.
    @Test func instanceEmptinessFollowsTheModelsLayout() {
        let model = DeckPopoverModel(defaults: freshDefaults())
        let unknownOnly = DeckState(
            accounts: [account("m1", provider: "mystery", label: "Mystery")],
            usage: []
        )
        model.layout = .twoColumn
        #expect(model.isDeckEmpty(state: unknownOnly, now: now))
        model.layout = .singleColumn
        #expect(!model.isDeckEmpty(state: unknownOnly, now: now))
    }

    @Test func layoutAndSortPersistAcrossInstances() {
        let defaults = freshDefaults()
        let model = DeckPopoverModel(defaults: defaults)
        model.layout = .singleColumn
        model.sortOrder = .lowestRemaining
        let second = DeckPopoverModel(defaults: defaults)
        #expect(second.layout == .singleColumn)
        #expect(second.sortOrder == .lowestRemaining)
    }

    // Issue #30: Provider grouping is popover-local — it persists via
    // UserDefaults like the other orders (the daemon never stores it).
    @Test func providerSortPersistsAcrossInstances() {
        let defaults = freshDefaults()
        let model = DeckPopoverModel(defaults: defaults)
        model.sortOrder = .provider
        #expect(DeckPopoverModel(defaults: defaults).sortOrder == .provider)
    }

    @Test func expansionToggles() {
        let model = DeckPopoverModel(defaults: freshDefaults())
        #expect(!model.isExpanded("c1"))
        model.toggleExpansion(of: "c1")
        #expect(model.isExpanded("c1"))
        model.toggleExpansion(of: "c2")
        #expect(model.isExpanded("c1") && model.isExpanded("c2"), "rows expand independently")
        model.toggleExpansion(of: "c1")
        #expect(!model.isExpanded("c1"))
        #expect(model.isExpanded("c2"))
    }

    @Test func layoutSwitchingDrivesSameData() {
        let model = DeckPopoverModel(defaults: freshDefaults())
        let state = fixtureState()
        let columnIDs = model.columns(for: state, now: now).flatMap { $0.rows.map(\.id) }
        model.layout = .singleColumn
        let listIDs = model.interleavedRows(for: state, now: now).map(\.id)
        #expect(Set(columnIDs) == Set(listIDs), "both layouts render the same subscriptions")
    }

    @Test func sortOrderAppliesToBothLayouts() {
        let model = DeckPopoverModel(defaults: freshDefaults())
        model.sortOrder = .lowestRemaining
        let state = fixtureState()
        #expect(model.columns(for: state, now: now)[0].rows.first?.id == "c2")
        #expect(model.interleavedRows(for: state, now: now).first?.id == "c2")
    }

    // MARK: - Issue #178: sort direction toggle

    // Defaults byte-identical: a fresh model is ascending in every mode.
    @Test func sortDirectionDefaultsAscendingForEveryMode() {
        let model = DeckPopoverModel(defaults: freshDefaults())
        for order in DeckSortOrder.allCases {
            #expect(model.sortDirection(for: order) == .ascending)
        }
        #expect(model.sortDirection == .ascending)
    }

    // First click on an inactive segment activates WITHOUT flipping —
    // today's behavior verbatim; the second click flips.
    @Test func selectingInactiveModeActivatesWithoutFlipping() {
        let model = DeckPopoverModel(defaults: freshDefaults())
        model.selectSort(.lowestRemaining)
        #expect(model.sortOrder == .lowestRemaining)
        #expect(model.sortDirection == .ascending, "% sort's first-click default stays lowest-remaining-first")
        model.selectSort(.lowestRemaining)
        #expect(model.sortOrder == .lowestRemaining)
        #expect(model.sortDirection == .descending, "second click flips")
        model.selectSort(.lowestRemaining)
        #expect(model.sortDirection == .ascending, "third click flips back")
    }

    // Direction is PER MODE: flipping % never touches Reset or Provider.
    @Test func directionTogglesPerModeIndependently() {
        let model = DeckPopoverModel(defaults: freshDefaults())
        model.selectSort(.lowestRemaining)
        model.selectSort(.lowestRemaining) // flip %
        #expect(model.sortDirection(for: .lowestRemaining) == .descending)
        #expect(model.sortDirection(for: .nextReset) == .ascending)
        #expect(model.sortDirection(for: .provider) == .ascending)
        // Switching away and back remembers the flipped direction.
        model.selectSort(.nextReset)
        #expect(model.sortDirection == .ascending)
        model.selectSort(.lowestRemaining)
        #expect(model.sortDirection == .descending, "mode remembers its own direction")
    }

    // Persistence round-trip: per-mode directions survive a relaunch via
    // the same UserDefaults mechanism the sort choice uses.
    @Test func sortDirectionPersistsPerModeAcrossInstances() {
        let defaults = freshDefaults()
        let model = DeckPopoverModel(defaults: defaults)
        model.selectSort(.lowestRemaining)
        model.selectSort(.lowestRemaining) // % -> descending
        model.selectSort(.nextReset)
        model.selectSort(.nextReset) // reset -> descending
        model.selectSort(.nextReset) // reset -> back to ascending
        let second = DeckPopoverModel(defaults: defaults)
        #expect(second.sortOrder == .nextReset)
        #expect(second.sortDirection(for: .lowestRemaining) == .descending)
        #expect(second.sortDirection(for: .nextReset) == .ascending)
        #expect(second.sortDirection(for: .provider) == .ascending)
    }

    // Tim's ask end-to-end: % descending puts the most available account on
    // top in both layouts.
    @Test func percentDescendingPutsMostAvailableOnTop() {
        let model = DeckPopoverModel(defaults: freshDefaults())
        model.selectSort(.lowestRemaining)
        model.selectSort(.lowestRemaining)
        let state = fixtureState()
        #expect(model.columns(for: state, now: now)[0].rows.map(\.id) == ["c3", "c1", "c2"])
        #expect(model.interleavedRows(for: state, now: now).first?.id == "x1", "99% Codex row leads interleaved")
    }

    // The direction toggle never fires onSelectionChange — the daemon
    // settings schema carries no direction field (popover-local, like the
    // Provider mode), so there is nothing to sync and nothing to echo.
    @Test func directionToggleNeverFiresSelectionChange() {
        let model = DeckPopoverModel(defaults: freshDefaults())
        var fired: [DeckSortOrder] = []
        model.onSelectionChange = { _, sort in fired.append(sort) }
        model.selectSort(.lowestRemaining) // mode change: fires
        model.selectSort(.lowestRemaining) // direction flip: must not fire
        model.selectSort(.lowestRemaining) // direction flip: must not fire
        #expect(fired == [.lowestRemaining])
    }
}

@Suite("MenuBarStatusModel + deck state")
@MainActor
struct MenuBarStatusModelDeckStateTests {
    private struct StubStateProvider: DeckStateProviding {
        var result: Result<DeckState, DaemonClientError>
        func deckState() async throws -> DeckState { try result.get() }
    }

    /// Issue #45: refresh with a state provider consults the evaluator
    /// FIRST (in the app: the daemon's /api/capacity/worst); this stub
    /// throws so these tests exercise the client-calc fallback.
    private struct FailingEvaluator: UsageEvaluating {
        func evaluateWorstRemaining() async throws -> WorstRemaining? {
            throw URLError(.cannotConnectToHost)
        }
    }

    @Test func refreshPopulatesDeckStateAndIconViaFallbackCalc() async {
        let model = MenuBarStatusModel(
            evaluator: FailingEvaluator(),
            stateProvider: StubStateProvider(result: .success(fixtureState()))
        )
        await model.refresh()
        #expect(model.deckState?.accounts.count == 5)
        #expect(model.worstRemaining?.percent == 8)
        #expect(model.iconState == .critical(percentRemaining: 8))
        #expect(model.connection == .connected)
    }

    @Test func daemonEvaluatorIsPrimaryOverClientCalc() async {
        // The evaluator (daemon endpoint) reports 3% while the client calc
        // over the fixture state would say 8% — the evaluator must win.
        let model = MenuBarStatusModel(
            evaluator: StubEvaluator(results: [.success(
                WorstRemaining(percent: 3, accountId: "acct-endpoint", scope: "Fable weekly")
            )]),
            stateProvider: StubStateProvider(result: .success(fixtureState()))
        )
        await model.refresh()
        #expect(model.deckState?.accounts.count == 5)
        #expect(model.worstRemaining?.percent == 3)
        #expect(model.worstRemaining?.accountId == "acct-endpoint")
        #expect(model.iconState == .critical(percentRemaining: 3))
    }

    @Test func failureKeepsLastDeckState() async {
        let model = MenuBarStatusModel(
            evaluator: FailingEvaluator(),
            stateProvider: StubStateProvider(result: .success(fixtureState()))
        )
        await model.refresh()
        let failing = MenuBarStatusModel(
            evaluator: FailingEvaluator(),
            stateProvider: StubStateProvider(result: .failure(.httpStatus(500)))
        )
        await failing.refresh()
        #expect(failing.deckState == nil)
        if case .unreachable = failing.connection {} else {
            Issue.record("expected .unreachable")
        }
        // And the first model retains its state.
        #expect(model.deckState != nil)
    }
}

// The vector brand-mark paths this suite used to cover were replaced by the
// official desktop-app icons (issue #103) — see ProviderIconTests. The SVG
// parser itself stays as a utility.
@Suite("ProviderMarks")
struct ProviderMarkTests {
    @Test func svgParserHandlesBasicCommands() {
        let path = SVGPath.cgPath("M0 0 L10 0 10 10 H0 V0 Z")
        #expect(path != nil)
        #expect(path?.boundingBox == CGRect(x: 0, y: 0, width: 10, height: 10))
    }

    @Test func providerMapping() {
        #expect(DeckProvider.from("claude") == .claude)
        #expect(DeckProvider.from("Anthropic") == .claude)
        #expect(DeckProvider.from("codex") == .codex)
        #expect(DeckProvider.from("openai") == .codex)
        #expect(DeckProvider.from("gemini") == nil)
    }
}

// MARK: - Activate flow (issue #6; surface moved to Settings → Accounts by
// the 2026-07-19 spec amendment — the model machinery under test is
// unchanged, the popover simply no longer hosts the button)

/// Reopenable gate so a test can hold the activator mid-flight and observe
/// the optimistic UI before letting the call finish.
private actor ActivationGate {
    private var opened = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func wait() async {
        if opened { return }
        await withCheckedContinuation { waiters.append($0) }
    }

    func open() {
        opened = true
        waiters.forEach { $0.resume() }
        waiters.removeAll()
    }
}

/// Scripted activator: optional gate, then a queued result per call.
private final class StubActivator: AccountActivating, @unchecked Sendable {
    private let lock = NSLock()
    private var results: [Result<DeckAccount, Error>]
    private(set) var calls: [String] = []
    let gate: ActivationGate?

    init(results: [Result<DeckAccount, Error>], gate: ActivationGate? = nil) {
        self.results = results
        self.gate = gate
    }

    func activateAccount(id: String) async throws -> AccountActivation {
        await gate?.wait()
        let result = nextResult(recording: id)
        guard let result else { throw DaemonClientError.invalidResponse }
        return AccountActivation(account: try result.get())
    }

    private func nextResult(recording id: String) -> Result<DeckAccount, Error>? {
        lock.lock()
        defer { lock.unlock() }
        calls.append(id)
        return results.isEmpty ? nil : results.removeFirst()
    }
}

private struct StubDeckStateProvider: DeckStateProviding {
    var state: DeckState
    func deckState() async throws -> DeckState { state }
}

/// Fixture with the Claude default switched from c1 to the given account.
private func switchedState(claudeDefault id: String) -> DeckState {
    var state = fixtureState()
    state.accounts = state.accounts.map { account in
        var account = account
        if account.provider == "claude" { account.isDefault = account.id == id }
        return account
    }
    return state
}

@Suite("DeckPopoverModel activation")
@MainActor
struct DeckPopoverModelActivationTests {
    private func freshDefaults() -> UserDefaults {
        ScratchDefaults.make("deck-activation-tests")
    }

    private func nonActiveClaudeRow(_ model: DeckPopoverModel, id: String = "c2") -> DeckAccountRow {
        let row = model.columns(for: fixtureState(), now: now)[0].rows.first { $0.id == id }!
        #expect(!row.isActive)
        return row
    }

    private func activatedAccount(_ id: String) -> DeckAccount {
        account(id, provider: "claude", label: "Switched", isDefault: true)
    }

    @Test func optimisticFlipShowsImmediatelyThenVerifiedStateIsPushed() async {
        let gate = ActivationGate()
        let activator = StubActivator(results: [.success(activatedAccount("c2"))], gate: gate)
        let fresh = switchedState(claudeDefault: "c2")
        let model = DeckPopoverModel(
            defaults: freshDefaults(),
            activator: activator,
            stateProvider: StubDeckStateProvider(state: fresh)
        )
        var verified: DeckState?
        model.onVerifiedState = { verified = $0 }

        let row = nonActiveClaudeRow(model)
        let task = Task { await model.activate(row) }
        while model.activatingAccountID == nil { await Task.yield() }

        // Mid-flight: badge already flipped against the stale state, one
        // ACTIVE per column, Codex column untouched.
        let midFlight = model.columns(for: fixtureState(), now: now)
        #expect(midFlight[0].rows.first { $0.id == "c2" }?.isActive == true)
        #expect(midFlight[0].rows.first { $0.id == "c1" }?.isActive == false)
        #expect(midFlight[0].rows.filter(\.isActive).count == 1)
        #expect(midFlight[1].rows.first { $0.id == "x1" }?.isActive == true)

        await gate.open()
        await task.value

        #expect(model.activatingAccountID == nil)
        #expect(model.activationError(for: "c2") == nil)
        #expect(verified?.accounts.first { $0.id == "c2" }?.isDefault == true)
        // Override cleared: rendering the pushed fresh state agrees on c2.
        let after = model.columns(for: fresh, now: now)
        #expect(after[0].rows.first { $0.id == "c2" }?.isActive == true)
        #expect(after[0].rows.filter(\.isActive).count == 1)
    }

    @Test func postFailureRevertsBadgeAndSurfacesInlineError() async {
        let activator = StubActivator(results: [
            .failure(DaemonClientError.daemonError(message: "account is disabled", status: 400)),
        ])
        let model = DeckPopoverModel(
            defaults: freshDefaults(),
            activator: activator,
            stateProvider: StubDeckStateProvider(state: fixtureState())
        )
        var verified: DeckState?
        model.onVerifiedState = { verified = $0 }

        await model.activate(nonActiveClaudeRow(model))

        let columns = model.columns(for: fixtureState(), now: now)
        #expect(columns[0].rows.first { $0.id == "c1" }?.isActive == true, "revert restores the previous badge")
        #expect(columns[0].rows.first { $0.id == "c2" }?.isActive == false)
        #expect(model.activationError(for: "c2")?.contains("account is disabled") == true)
        #expect(model.activatingAccountID == nil)
        #expect(verified == nil)
    }

    @Test func unconfirmedSwitchRevertsWithVerificationError() async {
        // POST "succeeds" but a fresh /api/state still reports c1 active.
        let activator = StubActivator(results: [.success(activatedAccount("c2"))])
        let model = DeckPopoverModel(
            defaults: freshDefaults(),
            activator: activator,
            stateProvider: StubDeckStateProvider(state: fixtureState())
        )
        var verified: DeckState?
        model.onVerifiedState = { verified = $0 }

        await model.activate(nonActiveClaudeRow(model))

        let columns = model.columns(for: fixtureState(), now: now)
        #expect(columns[0].rows.first { $0.id == "c1" }?.isActive == true)
        #expect(model.activationError(for: "c2")?.contains("not confirmed") == true)
        #expect(verified == nil)
    }

    @Test func retryAfterFailureClearsTheError() async {
        let activator = StubActivator(results: [
            .failure(DaemonClientError.httpStatus(500)),
            .success(activatedAccount("c2")),
        ])
        let model = DeckPopoverModel(
            defaults: freshDefaults(),
            activator: activator,
            stateProvider: StubDeckStateProvider(state: switchedState(claudeDefault: "c2"))
        )
        let row = nonActiveClaudeRow(model)
        await model.activate(row)
        #expect(model.activationError(for: "c2") != nil)
        await model.activate(row)
        #expect(model.activationError(for: "c2") == nil)
        #expect(activator.calls == ["c2", "c2"])
    }

    @Test func activatingTheActiveRowIsANoOp() async {
        let activator = StubActivator(results: [.success(activatedAccount("c1"))])
        let model = DeckPopoverModel(
            defaults: freshDefaults(),
            activator: activator,
            stateProvider: StubDeckStateProvider(state: fixtureState())
        )
        let active = model.columns(for: fixtureState(), now: now)[0].rows.first { $0.isActive }!
        await model.activate(active)
        #expect(activator.calls.isEmpty)
        #expect(model.activatingAccountID == nil)
    }

    @Test func withoutWiringActivateSurfacesAVisibleErrorInsteadOfSilence() async {
        // Issue #100: the unwired guard used to swallow the attempt with no
        // state change at all — a silent terminal state. Now it must record
        // visible trouble on the clicked account.
        let model = DeckPopoverModel(defaults: freshDefaults())
        #expect(!model.canActivate)
        await model.activate(nonActiveClaudeRow(model))
        #expect(model.activatingAccountID == nil)
        #expect(model.activationError(for: "c2")?.contains("isn't available") == true)
    }
}

// MARK: - Fresh install: no default account anywhere (issue #228)

/// Tim's fresh-install field state (v0.3.16, 2026-08-04): accounts added,
/// both providers `unlinked`, NO default ever set. Placeholder identities.
private func freshInstallState() -> DeckState {
    DeckState(
        accounts: [
            account("c1", provider: "claude", label: "Studio"),
            account("c2", provider: "claude", label: "Client"),
            account("x1", provider: "codex", label: "Personal"),
        ],
        activation: DeckActivation(
            claude: ProviderActivation(state: "unlinked"),
            codex: ProviderActivation(state: "unlinked")
        )
    )
}

/// The daemon state after `POST /activate` landed for the given account.
private func freshInstallSwitched(to id: String) -> DeckState {
    var state = freshInstallState()
    state.accounts = state.accounts.map { account in
        var account = account
        if account.id == id { account.isDefault = true }
        return account
    }
    state.activation = DeckActivation(
        claude: ProviderActivation(state: "effective"),
        codex: ProviderActivation(state: "unlinked")
    )
    return state
}

@Suite("Fresh-install activation (issue #228)")
@MainActor
struct FreshInstallActivationTests {
    private func freshDefaults() -> UserDefaults {
        ScratchDefaults.make("fresh-install-activation-tests")
    }

    private func claudeRow(_ model: DeckPopoverModel, id: String) -> DeckAccountRow {
        model.columns(for: freshInstallState(), now: now)[0].rows.first { $0.id == id }!
    }

    @Test func activatingFromNoDefaultUnlinkedRunsThePostAndVerifies() async {
        // The no-default path must gate NOTHING: the row is not active, so
        // the radio's activate must POST, verify, and push the fresh state.
        let activator = StubActivator(results: [
            .success(account("c2", provider: "claude", label: "Client", isDefault: true)),
        ])
        let model = DeckPopoverModel(
            defaults: freshDefaults(),
            activator: activator,
            stateProvider: StubDeckStateProvider(state: freshInstallSwitched(to: "c2"))
        )
        var verified: DeckState?
        model.onVerifiedState = { verified = $0 }

        let row = claudeRow(model, id: "c2")
        #expect(!row.isActive)
        #expect(row.activationState == .unlinked)
        await model.activate(row)

        #expect(activator.calls == ["c2"])
        #expect(model.activationError(for: "c2") == nil)
        #expect(model.activatingAccountID == nil)
        #expect(verified?.accounts.first { $0.id == "c2" }?.isDefault == true)
    }

    @Test func failedActivateFromNoDefaultRevertsToNoActiveRowAndSurfacesError() async {
        // Verify-or-revert on the fresh install: the previous state had NO
        // default, so a failed attempt must land back on "no row active" —
        // never a stuck optimistic ✓ — and the error must be visible.
        let activator = StubActivator(results: [
            .failure(DaemonClientError.daemonError(message: "profile locked", status: 409)),
        ])
        let model = DeckPopoverModel(
            defaults: freshDefaults(),
            activator: activator,
            stateProvider: StubDeckStateProvider(state: freshInstallState())
        )

        await model.activate(claudeRow(model, id: "c2"))

        let rows = model.columns(for: freshInstallState(), now: now)[0].rows
        #expect(rows.allSatisfy { !$0.isActive }, "revert restores the no-default state")
        #expect(model.activationError(for: "c2")?.contains("profile locked") == true)
    }

    @Test func unconfirmedActivateFromNoDefaultRevertsToo() async {
        // POST "succeeds" but the fresh state still reports no default —
        // the exact "daemon still has isDefault:false everywhere" field
        // observation. The flip must revert and say so.
        let activator = StubActivator(results: [
            .success(account("c2", provider: "claude", label: "Client", isDefault: true)),
        ])
        let model = DeckPopoverModel(
            defaults: freshDefaults(),
            activator: activator,
            stateProvider: StubDeckStateProvider(state: freshInstallState())
        )

        await model.activate(claudeRow(model, id: "c2"))

        let rows = model.columns(for: freshInstallState(), now: now)[0].rows
        #expect(rows.allSatisfy { !$0.isActive })
        #expect(model.activationError(for: "c2")?.contains("not confirmed") == true)
    }

    @Test func staleOptimisticKeysFlagsOverridesTheDaemonDisowns() {
        // Pure reconcile rule: an override whose target the state does not
        // report as default (or does not contain at all) is stale.
        let confirmed = freshInstallSwitched(to: "c2")
        #expect(DeckPopoverModel.staleOptimisticKeys(["claude": "c2"], state: confirmed).isEmpty)
        #expect(DeckPopoverModel.staleOptimisticKeys(["claude": "c2"], state: freshInstallState())
            == ["claude"])
        #expect(DeckPopoverModel.staleOptimisticKeys(["claude": "ghost"], state: confirmed)
            == ["claude"])
    }

    @Test func reconcileNeverDropsAMidFlightFlip() async {
        // A stale auto-refresh state landing DURING the flight is exactly
        // what the optimistic override exists to outrank — reconcile must
        // leave it alone until the flight settles.
        let gate = ActivationGate()
        let activator = StubActivator(
            results: [.success(account("c2", provider: "claude", label: "Client", isDefault: true))],
            gate: gate
        )
        let model = DeckPopoverModel(
            defaults: freshDefaults(),
            activator: activator,
            stateProvider: StubDeckStateProvider(state: freshInstallSwitched(to: "c2"))
        )

        let task = Task { await model.activate(claudeRow(model, id: "c2")) }
        while model.activatingAccountID == nil { await Task.yield() }

        model.reconcileActivation(with: freshInstallState())
        let midFlight = model.columns(for: freshInstallState(), now: now)[0].rows
        #expect(midFlight.first { $0.id == "c2" }?.isActive == true,
                "mid-flight reconcile keeps the optimistic flip")

        await gate.open()
        await task.value
        #expect(model.activationError(for: "c2") == nil)
    }
}

// MARK: - No silent activation outcomes (issue #100)

private struct FailingStateProvider: DeckStateProviding {
    func deckState() async throws -> DeckState {
        throw DaemonClientError.httpStatus(503)
    }
}

@Suite("No silent activation outcomes (issue #100)")
@MainActor
struct SilentActivationOutcomeTests {
    private func freshDefaults() -> UserDefaults {
        ScratchDefaults.make("silent-activation-tests")
    }

    private func claudeRow(_ model: DeckPopoverModel, id: String) -> DeckAccountRow {
        model.columns(for: fixtureState(), now: now)[0].rows.first { $0.id == id }!
    }

    /// Derive the roster sections the Settings pane would render, from the
    /// model's own accessors — the full path a failure must travel to become
    /// a visible banner.
    private func claudeBanner(_ model: DeckPopoverModel, state: DeckState) -> ProviderActivationBanner? {
        AccountsRoster.sections(
            state: state,
            guidanceForAccount: { model.blockedActivationGuidance(for: $0) },
            errorForAccount: { model.activationError(for: $0) },
            troubleForProvider: { model.activationTrouble(for: $0) },
            warningsForProvider: { model.postActivationWarnings(for: $0) }
        ).first { $0.provider == .claude }?.banner
    }

    @Test func daemonRefusalSurfacesOnTheRosterBanner() async {
        // The issue's named regression: daemon returns an error/refusal →
        // the roster section banner surfaces it on the clicked account.
        let guidance = "claude activation requires a one-time migration: "
            + "move the existing directory aside before activating."
        let activator = StubActivator(results: [
            .failure(DaemonClientError.daemonCodedError(
                message: guidance, code: "active-link-blocked", status: 409)),
        ])
        let model = DeckPopoverModel(
            defaults: freshDefaults(),
            activator: activator,
            stateProvider: StubDeckStateProvider(state: fixtureState())
        )

        await model.activate(claudeRow(model, id: "c2"))

        let banner = claudeBanner(model, state: fixtureState())
        // Issue #227: guidance leads verbatim; the appended sentence only
        // adds the click-level radio step.
        #expect(banner?.message.hasPrefix(guidance) == true, "daemon guidance renders verbatim")
        #expect(banner?.affectedAccountID == "c2")
        #expect(banner?.retryRunsActivation == true)
    }

    @Test func staleTroubleOnAnotherAccountNeverMasksANewFailure() async {
        // The issue #100 silence: a stale guidance record for one account
        // (label-sorted ahead) used to keep the single section banner's
        // pixels frozen while a NEW failure on another account landed
        // invisibly beside it. One trouble slot per provider fixes it:
        // the latest attempt's outcome always owns the banner.
        let guidance = "Move ~/.claude aside, then retry."
        let activator = StubActivator(results: [
            .failure(DaemonClientError.daemonCodedError(
                message: guidance, code: "active-link-blocked", status: 409)),
            .failure(DaemonClientError.daemonError(message: "account not found", status: 404)),
        ])
        let model = DeckPopoverModel(
            defaults: freshDefaults(),
            activator: activator,
            stateProvider: StubDeckStateProvider(state: fixtureState())
        )

        await model.activate(claudeRow(model, id: "c2"))
        #expect(model.blockedActivationGuidance(for: "c2") == guidance)

        await model.activate(claudeRow(model, id: "c3"))

        // The new failure owns the provider's single trouble slot…
        #expect(model.blockedActivationGuidance(for: "c2") == nil)
        #expect(model.activationError(for: "c3")?.contains("account not found") == true)
        // …and therefore the banner: the visible outcome is the NEW failure.
        let banner = claudeBanner(model, state: fixtureState())
        #expect(banner?.message.contains("account not found") == true)
        #expect(banner?.affectedAccountID == "c3")
    }

    @Test func clickDuringInFlightActivationRecordsVisibleTrouble() async {
        // The in-flight guard used to swallow the click silently. A stale
        // render racing an in-flight switch now records visible trouble.
        let gate = ActivationGate()
        let activator = StubActivator(
            results: [.success(account("c2", provider: "claude", label: "Client", isDefault: true))],
            gate: gate
        )
        let model = DeckPopoverModel(
            defaults: freshDefaults(),
            activator: activator,
            stateProvider: StubDeckStateProvider(state: switchedState(claudeDefault: "c2"))
        )

        let first = claudeRow(model, id: "c2")
        let task = Task { await model.activate(first) }
        while model.activatingAccountID == nil { await Task.yield() }

        await model.activate(claudeRow(model, id: "c3"))
        #expect(model.activationError(for: "c3")?.contains("still running") == true)

        await gate.open()
        await task.value
        #expect(model.activatingAccountID == nil)
        // CodeRabbit on #126: once the in-flight switch completes
        // successfully, the raced click's "still running" record would be a
        // STALE banner beside an already-flipped radio — the verified
        // success supersedes it.
        #expect(model.activationError(for: "c3") == nil)
        #expect(model.activationTrouble(for: .claude) == nil)
    }

    @Test func successfulResyncClearsStaleProviderTrouble() async {
        // CodeRabbit on #126: the stale-already-active resync used to push
        // fresh state while an older failure record kept rendering beside
        // it. The new attempt supersedes the provider's record up front.
        let activator = StubActivator(results: [
            .failure(DaemonClientError.httpStatus(500)),
        ])
        let model = DeckPopoverModel(
            defaults: freshDefaults(),
            activator: activator,
            stateProvider: StubDeckStateProvider(state: switchedState(claudeDefault: "c2"))
        )
        var verified: DeckState?
        model.onVerifiedState = { verified = $0 }

        await model.activate(claudeRow(model, id: "c2"))
        #expect(model.activationError(for: "c2") != nil)

        let staleActiveRow = DeckAccountRow(
            account: account("c1", provider: "claude", label: "Studio", isDefault: true),
            provider: .claude,
            windows: [],
            isActive: true,
            activationState: .effective
        )
        await model.activate(staleActiveRow)

        #expect(verified != nil, "the resync still pushes the fresh state")
        #expect(model.activationError(for: "c2") == nil)
        #expect(model.activationTrouble(for: .claude) == nil)
    }

    @Test func staleAlreadyActiveClickResyncsToDaemonTruth() async {
        // The already-active guard (reachable only from a stale render) used
        // to return with zero state change. Now it re-reads the daemon state
        // and pushes it, so the radio snaps to the truth.
        let activator = StubActivator(results: [])
        let fresh = switchedState(claudeDefault: "c2")
        let model = DeckPopoverModel(
            defaults: freshDefaults(),
            activator: activator,
            stateProvider: StubDeckStateProvider(state: fresh)
        )
        var verified: DeckState?
        model.onVerifiedState = { verified = $0 }

        let staleActiveRow = DeckAccountRow(
            account: account("c1", provider: "claude", label: "Studio", isDefault: true),
            provider: .claude,
            windows: [],
            isActive: true,
            activationState: .effective
        )
        await model.activate(staleActiveRow)

        #expect(activator.calls.isEmpty, "a resync never re-POSTs")
        #expect(verified?.accounts.first { $0.id == "c2" }?.isDefault == true)
        #expect(model.activationError(for: "c1") == nil)
    }

    @Test func staleAlreadyActiveClickWithFailingStateReadSurfacesError() async {
        let model = DeckPopoverModel(
            defaults: freshDefaults(),
            activator: StubActivator(results: []),
            stateProvider: FailingStateProvider()
        )
        let staleActiveRow = DeckAccountRow(
            account: account("c1", provider: "claude", label: "Studio", isDefault: true),
            provider: .claude,
            windows: [],
            isActive: true,
            activationState: .effective
        )
        await model.activate(staleActiveRow)
        #expect(model.activationError(for: "c1") != nil)
    }

    @Test func newAttemptOnTheSameProviderSupersedesTheOldTrouble() async {
        // Retry semantics kept from before, now provider-wide: the moment a
        // new attempt starts, the provider's stale record is gone, and a
        // SUCCESS leaves no trouble behind.
        let activator = StubActivator(results: [
            .failure(DaemonClientError.httpStatus(500)),
            .success(account("c3", provider: "claude", label: "Personal", isDefault: true)),
        ])
        let model = DeckPopoverModel(
            defaults: freshDefaults(),
            activator: activator,
            stateProvider: StubDeckStateProvider(state: switchedState(claudeDefault: "c3"))
        )

        await model.activate(claudeRow(model, id: "c2"))
        #expect(model.activationError(for: "c2") != nil)

        await model.activate(claudeRow(model, id: "c3"))
        #expect(model.activationError(for: "c2") == nil)
        #expect(model.activationError(for: "c3") == nil)
        #expect(model.activationTrouble(for: .claude) == nil)
        #expect(claudeBanner(model, state: switchedState(claudeDefault: "c3")) == nil)
    }
}

@Suite("Menu bar pin from the deck cards (subscription percentage picker)")
@MainActor
struct DeckMenuBarPinTests {
    private func freshDefaults() -> UserDefaults {
        ScratchDefaults.make("deck-pin-tests")
    }

    @Test func togglePinPinsThenUnpins() {
        let model = DeckPopoverModel(defaults: freshDefaults())
        var pushed: [String] = []
        model.onPinMenuBarAccount = { pushed.append($0) }

        model.toggleMenuBarPin(accountID: "acct-1")
        #expect(pushed == ["acct-1"])

        // The daemon-confirmed document lands via the settings apply…
        model.menuBarPinnedSetting = "acct-1"
        #expect(model.isMenuBarPinned("acct-1"))
        // …after which the same menu item unpins.
        model.toggleMenuBarPin(accountID: "acct-1")
        #expect(pushed == ["acct-1", ""])
    }

    @Test func toggleFollowActiveUsesTheSentinelAndNeverMatchesPlainPins() {
        let model = DeckPopoverModel(defaults: freshDefaults())
        var pushed: [String] = []
        model.onPinMenuBarAccount = { pushed.append($0) }

        model.toggleMenuBarFollowActive(provider: .claude)
        #expect(pushed == ["active:claude"])

        model.menuBarPinnedSetting = "active:claude"
        #expect(model.isMenuBarFollowingActive(provider: .claude))
        #expect(!model.isMenuBarFollowingActive(provider: .codex))
        // A follow-active pin is not any single card's pin.
        #expect(!model.isMenuBarPinned("acct-1"))

        model.toggleMenuBarFollowActive(provider: .claude)
        #expect(pushed == ["active:claude", ""])
    }

    @Test func adoptingAConfirmedSettingNeverFiresTheCallback() {
        let model = DeckPopoverModel(defaults: freshDefaults())
        var pushed: [String] = []
        model.onPinMenuBarAccount = { pushed.append($0) }
        model.menuBarPinnedSetting = "acct-9"
        #expect(pushed.isEmpty)
    }
}

// Issue #145 (Tim directive, live v0.3.3 — generalizes #143/#144): the
// "no reset data" placeholder is removed from ALL deck rows. A window with
// no real reset renders an empty middle slot; the #101 unanchored copy,
// rollover annotations, and provider-stated timestamps are preserved.
@Suite("No reset placeholder on any row (issue #145)")
struct NoResetPlaceholderTests {
    // Issue #247 narrowed this case: 100%-left windows with no resetsAt are
    // a FRESH WINDOW, and now say so (see NullResetFreshWindowTests). The
    // #145 rule still governs every window that isn't provably fresh — a
    // scope whose duration is unknowable can't be classified, so it keeps
    // the empty slot and the never-rendered internal fallback string.
    // Issue #621: an unknown scope at 100% left with no reset is hidden
    // outright now, so the subject here carries real usage to stay a row.
    @Test func unknownScopeWithoutResetShowsEmptySlot() {
        let state = DeckState(
            accounts: [account("c1", provider: "claude", label: "Studio")],
            usage: [snapshot("c1", scope: "mystery", remaining: 60, resetsIn: nil)]
        )
        let row = DeckBuilder.rows(state: state, now: now)[0]
        let window = row.windows[0]
        #expect(window.displayedResetText == nil, "\(window.scope) must render an empty slot")
        // The stored fallback string survives internally; it just never
        // reaches a row anymore.
        #expect(window.resetText == "no reset data")
        // Collapsed summary is the bare title — no "· no reset data" tail.
        #expect(row.worstSummary == row.worstWindow?.title)
        #expect(row.worstSummary?.contains("no reset data") == false)
    }

    // Issue #247, Tim's field case: a Claude account whose weekly window
    // has reset with no usage since reports 100% + null resetsAt on EVERY
    // scope. Blank slots read as "the account isn't being picked up"; the
    // card must state the fresh window instead.
    @Test func freshWindowAfterResetIsNamedOnEveryScope() {
        let state = DeckState(
            accounts: [account("c1", provider: "claude", label: "Studio")],
            usage: [
                snapshot("c1", scope: "5h", remaining: 100, resetsIn: nil),
                snapshot("c1", scope: "week:fable", remaining: 100, resetsIn: nil),
            ]
        )
        let row = DeckBuilder.rows(state: state, now: now)[0]
        for window in row.windows {
            #expect(window.displayedResetText?.hasSuffix("first use") == true,
                    "\(window.scope) must name the fresh window, not render blank")
        }
        // The collapsed card carries it too — that is the surface Tim read.
        #expect(row.worstSummary?.contains("first use") == true)
    }

    @Test func partiallyUsedWindowWithoutResetShowsLabelAndPercentCleanly() {
        // The issue's sanity case: partial usage, no reset data — label +
        // percent render cleanly, no placeholder, tooltip explanation intact.
        let state = DeckState(
            accounts: [account("c1", provider: "claude", label: "Studio")],
            usage: [snapshot("c1", scope: "5h", remaining: 40, resetsIn: nil)]
        )
        let window = DeckBuilder.rows(state: state, now: now)[0].windows[0]
        #expect(window.remainingText == "40% left")
        #expect(window.displayedResetText == nil)
        #expect(window.resetTooltip == "The provider didn't report a reset time for this window")
    }

    @Test func unanchoredWeeklyKeepsIssue101Copy() {
        // PRESERVED (#101): an unanchored weekly — zero usage, resetsAt
        // drifting at probe time + window length — keeps its honest copy.
        // That line is information, not placeholder.
        let state = DeckState(
            accounts: [account("c1", provider: "claude", label: "Studio")],
            usage: [
                UsageSnapshot(
                    accountId: "c1",
                    scope: "week",
                    remainingPercent: 100,
                    resetsAt: iso(7 * 86_400),
                    observedAt: iso(0)
                ),
            ]
        )
        let window = DeckBuilder.rows(state: state, now: now)[0].windows[0]
        #expect(window.anchor == .unanchored(windowDuration: 7 * 86_400))
        #expect(window.displayedResetText == "Starts on first use")
        #expect(window.resetTooltip.contains("Fresh window"))
    }

    @Test func unanchoredFiveHourKeepsIssue101Copy() {
        let state = DeckState(
            accounts: [account("c1", provider: "claude", label: "Studio")],
            usage: [
                UsageSnapshot(
                    accountId: "c1",
                    scope: "5h",
                    remainingPercent: 100,
                    resetsAt: iso(5 * 3600),
                    observedAt: iso(0)
                ),
            ]
        )
        let window = DeckBuilder.rows(state: state, now: now)[0].windows[0]
        #expect(window.anchor == .unanchored(windowDuration: 5 * 3600))
        #expect(window.displayedResetText == "Starts on first use")
    }

    @Test func recentlyRolledWindowKeepsTimestampAndRolloverAnnotation() {
        // PRESERVED (#101): a recently rolled window keeps BOTH its real
        // reset timestamp and the rollover annotation.
        let rolledAgo: TimeInterval = 30 * 60
        let state = DeckState(
            accounts: [account("c1", provider: "claude", label: "Studio")],
            usage: [
                UsageSnapshot(
                    accountId: "c1",
                    scope: "week",
                    remainingPercent: 100,
                    resetsAt: iso(7 * 86_400 - rolledAgo),
                    observedAt: iso(-2 * 3600)
                ),
            ]
        )
        let window = DeckBuilder.rows(state: state, now: now)[0].windows[0]
        guard case .recentlyRolled = window.anchor else {
            Issue.record("expected recentlyRolled, got \(window.anchor)")
            return
        }
        #expect(window.displayedResetText?.hasPrefix("Resets ") == true)
        #expect(window.rolloverText?.hasPrefix("Week reset at ") == true)
    }

    @Test func providerStatedTimestampsRenderAsAlways() {
        let state = DeckState(
            accounts: [account("c1", provider: "claude", label: "Studio")],
            usage: [
                snapshot("c1", scope: "5h", remaining: 72, resetsIn: 57 * 60),
                snapshot("c1", scope: "week", remaining: 63, resetsIn: 2 * 86_400),
            ]
        )
        let row = DeckBuilder.rows(state: state, now: now)[0]
        #expect(row.windows[0].displayedResetText == "Resets in 57 min")
        #expect(row.windows[1].displayedResetText == row.windows[1].resetText)
        // And the collapsed summary keeps its "title · reset" grammar.
        #expect(row.worstSummary?.contains(" · ") == true)
    }
}

// MARK: - Model-window headline preference (Tim directive 2026-08-02)

/// When ON, cards lead with the model-scoped weekly (the "Weekly · Fable"
/// class) instead of the lowest window; every derived value (sort keys,
/// summary) follows the binding window so the #43 "visible order matches
/// visible text" invariant holds. OFF by default; cards without a
/// measurable model-scoped window keep today's behavior either way.
@Suite("Model-window headline preference")
struct ModelWindowHeadlineTests {
    /// The exact annoyance behind the directive: a drained 5-hour burst
    /// steals the headline from a healthy model window.
    private func burstDrainedState() -> DeckState {
        DeckState(
            accounts: [account("c1", provider: "claude", label: "Studio", isDefault: true)],
            usage: [
                snapshot("c1", scope: "5h", remaining: 10, resetsIn: 40 * 60),
                snapshot("c1", scope: "week", remaining: 63, resetsIn: 2 * 86_400),
                snapshot("c1", scope: "Fable weekly", remaining: 49, resetsIn: 3 * 86_400),
            ]
        )
    }

    @Test func offByDefaultKeepsTheLowestWindow() {
        let row = DeckBuilder.rows(state: burstDrainedState(), now: now).first
        #expect(row?.leadWindow == .lowest)
        #expect(row?.worstWindow?.scope == "5h")
    }

    @Test func preferenceHeadlinesTheModelWindowAndSortKeysFollow() {
        let row = DeckBuilder.rows(state: burstDrainedState(), now: now, leadWindow: .modelWeekly).first
        #expect(row?.worstWindow?.scope == "Fable weekly")
        // Issue #43 invariant: the sort keys are the DISPLAYED window's.
        #expect(row?.lowestRemaining == 49)
        #expect(row?.displayedReset == DeckDateParsing.date(from: iso(3 * 86_400)))
        #expect(row?.worstSummary?.hasPrefix("Weekly · Fable") == true)
    }

    @Test func worstAmongSeveralModelWindowsWins() {
        let state = DeckState(
            accounts: [account("c1", provider: "claude", label: "Studio")],
            usage: [
                snapshot("c1", scope: "5h", remaining: 5),
                snapshot("c1", scope: "Fable weekly", remaining: 70, resetsIn: 86_400),
                snapshot("c1", scope: "week:opus", remaining: 41, resetsIn: 86_400),
            ]
        )
        let row = DeckBuilder.rows(state: state, now: now, leadWindow: .modelWeekly).first
        #expect(row?.worstWindow?.scope == "week:opus")
    }

    @Test func codexModelWindowNeverTakesTheHeadline() {
        // The 0.3.15 live regression, pinned: Codex reports its own
        // model-scoped weekly ("GPT-5.3-Codex-Spark weekly", a fresh window
        // at 100%) — with the preference ON it stole the headline from the
        // real weekly. The preference is Claude-only by directive.
        let state = DeckState(
            accounts: [account("x1", provider: "codex", label: "Workshop")],
            usage: [
                snapshot("x1", scope: "weekly", remaining: 60, resetsIn: 5 * 86_400),
                snapshot("x1", scope: "GPT-5.3-Codex-Spark weekly", remaining: 100, resetsIn: 7 * 86_400),
            ]
        )
        let row = DeckBuilder.rows(state: state, now: now, leadWindow: .modelWeekly).first
        #expect(row?.worstWindow?.scope == "weekly")
        #expect(row?.lowestRemaining == 60)
    }

    @Test func cardWithoutAModelWindowIsUnaffected() {
        // Codex shape (and any pre-model-scope Claude payload): the
        // preference can never hide the only data a card has.
        let state = DeckState(
            accounts: [account("x1", provider: "codex", label: "Workshop")],
            usage: [
                snapshot("x1", scope: "5h", remaining: 12, resetsIn: 60 * 60),
                snapshot("x1", scope: "week", remaining: 80, resetsIn: 86_400),
            ]
        )
        let row = DeckBuilder.rows(state: state, now: now, leadWindow: .modelWeekly).first
        #expect(row?.worstWindow?.scope == "5h")
    }

    @Test func modelWindowWithoutDataFallsBackToTheGeneralPool() {
        let state = DeckState(
            accounts: [account("c1", provider: "claude", label: "Studio")],
            usage: [
                snapshot("c1", scope: "5h", remaining: 33, resetsIn: 60 * 60),
                snapshot("c1", scope: "Fable weekly", remaining: nil),
            ]
        )
        let row = DeckBuilder.rows(state: state, now: now, leadWindow: .modelWeekly).first
        #expect(row?.worstWindow?.scope == "5h")
    }
}

// MARK: - Weekly-window header toggle (issue #254, Tim 2026-08-05)

/// The deck header's window toggle: ON binds Claude cards to the GENERAL
/// weekly window ("Weekly · all models"); OFF restores whatever the card
/// showed before, so with the model-window preference on the button is the
/// plain Fable ↔ Weekly switch Tim asked for. Claude only, never hides a
/// card's only data, and every derived value follows the binding window
/// (the #43 "visible order matches visible text" invariant).
@Suite("Weekly-window header toggle (issue #254)")
struct WeeklyWindowToggleTests {
    /// Tim's live deck shape: a Claude account whose Fable weekly is spent
    /// while its general weekly still has room — exactly the capacity the
    /// proxy's split routing reclaimed and the all-Fable deck hid.
    private func splitRoutingState() -> DeckState {
        DeckState(
            accounts: [
                account("c1", provider: "claude", label: "Insight", isDefault: true),
                account("x1", provider: "codex", label: "Codex One"),
            ],
            usage: [
                snapshot("c1", scope: "5h", remaining: 100, resetsIn: 3 * 3600),
                snapshot("c1", scope: "week", remaining: 43, resetsIn: 4 * 86_400),
                snapshot("c1", scope: "Fable weekly", remaining: 3, resetsIn: 2 * 86_400),
                // Codex reports a model-scoped weekly too (the 0.3.15 report):
                // the toggle must never touch it.
                snapshot("x1", scope: "week", remaining: 26, resetsIn: 3 * 86_400),
                snapshot("x1", scope: "GPT-Codex weekly", remaining: 90, resetsIn: 3 * 86_400),
            ]
        )
    }

    @Test func toggleOffLeavesTheModelWindowHeadline() {
        // The state Tim clicks FROM: model-window preference on, Fable shown.
        let row = DeckBuilder.rows(
            state: splitRoutingState(), now: now, leadWindow: .modelWeekly
        ).first { $0.account.id == "c1" }
        #expect(row?.prefersGeneralWeeklyHeadline == false)
        #expect(row?.worstWindow?.scope == "Fable weekly")
    }

    @Test func toggleOnHeadlinesTheGeneralWeeklyAndSortKeysFollow() {
        let row = DeckBuilder.rows(
            state: splitRoutingState(), now: now,
            leadWindow: .modelWeekly, preferGeneralWeeklyHeadline: true
        ).first { $0.account.id == "c1" }
        #expect(row?.worstWindow?.scope == "week")
        #expect(row?.worstSummary?.hasPrefix("Weekly · all models") == true)
        // Issue #43 invariant: sort keys are the DISPLAYED window's, so the
        // deck's order still matches the text on the cards.
        #expect(row?.lowestRemaining == 43)
        #expect(row?.displayedReset == DeckDateParsing.date(from: iso(4 * 86_400)))
    }

    @Test func toggleOnWinsOverAMuchLowerBurstWindow() {
        // The point of the toggle: it names a window, it is not a "worst"
        // search — a 2% five-hour window must not steal the headline back.
        let state = DeckState(
            accounts: [account("c1", provider: "claude", label: "Studio")],
            usage: [
                snapshot("c1", scope: "5h", remaining: 2, resetsIn: 30 * 60),
                snapshot("c1", scope: "week", remaining: 66, resetsIn: 5 * 86_400),
                snapshot("c1", scope: "Fable weekly", remaining: 34, resetsIn: 5 * 86_400),
            ]
        )
        let row = DeckBuilder.rows(state: state, now: now, preferGeneralWeeklyHeadline: true).first
        #expect(row?.worstWindow?.scope == "week")
    }

    @Test func codexCardsAreUntouched() {
        let row = DeckBuilder.rows(
            state: splitRoutingState(), now: now,
            leadWindow: .modelWeekly, preferGeneralWeeklyHeadline: true
        ).first { $0.account.id == "x1" }
        // Codex keeps its lowest-window headline regardless of either
        // preference — its "week" here is lowest, and it got there by the
        // ordinary rule, not by the Claude-only filter.
        #expect(row?.worstWindow?.scope == "week")
        #expect(row?.provider == .codex)
    }

    @Test func aCardWithNoGeneralWeeklyKeepsItsOnlyData() {
        // No view preference may hide the only data a card has.
        let state = DeckState(
            accounts: [account("c1", provider: "claude", label: "Studio")],
            usage: [
                snapshot("c1", scope: "5h", remaining: 44, resetsIn: 3600),
                snapshot("c1", scope: "Fable weekly", remaining: 12, resetsIn: 86_400),
            ]
        )
        let row = DeckBuilder.rows(state: state, now: now, preferGeneralWeeklyHeadline: true).first
        #expect(row?.worstWindow?.scope == "Fable weekly")
    }

    @Test func anUnmeasurableGeneralWeeklyFallsBackRatherThanBlanking() {
        // A percentless "week" row is not a headline: the toggle must fall
        // through to today's pick instead of binding to a blank window.
        let state = DeckState(
            accounts: [account("c1", provider: "claude", label: "Studio")],
            usage: [
                snapshot("c1", scope: "5h", remaining: 51, resetsIn: 3600),
                snapshot("c1", scope: "week", remaining: nil),
            ]
        )
        let row = DeckBuilder.rows(state: state, now: now, preferGeneralWeeklyHeadline: true).first
        #expect(row?.worstWindow?.scope == "5h")
    }
}

// MARK: - What changed since the last open (Tim directive 2026-08-02)

/// The popover-open diff behind the change glow: each open stores the
/// displayed (binding) window per account and reports which cards moved
/// since the PREVIOUS open. Same-scope only (a switched binding window is
/// fresh display, never a fake "drop"), whole-percent threshold (text that
/// cannot change cannot glow), spend/percentless rows never participate.
@Suite("Deck change tracker")
struct DeckChangeTrackerTests {
    private func freshDefaults(_ name: String) -> UserDefaults {
        ScratchDefaults.make(name)
    }

    private func rows(remaining: Double, scope: String = "week") -> [DeckAccountRow] {
        DeckBuilder.rows(
            state: DeckState(
                accounts: [account("c1", provider: "claude", label: "Studio")],
                usage: [snapshot("c1", scope: scope, remaining: remaining, resetsIn: 86_400)]
            ),
            now: now
        )
    }

    @Test func firstOpenHasNothingToCompareAgainst() {
        let tracker = DeckChangeTracker(defaults: freshDefaults("first-open"))
        #expect(tracker.capture(rows: rows(remaining: 63)).isEmpty)
    }

    @Test func movedHeadlineReportsOldAndNew() {
        let tracker = DeckChangeTracker(defaults: freshDefaults("moved"))
        _ = tracker.capture(rows: rows(remaining: 63))
        let changes = tracker.capture(rows: rows(remaining: 49))
        #expect(changes["c1"] == DeckUsageChange(scope: "week", previousRemaining: 63, currentRemaining: 49))
    }

    @Test func unchangedHeadlineStaysQuiet() {
        let tracker = DeckChangeTracker(defaults: freshDefaults("unchanged"))
        _ = tracker.capture(rows: rows(remaining: 63))
        #expect(tracker.capture(rows: rows(remaining: 63)).isEmpty)
    }

    @Test func subPointDriftThatCannotChangeTheTextCannotGlow() {
        let tracker = DeckChangeTracker(defaults: freshDefaults("drift"))
        _ = tracker.capture(rows: rows(remaining: 49.3))
        #expect(tracker.capture(rows: rows(remaining: 49.4)).isEmpty)
    }

    @Test func switchedBindingWindowIsFreshDisplayNotAChange() {
        let tracker = DeckChangeTracker(defaults: freshDefaults("scope-switch"))
        _ = tracker.capture(rows: rows(remaining: 90, scope: "5h"))
        // e.g. the model-window preference toggled between opens: the number
        // moved 90 → 49 but across windows — no misleading animation.
        let changes = tracker.capture(rows: rows(remaining: 49, scope: "Fable weekly"))
        #expect(changes.isEmpty)
        // The NEW window is the baseline from here on.
        #expect(tracker.capture(rows: rows(remaining: 40, scope: "Fable weekly"))["c1"]?.previousRemaining == 49)
    }

    @Test func vanishedAccountLosesItsBaseline() {
        let tracker = DeckChangeTracker(defaults: freshDefaults("vanished"))
        _ = tracker.capture(rows: rows(remaining: 63))
        _ = tracker.capture(rows: [])
        // Re-appearing later compares against nothing — no stale-baseline glow.
        #expect(tracker.capture(rows: rows(remaining: 20)).isEmpty)
    }
}

@Suite("Proxy weight badge")
struct ProxyWeightPresentationTests {
    private func row(weight: Int? = nil) -> DeckAccountRow {
        DeckAccountRow(
            account: DeckAccount(id: "a1", provider: "codex", label: "Studio", proxyWeight: weight),
            provider: .codex, windows: [], isActive: false
        )
    }

    @Test func theBadgeShowsTheWeightAndZeroIsAValue() {
        #expect(row(weight: 5).proxyWeightPresentation?.weight == 5)
        // Weight 0 means "the proxy parked the whole account" (#220).
        #expect(row(weight: 0).proxyWeightPresentation?.weight == 0)
        #expect(row().proxyWeightPresentation == nil)
    }

    @Test func theRowLabelSpeaksTheWeightBecauseItSuppressesTheBadge() {
        // CodeRabbit (PR #273): the row's explicit parent label suppresses
        // the badge's own element (#65/#113 pattern) — folding the weight in
        // here is the only way VoiceOver ever hears it.
        #expect(row(weight: 8).accessibilityLabel(showsIdentity: false).contains("proxy routing weight 8"))
        #expect(!row().accessibilityLabel(showsIdentity: false).contains("weight"))
    }
}

// MARK: - Lead-window picker (issue #746, Tim 2026-10-08)

/// Which window a Claude card leads with: a deck-wide choice (Settings →
/// General) plus a per-card override (the card's context menu). Replaces
/// the 2026-08-02 model-window switch. Precedence: header toggle (#254)
/// → per-card override → deck setting → lowest; a chosen class the card
/// doesn't report falls back to the lowest window; Codex is untouched.
@Suite("Lead-window picker (issue #746)")
struct LeadWindowPickerTests {
    /// Tim's live shape on 2026-10-08: Fable untouched, the all-models
    /// weekly (where Opus 5.5 draws from) nearly spent, 5-hour mid-way.
    private func opusHeavyState() -> DeckState {
        DeckState(
            accounts: [
                account("c1", provider: "claude", label: "LoanMeld", isDefault: true),
                account("c2", provider: "claude", label: "Click AI"),
                account("x1", provider: "codex", label: "Workshop"),
            ],
            usage: [
                snapshot("c1", scope: "5h", remaining: 80, resetsIn: 2 * 3600),
                snapshot("c1", scope: "week", remaining: 21, resetsIn: 37 * 3600),
                snapshot("c1", scope: "Fable weekly", remaining: 100, resetsIn: 37 * 3600),
                snapshot("c2", scope: "5h", remaining: 71, resetsIn: 3 * 3600),
                snapshot("c2", scope: "week", remaining: 85, resetsIn: 5 * 3600),
                snapshot("c2", scope: "Fable weekly", remaining: 97, resetsIn: 5 * 3600),
                snapshot("x1", scope: "5h", remaining: 90, resetsIn: 3600),
                snapshot("x1", scope: "week", remaining: 60, resetsIn: 3 * 86_400),
            ]
        )
    }

    private func row(_ id: String, _ rows: [DeckAccountRow]) -> DeckAccountRow? {
        rows.first { $0.account.id == id }
    }

    @Test func eachChoiceBindsItsWindowClass() {
        let state = opusHeavyState()
        let lowest = row("c1", DeckBuilder.rows(state: state, now: now, leadWindow: .lowest))
        #expect(lowest?.worstWindow?.scope == "week")
        let fiveHour = row("c1", DeckBuilder.rows(state: state, now: now, leadWindow: .fiveHour))
        #expect(fiveHour?.worstWindow?.scope == "5h")
        #expect(fiveHour?.lowestRemaining == 80, "sort keys follow the displayed window (#43)")
        let weekly = row("c1", DeckBuilder.rows(state: state, now: now, leadWindow: .generalWeekly))
        #expect(weekly?.worstWindow?.scope == "week")
        let model = row("c1", DeckBuilder.rows(state: state, now: now, leadWindow: .modelWeekly))
        #expect(model?.worstWindow?.scope == "Fable weekly")
        #expect(model?.worstSummary?.hasPrefix("Weekly · Fable") == true)
    }

    @Test func perCardOverrideBeatsTheDeckSetting() {
        let rows = DeckBuilder.rows(
            state: opusHeavyState(), now: now,
            leadWindow: .generalWeekly, leadWindowOverrides: ["c2": .fiveHour]
        )
        #expect(row("c1", rows)?.worstWindow?.scope == "week")
        #expect(row("c2", rows)?.worstWindow?.scope == "5h")
        #expect(row("c2", rows)?.leadWindow == .fiveHour)
    }

    @Test func headerToggleBeatsBothTheOverrideAndTheDeckSetting() {
        let rows = DeckBuilder.rows(
            state: opusHeavyState(), now: now,
            leadWindow: .fiveHour, leadWindowOverrides: ["c2": .modelWeekly],
            preferGeneralWeeklyHeadline: true
        )
        #expect(row("c1", rows)?.worstWindow?.scope == "week")
        #expect(row("c2", rows)?.worstWindow?.scope == "week")
    }

    @Test func aChosenClassTheCardDoesNotReportFallsBackToLowest() {
        let state = DeckState(
            accounts: [account("c1", provider: "claude", label: "Studio")],
            usage: [
                snapshot("c1", scope: "5h", remaining: 33, resetsIn: 3600),
                snapshot("c1", scope: "week", remaining: 80, resetsIn: 86_400),
            ]
        )
        let noModel = DeckBuilder.rows(state: state, now: now, leadWindow: .modelWeekly).first
        #expect(noModel?.worstWindow?.scope == "5h")
        let onlyWeek = DeckState(
            accounts: state.accounts,
            usage: [snapshot("c1", scope: "week", remaining: 80, resetsIn: 86_400)]
        )
        let noBurst = DeckBuilder.rows(state: onlyWeek, now: now, leadWindow: .fiveHour).first
        #expect(noBurst?.worstWindow?.scope == "week")
    }

    @Test func codexCardsIgnoreTheDeckSettingAndOverridesAlike() {
        let rows = DeckBuilder.rows(
            state: opusHeavyState(), now: now,
            leadWindow: .fiveHour, leadWindowOverrides: ["x1": .fiveHour]
        )
        #expect(row("x1", rows)?.worstWindow?.scope == "week", "Codex keeps its lowest window")
    }
}

/// The picker's app-local state: persistence, the one-time migration from
/// the pre-#746 switch, and the model folding overrides into its rows.
@MainActor
@Suite("Lead-window picker persistence (issue #746)")
struct LeadWindowPickerPersistenceTests {
    private func defaults() -> UserDefaults { ScratchDefaults.make("issue746-tests") }

    @Test func absentKeysReadLowestWithNoOverrides() {
        let model = DeckPopoverModel(defaults: defaults())
        #expect(model.leadWindow == .lowest)
        #expect(model.leadWindowOverrides.isEmpty)
    }

    @Test func choiceAndOverridesPersistAcrossInstances() {
        let defaults = defaults()
        let model = DeckPopoverModel(defaults: defaults)
        model.leadWindow = .generalWeekly
        model.setLeadWindowOverride(.fiveHour, for: "c2")
        let reloaded = DeckPopoverModel(defaults: defaults)
        #expect(reloaded.leadWindow == .generalWeekly)
        #expect(reloaded.leadWindowOverride(for: "c2") == .fiveHour)
        reloaded.setLeadWindowOverride(nil, for: "c2")
        #expect(DeckPopoverModel(defaults: defaults).leadWindowOverrides.isEmpty)
    }

    /// TRIPWIRE #746: an install that had "Lead with the model window" on
    /// keeps leading with it until the user picks — then the new choice
    /// wins even though the old key is still on disk.
    @Test func oldModelWindowSwitchMigratesOnce() {
        let defaults = defaults()
        defaults.set(true, forKey: "modeldeck.popover.preferModelWindow")
        let migrated = DeckPopoverModel(defaults: defaults)
        #expect(migrated.leadWindow == .modelWeekly)
        #expect(!migrated.healthUsesGeneralWeekly, "the Fable health basis rides along until the user picks")
        migrated.leadWindow = .lowest
        #expect(DeckPopoverModel(defaults: defaults).leadWindow == .lowest)
    }

    @Test func theModelFoldsOverridesIntoItsRows() {
        let model = DeckPopoverModel(defaults: defaults())
        model.leadWindow = .generalWeekly
        model.setLeadWindowOverride(.fiveHour, for: "c2")
        let state = DeckState(
            accounts: [
                account("c1", provider: "claude", label: "LoanMeld", isDefault: true),
                account("c2", provider: "claude", label: "Click AI"),
            ],
            usage: [
                snapshot("c1", scope: "5h", remaining: 80, resetsIn: 2 * 3600),
                snapshot("c1", scope: "week", remaining: 21, resetsIn: 37 * 3600),
                snapshot("c2", scope: "5h", remaining: 71, resetsIn: 3 * 3600),
                snapshot("c2", scope: "week", remaining: 85, resetsIn: 5 * 3600),
            ]
        )
        let claude = model.columns(for: state, now: now).first { $0.provider == .claude }
        let byID = Dictionary(uniqueKeysWithValues: (claude?.rows ?? []).map { ($0.account.id, $0) })
        #expect(byID["c1"]?.worstWindow?.scope == "week")
        #expect(byID["c2"]?.worstWindow?.scope == "5h")
    }
}
