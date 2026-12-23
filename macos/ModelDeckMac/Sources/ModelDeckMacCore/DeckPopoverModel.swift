import Foundation
import Observation

// Phase 4 — the two-column deck popover's view model layer.
// Design authority: design/mac-app-spec.md ("Popover layout", "Row behavior",
// "Sorting", "Bar colors") and design/mockups/modeldeck-mac-app-mockups.html §02.
// Everything here is pure derivation over `DeckState` so it is directly unit
// testable; the SwiftUI views in the app target stay thin.

/// The providers the deck knows how to column-ize.
///
/// Decision 0035 added Grok as the third. It differs from the other two in
/// one way that matters here: its column is shown only when Grok accounts
/// actually exist (see `DeckBuilder.columns`), so a deck with no Grok costs
/// exactly the same space it always did.
///
/// Issue #873 added Google, for the usage page's Google AI card only: no
/// account of its own, so its column shows only while that card is there.
public enum DeckProvider: String, CaseIterable, Equatable, Sendable {
    case claude
    case codex
    case google
    case grok

    /// Lenient mapping from the daemon's `provider` strings.
    public static func from(_ raw: String) -> DeckProvider? {
        switch raw.lowercased() {
        case "claude", "anthropic": return .claude
        case "codex", "openai": return .codex
        case "google": return .google
        case "grok", "xai": return .grok
        default: return nil
        }
    }

    /// Column header title.
    public var displayName: String {
        switch self {
        case .claude: return "Claude"
        case .codex: return "Codex"
        case .google: return "Google"
        case .grok: return "Grok"
        }
    }

    /// Providers the add-account flow can actually walk someone through.
    /// Claude and Codex get an owner-only profile home plus a hand-off to the
    /// provider's sign-in. Grok has neither (the grok CLI owns `~/.grok` and
    /// its own auth, decision 0035), so issue #560 gave it the honest
    /// alternative: point ModelDeck at the grok home that already exists,
    /// read-only. Same picker, different second half.
    public static let addableCases: [DeckProvider] = [.claude, .codex, .grok]

    /// Whether this provider's column carries an Availability Health chip.
    ///
    /// The verdict is tier-aware and forward-simulated over a fixed 168-hour
    /// cycle. Grok satisfies neither premise yet: there is no calibrated tier
    /// ladder for its plans (every account weighs 1 and says "unknown"), and
    /// monthly-billed accounts are excluded from the simulation outright
    /// because a 7-day forecast cannot read a monthly window. A chip built on
    /// those foundations would be a guess wearing a colored dot, so the Grok
    /// header carries none — matching the signed-off 0035 mockup.
    public var hasAvailabilityHealth: Bool {
        switch self {
        case .claude, .codex: return true
        case .google, .grok: return false
        }
    }
}

/// Popover layout. Two-column is the locked default; single-column is the
/// Settings-selectable alternate driven by the same view model.
///
/// `twoColumn` names the MODE, not a count: how many columns the deck
/// actually renders is data — see `DeckLayoutMetrics`.
public enum DeckLayout: String, Equatable, Sendable {
    case twoColumn = "two-column"
    case singleColumn = "single-column"

    /// The name both Layout menus show. Not "Two columns": the deck has one
    /// column per provider, three once a Google card is there.
    public var menuLabel: String {
        switch self {
        case .twoColumn: return "Column per provider"
        case .singleColumn: return "Single column"
        }
    }
}

/// How wide the deck has to be to hold what it is showing.
///
/// Issue #30 fixed the width at 640 for the two-column deck: at the standard
/// roster (7 accounts, longest label ~"Side Project") nothing may truncate,
/// with meter rows carrying "Weekly · all models" left and
/// "Resets Wed 5:59 PM" right on every card. That width was a CONSTANT, so
/// when decision 0035 made the column count variable, a third column would
/// have squeezed all three into the two-column width and broken exactly the
/// rule #30 established.
///
/// The width is therefore a function of the column count: 300 pt of card per
/// column plus 40 pt of chrome. Two columns reproduce #30's 640 exactly, and
/// three give the 940 of the signed-off 0035 mockup — so a fourth provider
/// widens the deck instead of re-squeezing it.
public enum DeckLayoutMetrics {
    /// Card width one column is guaranteed; the #30 no-truncation budget.
    public static let columnWidth: CGFloat = 300
    /// Padding and inter-column spacing outside the cards themselves.
    public static let columnChrome: CGFloat = 40
    /// Single-column mode is one stacked list, not a column grid.
    public static let singleColumnWidth: CGFloat = 420

    /// Deck width for `count` side-by-side provider columns.
    public static func columnLayoutWidth(columnCount count: Int) -> CGFloat {
        CGFloat(max(1, count)) * columnWidth + columnChrome
    }

    /// The width the deck should use for a layout mode and a rendered column
    /// count. The single-column mode ignores the count by construction.
    public static func deckWidth(layout: DeckLayout, columnCount: Int) -> CGFloat {
        layout == .singleColumn ? singleColumnWidth : columnLayoutWidth(columnCount: columnCount)
    }
}

/// Issue #270 — how much desktop shows through the deck.
///
/// There was no transparency control before this: the deck inherited
/// SwiftUI's default `MenuBarExtra(.window)` material and nothing else, so
/// "turn it down" had nothing to turn. Each case is the opacity of a
/// window-background fill composited BEHIND the content and IN FRONT of that
/// system material — `clear` is therefore byte-identical to the pre-#270
/// look, and `solid` is a genuinely opaque panel.
///
/// Tim, 2026-08-06: *"a little too transparent … cut down some, maybe half of
/// what it's currently at."* `frosted` is that half, and is the default.
/// Discrete steps rather than a slider because this lives in the gear menu,
/// where a continuous control is unusable.
/// `Hashable` is stated explicitly rather than left to synthesis: the gear
/// menu's `ForEach(DeckGlass.allCases, id: \.self)` depends on it, and a case
/// gaining an associated value later would otherwise break that at a distance
/// (CodeRabbit, PR #271).
public enum DeckGlass: String, Equatable, Hashable, Sendable, CaseIterable {
    case clear
    case light
    case frosted
    case solid

    /// The default: half the desktop show-through of the pre-#270 deck.
    public static let `default` = DeckGlass.frosted

    /// Opacity of the fill drawn behind the deck's content.
    public var fillOpacity: Double {
        switch self {
        case .clear: return 0
        case .light: return 0.25
        case .frosted: return 0.5
        case .solid: return 1
        }
    }

    /// Menu title. Deliberately describes the RESULT, not the number.
    public var title: String {
        switch self {
        case .clear: return "Clear"
        case .light: return "Light"
        case .frosted: return "Frosted"
        case .solid: return "Solid"
        }
    }
}

/// Sort order applied per column in two-column mode and to the interleaved
/// list in single-column mode. Next reset is the locked default.
///
/// Issue #30 adds Provider: groups accounts by provider (Claude first,
/// Codex second, unknown providers last) even in single-column mode; within
/// a group rows keep the next-reset order. It is a popover-local view mode —
/// the daemon's settings schema only accepts next-reset/lowest-remaining, so
/// Provider persists via UserDefaults and never syncs.
public enum DeckSortOrder: String, Equatable, Sendable, CaseIterable {
    case nextReset = "next-reset"
    case lowestRemaining = "lowest-remaining"
    case provider = "provider"

    public var displayName: String {
        switch self {
        case .nextReset: return "Reset"
        case .lowestRemaining: return "Lowest"
        case .provider: return "Provider"
        }
    }

    /// SF Symbol for the popover's compact icon-segment sort control
    /// (issue #30 item 10): a clock for time-to-reset, a percent for lowest
    /// remaining, a grid for grouped-by-provider. `displayName` stays the
    /// accessibility label and tooltip text.
    public var iconName: String {
        switch self {
        case .nextReset: return "clock"
        case .lowestRemaining: return "percent"
        case .provider: return "square.grid.2x2"
        }
    }

    /// Issue #178: human words for what a direction means IN THIS MODE —
    /// tooltip and accessibility value for the active segment's direction
    /// indicator. Pinned by tests: VoiceOver users hear exactly these.
    public func directionDescription(_ direction: DeckSortDirection) -> String {
        switch (self, direction) {
        case (.nextReset, .ascending): return "soonest reset first"
        case (.nextReset, .descending): return "latest reset first"
        case (.lowestRemaining, .ascending): return "lowest remaining first"
        case (.lowestRemaining, .descending): return "most remaining first"
        case (.provider, .ascending): return "soonest reset first within each provider"
        case (.provider, .descending): return "latest reset first within each provider"
        }
    }
}

/// Issue #178 (Tim): direction of the active sort mode. Every mode's default
/// is `.ascending` — byte-identical to the pre-#178 order (next reset:
/// soonest first; lowest remaining: the worry-sort lowest-%-first; provider:
/// grouped, soonest reset first within a group). Clicking the ALREADY-active
/// segment flips the direction for THAT mode only; Tim's "most appealing
/// account on top" is % sort descending — one extra click, never the default.
///
/// Direction is display-order only (menu-bar %, notifications, and
/// /api/capacity never consult it) and popover-local like the Provider mode:
/// the daemon settings schema carries no direction field, so it persists via
/// UserDefaults per mode and never syncs.
public enum DeckSortDirection: String, Equatable, Sendable, CaseIterable {
    case ascending
    case descending

    public var flipped: DeckSortDirection {
        self == .ascending ? .descending : .ascending
    }
}

/// Health of a usage window on the locked "% left" thresholds:
/// blue when healthy, yellow-gold below warning, red at critical.
public enum UsageSeverity: Equatable, Sendable {
    case healthy
    case warning
    case critical
    case unknown

    public static func severity(remainingPercent: Double?, thresholds: UsageThresholds) -> UsageSeverity {
        guard let remaining = remainingPercent else { return .unknown }
        if remaining <= thresholds.criticalPercent { return .critical }
        if remaining <= thresholds.warningPercent { return .warning }
        return .healthy
    }
}

/// Issue #746 (Tim, 2026-10-08): which window a Claude card's collapsed
/// line leads with. Replaces the 2026-08-02 "lead with the model window"
/// switch: Opus 5.5 draws from the all-models weekly and Anthropic reports
/// no Opus-specific window, so "show me what I actually use" needs a choice
/// of window class, not a Fable switch. One value for the deck (Settings →
/// General) plus an optional per-card override (the card's context menu).
/// Keyed on the window CLASS, never a model name, so a provider-side rename
/// never strands a choice. `.lowest` is the original rule: the lowest %
/// left, reset-soonest tie-break.
public enum DeckLeadWindow: String, Equatable, Hashable, Sendable, CaseIterable {
    case lowest
    case fiveHour = "5h"
    case generalWeekly = "weekly"
    case modelWeekly = "model"

    /// The window class to bind, or nil for the lowest-window rule.
    public var pinWindow: MenuBarPinResolver.PinWindow? {
        switch self {
        case .lowest: return nil
        case .fiveHour: return .fiveHour
        case .generalWeekly: return .generalWeekly
        case .modelWeekly: return .modelWeekly
        }
    }

    /// Plain-words name for Settings, where no card supplies a title.
    public var title: String {
        switch self {
        case .lowest: return "Lowest window"
        case .fiveHour: return "5-hour limit"
        case .generalWeekly: return "Weekly · all models"
        case .modelWeekly: return "Model weekly (e.g. Fable)"
        }
    }
}

/// One rate-limit window inside an account row (5-hour / weekly / model-scoped).
public struct DeckWindow: Equatable, Identifiable, Sendable {
    public var scope: String
    public var title: String
    public var remainingPercent: Double?
    public var resetsAt: Date?
    public var resetText: String
    public var severity: UsageSeverity
    public var stale: Bool
    /// Issue #101: how this window's reset presents — `.anchored` (normal
    /// timestamp), `.unanchored` (no usage this period; the provider's
    /// resetsAt is a drifting placeholder, so `resetText` carries the
    /// "Starts on first use" copy instead), or `.recentlyRolled`
    /// (annotated via `rolloverText`). See WindowPresentation.swift for
    /// the detection heuristics.
    public var anchor: WindowAnchor
    /// Issue #101: the small "Week reset just now / at 10:19 AM" line for a
    /// recently rolled window, nil otherwise.
    public var rolloverText: String?
    /// Issue #139: "$245.63 of $500.00" for a spend row whose snapshot
    /// carries payload-stated amounts AND currency (never assumed). When
    /// present it replaces the bare percent as the row's value — matching
    /// Claude Code's own extra-usage presentation — while the meter keeps
    /// showing the utilization fraction.
    public var spendText: String?
    /// Issue #175: non-nil when this window's stored `resetsAt` has
    /// provably passed since the snapshot was observed (idle rollforward).
    /// The notice replaces the reset slot's text and SUPPRESSES the stored
    /// percent/meter — a % from a window that has since closed must not
    /// render as if current, and a fresh % is never fabricated. Pure
    /// render-time derivation; the stored snapshot fields are untouched.
    public var idleRollforward: IdleRollforward.Notice?
    /// Issue #771: when the provider reported this reading — the "This week"
    /// graph ends its line on it, so the dot matches the card's number.
    public var observedAt: Date?

    public var id: String { scope }

    /// Issue #101: hover tooltip for the reset text. Anchored windows keep
    /// the absolute-timestamp backstop (issue #67); unanchored windows
    /// explain the fresh-window state instead of surfacing the placeholder
    /// timestamp the copy just declined to show.
    public var resetTooltip: String {
        // Issue #175: the rollforward tooltip explains the closed window —
        // the stored absolute timestamp would present a past instant as if
        // it were still the upcoming reset.
        if let idleRollforward { return idleRollforward.tooltip }
        if case .unanchored(let duration) = anchor {
            // #247: the null form (no resetsAt reported) gets its own
            // trailing clause — "reports a placeholder" would be false.
            return WindowPresentation.unanchoredTooltip(
                windowDuration: duration,
                reportsPlaceholder: resetsAt != nil
            )
        }
        return DeckBuilder.absoluteResetText(for: resetsAt)
            ?? "The provider didn't report a reset time for this window"
    }

    /// Issue #28: spend renders as a tertiary row — last, muted, never the
    /// headline — and hides entirely when it carries no meaningful data.
    public var isSpend: Bool { UsageScope.isSpend(scope) }

    /// Bars fill with **usage** while the number reads **% left** (mockup §02).
    /// Issue #175: an idle-rolled window's meter reads empty — the stored
    /// fill describes a window that has since closed.
    public var usedFraction: Double {
        guard idleRollforward == nil else { return 0 }
        guard let remaining = remainingPercent else { return 0 }
        return min(max((100 - remaining) / 100, 0), 1)
    }

    /// The one whole-percentage derivation used by both rendered text and
    /// visibility decisions. Swift's default rule rounds an exact half away
    /// from zero, so 4.5 becomes the displayed/filterable 5 percentage points.
    public static func roundedRemainingPercentagePoints(_ remainingPercent: Double) -> Int {
        Int(remainingPercent.rounded())
    }

    private var roundedRemainingPercentagePoints: Int? {
        guard idleRollforward == nil, let remainingPercent else { return nil }
        return Self.roundedRemainingPercentagePoints(remainingPercent)
    }

    /// The percentage value the deck actually renders. Keeping the rounded
    /// number here — beside `remainingText` — gives visual filters the same
    /// value a person reads (for example raw 4.6 renders and compares as 5).
    /// Dollar-headlined spend and idle-rollforward windows render no percent,
    /// so their displayed percentage is unknown.
    public var displayedRemainingPercent: Double? {
        guard spendText == nil, let points = roundedRemainingPercentagePoints else { return nil }
        return Double(points)
    }

    /// "72% left" — the locked number convention, both providers.
    /// Issue #175: nil once the window has provably closed since its
    /// observation — the stale % must not render as if current, and a
    /// derived % is NEVER fabricated (limits are per-account; our idleness
    /// signal is per-machine-profile).
    public var remainingText: String? {
        roundedRemainingPercentagePoints.map { "\($0)% left" }
    }

    /// Issue #145 (generalizing #143/#144): what the row's reset slot
    /// actually renders — nil means the slot stays empty. The "no reset
    /// data" placeholder is gone from EVERY row kind: when a window carries
    /// no real reset (nil `resetsAt` on an anchored or recently-rolled
    /// window — rate-limit and spend alike), absence reads better than
    /// noise, and the hover tooltip keeps the fuller explanation
    /// (`resetTooltip` explains the missing report). Preserved as
    /// information, not placeholder: the #101 unanchored copy
    /// ("Starts on first use") — keyed on the anchor, not the date,
    /// because an unanchored window deliberately IGNORES its drifting
    /// `resetsAt` — and any real reset timestamp, which renders as always.
    /// Issue #247 narrows #145's empty slot: a FULL window with a null
    /// `resetsAt` now classifies unanchored (fresh window) and shows the
    /// #101 copy; only partial-usage/unknown windows still render empty.
    public var displayedResetText: String? {
        // Issue #175: the rollforward fact replaces the reset text — the
        // stored `resetsAt` is in the past, so "resetting now" (or a past
        // timestamp) would be dishonest. One line, same slot (#145).
        if let idleRollforward { return idleRollforward.text }
        if case .unanchored = anchor { return resetText }
        return resetsAt == nil ? nil : resetText
    }

    /// Issue #139: what the expanded row's value slot shows — the
    /// payload-stated "$X.XX of $Y.YY" on spend rows that carry amounts,
    /// the locked "% left" everywhere else (including spend rows whose
    /// payload stated no amounts or no currency: unchanged presentation).
    public var valueText: String? {
        spendText ?? remainingText
    }

    public init(
        scope: String,
        title: String,
        remainingPercent: Double?,
        resetsAt: Date?,
        resetText: String,
        severity: UsageSeverity,
        stale: Bool,
        anchor: WindowAnchor = .anchored,
        rolloverText: String? = nil,
        spendText: String? = nil,
        idleRollforward: IdleRollforward.Notice? = nil,
        observedAt: Date? = nil
    ) {
        self.scope = scope
        self.title = title
        self.remainingPercent = remainingPercent
        self.resetsAt = resetsAt
        self.resetText = resetText
        self.severity = severity
        self.stale = stale
        self.anchor = anchor
        self.rolloverText = rolloverText
        self.spendText = spendText
        self.idleRollforward = idleRollforward
        self.observedAt = observedAt
    }
}

/// One account row in the deck. Collapsed it shows the worst window's bar,
/// % left, and next reset; expanded it lists every window.
public struct DeckAccountRow: Equatable, Identifiable, Sendable {
    public var account: DeckAccount
    public var proxy: DeckProxyStatus?
    public var provider: DeckProvider?
    public var windows: [DeckWindow]
    /// Whether this is the provider's DB-default account (the account the
    /// daemon INTENDS new sessions to use — spec amendment 2026-07-19
    /// replaced the ACTIVE badge, and the Activate control lives in
    /// Settings → Accounts). Whether that intent is physically in effect is
    /// `activationState` (issue #55).
    public var isActive: Bool
    /// The provider's verified physical activation state (issue #55).
    /// `.unknown` when the daemon didn't report it (pre-#56) — the marker
    /// then renders the full checkmark exactly as before.
    public var activationState: ProviderActivationState
    /// Issue #89: the newest provider observation across ALL of this
    /// account's usage snapshots (computed by `DeckBuilder.rows` before any
    /// window filtering). Feeds the per-card staleness marker; nil when no
    /// snapshot carries a parseable `observedAt`.
    public var newestObservedAt: Date?
    /// Issue #836: the newest reading this card took from the usage page,
    /// with the page's name for where it came from ("Linux · T3").
    public var hubReading: HubReading?
    public struct HubReading: Equatable, Sendable {
        public var observedAt: Date
        public var source: String?
        public init(observedAt: Date, source: String?) {
            self.observedAt = observedAt
            self.source = source
        }
    }
    /// Issue #746 (Tim, 2026-10-08; supersedes the 2026-08-02 model-window
    /// switch): the window class this card's collapsed line leads with —
    /// the deck-wide choice, or the card's own override when one is set.
    /// `.lowest` is the original rule. Keyed to a window CLASS, never a
    /// model name, so a provider-side rename never strands it. A row that
    /// doesn't report the chosen class keeps the lowest-window pick (no
    /// preference can hide the only data a card has), and every derived
    /// value — sort keys, summary, meter — follows the binding window,
    /// preserving the #43 "visible order matches visible text" invariant.
    public var leadWindow: DeckLeadWindow
    /// Issue #254 (Tim, 2026-08-05): the deck header's window toggle — when
    /// ON, Claude cards bind to the GENERAL weekly window ("Weekly · all
    /// models") instead of whatever they would otherwise headline. It
    /// OVERRIDES `leadWindow` (deck-wide and per-card alike) rather than
    /// competing with it, so the header button reads as the plain
    /// two-position switch Tim asked for while a fresh install's default
    /// headline is untouched.
    ///
    /// Motivation: the proxy's Fable/non-Fable split routing keeps accounts
    /// serving Sonnet/Opus on their general weekly quota after their Fable
    /// weekly is spent — capacity the all-Fable deck rendered invisible.
    /// Same guard rails as the model-window preference: Claude only, and a
    /// row with no measurable general weekly keeps today's pick, because no
    /// view preference may hide the only data a card has.
    public var prefersGeneralWeeklyHeadline: Bool

    public var id: String { account.id }

    /// Issue #272: the ⑂ badge's per-view value. The proxy holds ONE weight
    /// per account, but since the two-tier split policy that number can be
    /// general-pace duty for an account benched from Fable via
    /// `excluded-models` — true for Sonnet/Opus routing, false for Fable.
    /// The Fable view therefore shows the EFFECTIVE weight, 0, with the
    /// live weight preserved for the tooltip's fuller truth; the Weekly
    /// view (and Codex, which has no Fable concept) shows the weight as-is.
    ///
    /// Issue #287 (supersedes #272's toggle keying): "Fable view" is
    /// decided by the window the row actually DISPLAYS, not the #254
    /// toggle position. The toggle stood in for the displayed window until
    /// the fallback path bit: Weekly focus with no measurable general
    /// weekly keeps the Fable window on screen (`worstWindow`'s
    /// no-preference-may-hide-data guard), and the toggle-keyed badge then
    /// rendered the live weight beside a Fable number — overstating
    /// routing for a benched account, exactly what #272's accuracy
    /// invariant forbids. The general-weekly window is the only window a
    /// benched account's live weight truthfully describes; any other
    /// displayed window (Fable weekly, 5-hour burst, spend fallback, or no
    /// window at all) tells the Fable-side story: effective weight 0.
    public struct ProxyWeightPresentation: Equatable, Sendable {
        /// The number the badge renders.
        public var weight: Int
        /// True when this is a Fable-view rendering of a benched account —
        /// the badge shows 0 and the tooltip explains the split.
        public var benchedForFable: Bool
        /// The live routing weight (what `weight` hides while benched).
        public var liveWeight: Int
        /// Issue #279: true when a real pool exists on this machine and the
        /// daemon says this account is NOT in it (`proxyPool: "absent"`).
        /// The badge then renders the branch glyph with no number and the
        /// "Not in the proxy pool" tooltip — quiet ambient context; the
        /// join action lives in Settings → Accounts, never on the deck.
        public var absentFromPool: Bool

        public init(
            weight: Int,
            benchedForFable: Bool,
            liveWeight: Int,
            absentFromPool: Bool = false
        ) {
            self.weight = weight
            self.benchedForFable = benchedForFable
            self.liveWeight = liveWeight
            self.absentFromPool = absentFromPool
        }
    }

    public var proxyWeightPresentation: ProxyWeightPresentation? {
        if let live = account.proxyWeight {
            // Issue #287: key on the binding window, so the badge and the
            // number beside it can never tell different stories — including
            // when the #254 toggle is ON but the row fell back to the Fable
            // window. A row with no binding window at all is NOT displaying
            // general weekly, so a benched account stays benched there too
            // (understatement is recoverable via the tooltip; overstatement
            // is the #287 bug).
            let displaysGeneralWeekly = worstWindow
                .map { DeckBuilder.windowRank(scope: $0.scope) == 1 } ?? false
            let benched = provider == .claude
                && !displaysGeneralWeekly
                && account.proxyFableExcluded == true
            return ProxyWeightPresentation(
                weight: benched ? 0 : live,
                benchedForFable: benched,
                liveWeight: live
            )
        }
        // Issue #279: a machine WITH a pool renders the absent state; a
        // machine without one (no proxyPool key at all) renders nothing —
        // the #149/#174 discipline, unchanged. Membership without a weight
        // yet (fresh join, rebalance pending) also renders nothing: the
        // number arrives within one rebalance tick.
        if account.proxyPool?.lowercased() == "absent" {
            return ProxyWeightPresentation(
                weight: 0, benchedForFable: false, liveWeight: 0, absentFromPool: true
            )
        }
        return nil
    }

    /// Issue #89: this card's staleness marker, or nil while its data is
    /// fresh. Pure derivation so the threshold math is unit-testable; the
    /// view calls this with the app's effective auto-refresh interval.
    /// Issue #98: suppressed while the keychain recovery notice is up — one
    /// notice per card, and the actionable one wins over the bare age line
    /// (the denial is WHY the data is aging).
    /// Issue #114: likewise suppressed while the sign-in recovery notice is
    /// up — one notice per card, and "Sign in needed" explains the aging
    /// data better than the age itself.
    /// Issue #149 (Tim directive): the calm idle tone suppresses it the
    /// same way — the split changes wording/tone/color on the ONE notice
    /// line, never the card's footprint or notice count.
    public func staleness(now: Date, autoRefreshInterval: TimeInterval) -> DeckFreshness.CardStaleness? {
        guard keychainRecovery == nil, signInRecovery == nil,
              !DeckFreshness.usesRemotePool(for: account, proxy: proxy) else { return nil }
        return DeckFreshness.cardStaleness(
            newestObservedAt: newestObservedAt,
            lastRefreshError: account.lastRefreshError,
            now: now,
            autoRefreshInterval: autoRefreshInterval
        )
    }

    /// Issue #98: non-nil when macOS denied the daemon's read of this
    /// account's existing Keychain credentials (dismissed prompt). The card
    /// renders it as an actionable warning line — "ModelDeck needs Keychain
    /// access" with the Refresh + Always Allow coaching in the tooltip —
    /// instead of silently stale-looking data.
    public var keychainRecovery: DeckFreshness.KeychainAccessRecovery? {
        DeckFreshness.keychainRecovery(for: account)
    }

    /// The pool hub, rather than a local sign-in, explains these accounts (#832).
    public func remotePoolNotice(now: Date) -> (text: String, isWarning: Bool)? {
        guard DeckFreshness.usesRemotePool(for: account, proxy: proxy) else { return nil }
        let host = proxy?.hub.flatMap { ProxyRoleCopy.hubPage($0.url)?.host }
        let location = host.map { " on \($0)" } ?? " on another machine"
        if let hub = proxy?.hub {
            let freshness = ProxyRoleCopy.hubFreshness(hub, now: now)
            if freshness == ProxyRoleCopy.hubNotAnswering {
                return ("Pool hub\(location) is not answering", true)
            }
            if freshness == ProxyRoleCopy.hubNoFreshData {
                return ("Pool hub\(location) has no fresh data", true)
            }
        }
        // #836: numbers from the usage page say how old they are and where
        // the page got them, as the page itself does.
        if let hubReading {
            let age = DeckFreshness.ageText(observedAt: hubReading.observedAt, now: now)
            return (["Read \(age)", hubReading.source].compactMap { $0 }.joined(separator: " · "), false)
        }
        return ("Uses the pool\(location)", false)
    }

    /// Issue #114: non-nil when the daemon reported `signin-required` — the
    /// stored sign-in is missing or expired (for Claude, the structural fate
    /// of every non-active account under CLI ≥ 2.1.216). The card renders an
    /// actionable "Sign in needed" line instead of a bare stale age.
    /// Mutually exclusive with `keychainRecovery` (single-valued authState).
    /// Issue #149: carries `tone` — `.idle` (reason "expired": calm
    /// idle-decay copy, neutral styling) vs `.signedOut` (reason "missing"
    /// or an old daemon: today's alarm verbatim). Same slot, same #118
    /// one-click path either way.
    public var signInRecovery: DeckFreshness.SignInRecovery? {
        DeckFreshness.signInRecovery(for: account, proxy: proxy)
    }

    /// Issue #264: the clocked variant the deck card renders — upgrades the
    /// `.idle` tone to `.liveIdle` while this account's newest observation
    /// is fresh by the same 2×-interval rule as `staleness(now:...)` (a
    /// running session's statusline captures are server-truth; the card
    /// must not claim the data is paused). Nil-ness matches the clock-free
    /// `signInRecovery` exactly, so warning-slot reconciliation
    /// (`liveWarningIDs`) and the notice-suppression logic never disagree
    /// with what the card shows.
    public func signInRecovery(
        now: Date,
        autoRefreshInterval: TimeInterval
    ) -> DeckFreshness.SignInRecovery? {
        DeckFreshness.signInRecovery(
            for: account,
            newestObservedAt: newestObservedAt,
            now: now,
            autoRefreshInterval: autoRefreshInterval,
            proxy: proxy
        )
    }

    /// How this row's active marker renders when `isActive`: the full
    /// checkmark only when activation is physically effective (or
    /// unreported); a hollow warning-tinted marker with an honest caption
    /// otherwise. Issue #131: deck cards no longer render this marker — the
    /// deck checkmark now means "shown in menu bar" (see
    /// `MenuBarSourceResolver`) — but the derivation stays because
    /// Settings → Accounts renders the same indicator semantics beside the
    /// activation radio.
    public var activeIndicator: ActiveIndicator {
        ActiveIndicator.indicator(for: activationState)
    }

    /// The window with the lowest % left — what the collapsed line shows.
    ///
    /// Issue #28: spend is excluded from the headline pick (card headline,
    /// Lowest sort key, worst summary). Only when every non-spend window is
    /// absent does the headline fall back to whatever exists.
    ///
    /// Issue #53 tie-break: among windows tied at the worst remainingPercent,
    /// prefer one that carries a real upcoming reset (soonest first) — the
    /// collapsed headline must never say "no reset data" while a sibling at
    /// the same percent shows a reset time. Only when NO tied window has a
    /// reset does the pick fall back to display order (5-hour first).
    public var worstWindow: DeckWindow? {
        Self.leadWindow(
            in: windows, provider: provider, leadWindow: leadWindow,
            prefersGeneralWeeklyHeadline: prefersGeneralWeeklyHeadline
        )
    }

    /// The `worstWindow` rule over any window list, so a read-only page
    /// card (issue #868) leads with the same line an account card would.
    public static func leadWindow(
        in windows: [DeckWindow],
        provider: DeckProvider?,
        leadWindow: DeckLeadWindow,
        prefersGeneralWeeklyHeadline: Bool
    ) -> DeckWindow? {
        let measurable = windows.filter { $0.remainingPercent != nil }
        let rateLimits = measurable.filter { !$0.isSpend }
        var eligible = rateLimits.isEmpty ? measurable : rateLimits
        // Claude cards ONLY (Tim's 0.3.15 report): Codex also reports a
        // model-scoped weekly ("GPT-…-Codex weekly"), and the preference
        // grabbing it replaced the real weekly headline with a fresh-window
        // 100%. The directive was always about the Claude quota; Codex
        // keeps its lowest-window headline regardless of the setting.
        // Issue #254: the header toggle wins when it's on — it is the more
        // immediate, explicitly-clicked control. Issue #746: otherwise the
        // chosen window class binds (a per-card override is already folded
        // into `leadWindow`), and `.lowest` leaves the search alone.
        if prefersGeneralWeeklyHeadline, provider == .claude {
            let generalWeekly = eligible.filter { DeckBuilder.windowRank(scope: $0.scope) == 1 }
            if !generalWeekly.isEmpty { eligible = generalWeekly }
        } else if provider == .claude, let chosen = leadWindow.pinWindow {
            let matching = eligible.filter { chosen.matches(scope: $0.scope) }
            if !matching.isEmpty { eligible = matching }
        }
        guard let worst = eligible.compactMap(\.remainingPercent).min() else {
            // Issue #139 (CodeRabbit, PR #142): an amount-only spend row —
            // the daemon stated dollars but no percent — is still a live
            // budget. Without this fallback the collapsed card renders no
            // headline at all and the dollars are unreachable until expand.
            // Percent-bearing windows always win above; this is last resort.
            return windows.first { $0.spendText != nil }
        }
        let tied = eligible.filter { $0.remainingPercent == worst }
        let withReset = tied
            .compactMap { window in window.resetsAt.map { (window, $0) } }
            .min { $0.1 < $1.1 }?.0
        return withReset ?? tied.first
    }

    /// Issue #33 amendment (2026-07-20): the top-right headline "% left"
    /// renders ONLY while the card is collapsed — it summarizes the worst
    /// meter you can't see. Expanded cards list every window with its own
    /// percent, so the headline hides (no duplicated number); it returns on
    /// collapse. Both layouts share this rule.
    public func headlineWindow(isExpanded: Bool) -> DeckWindow? {
        isExpanded ? nil : worstWindow
    }

    /// The Reset sort key (issue #43): the DISPLAYED binding (worst)
    /// window's stored reset, never a sibling window's. An unanchored window
    /// can retain a provider placeholder for stable ordering while rendering
    /// relative fresh-window copy; `renewalCriterionReset` excludes that
    /// placeholder from filtering. Nil when the binding carries no date.
    public var displayedReset: Date? {
        worstWindow?.resetsAt
    }

    /// The displayed binding's real absolute reset, when the deck actually
    /// has one it can judge for By remaining's renewal criterion. An
    /// unanchored fresh window may carry a drifting provider placeholder,
    /// so that presentation remains unknown. Every anchored stored reset is
    /// known even when an idle-rollforward notice replaces its display copy:
    /// observation metadata must never change the `[now, now + horizon]`
    /// verdict for the same absolute timestamp.
    public var renewalCriterionReset: Date? {
        guard let window = worstWindow else { return nil }
        if case .unanchored = window.anchor { return nil }
        return window.resetsAt
    }

    /// The percentage the collapsed deck card actually displays. This must
    /// stay a projection of `worstWindow`: that binding already incorporates
    /// the model-window/general-weekly preferences and the no-data fallback,
    /// so presentation rules can never quietly judge a sibling window the
    /// user cannot see (#317's shared-derivation discipline).
    public var displayedRemainingPercent: Double? {
        worstWindow?.displayedRemainingPercent
    }

    /// Lowest % left across windows — the "lowest remaining" sort key. It
    /// keeps the binding window's raw precision so rows with the same rounded
    /// headline still sort deterministically.
    public var lowestRemaining: Double? {
        worstWindow?.remainingPercent
    }

    /// Collapsed-line detail beside the % left, e.g. "Weekly · Fable · Wed 6:00 PM".
    /// Issue #145 (generalizing #143): when the binding window suppresses
    /// its reset slot (no real reset to show, any window kind), the summary
    /// is the bare title — no vestigial "· no reset data".
    public var worstSummary: String? {
        guard let worst = worstWindow else { return nil }
        guard let reset = worst.displayedResetText else { return worst.title }
        return "\(worst.title) · \(reset)"
    }

    /// VoiceOver label for the whole card button. The card's Button carries
    /// an EXPLICIT accessibility label, which suppresses the child marker
    /// views' own labels — so every state the row's markers show must be
    /// spoken here (issue #73's opted-in email, issue #65's duplicate-token
    /// warning, and issue #131's menu-bar-source checkmark). Pure derivation
    /// so it is directly unit testable; the view calls this verbatim.
    ///
    /// Issue #131: the label speaks what the card SHOWS — since deck cards
    /// no longer render an activation marker, the old ", active" / pending
    /// speech is gone (that state lives in Settings → Accounts); the single
    /// checkmark's "shown in menu bar" meaning is spoken instead.
    public func accessibilityLabel(
        showsIdentity: Bool,
        isMenuBarSource: Bool = false
    ) -> String {
        let identity = showsIdentity
            ? (account.identity.flatMap { $0.isEmpty ? nil : ", \($0)" } ?? "")
            : ""
        var label = "\(account.label)\(identity)"
        if isMenuBarSource {
            label += ", shown in menu bar"
        }
        if account.hasDuplicateToken {
            label += ", \(DuplicateTokenMarker.accessibilityLabel)"
        }
        // Issue #272 (CodeRabbit, PR #273): this explicit parent label
        // suppresses the badge's own element (the #65/#113 pattern), so the
        // weight must be folded in here or VoiceOver never hears it — and
        // the benched wording must stay distinct from plain routing weight.
        if let weight = proxyWeightPresentation {
            // Issue #279: the absent state must be SPOKEN here too — same
            // suppression trap as the weight itself.
            if weight.absentFromPool {
                label += ", not in the proxy pool"
            } else {
                label += weight.benchedForFable
                    ? ", benched for Fable routing, weight \(weight.liveWeight) for other models"
                    : ", proxy routing weight \(weight.weight)"
            }
        }
        return label
    }

    public init(
        account: DeckAccount,
        provider: DeckProvider?,
        windows: [DeckWindow],
        isActive: Bool,
        activationState: ProviderActivationState = .unknown,
        newestObservedAt: Date? = nil,
        leadWindow: DeckLeadWindow = .lowest,
        prefersGeneralWeeklyHeadline: Bool = false,
        proxy: DeckProxyStatus? = nil,
        hubReading: HubReading? = nil
    ) {
        self.proxy = proxy
        self.hubReading = hubReading
        self.account = account
        self.provider = provider
        self.windows = windows
        self.isActive = isActive
        self.activationState = activationState
        self.newestObservedAt = newestObservedAt
        self.leadWindow = leadWindow
        self.prefersGeneralWeeklyHeadline = prefersGeneralWeeklyHeadline
    }
}

/// One provider column in two-column mode.
public struct DeckColumn: Equatable, Identifiable, Sendable {
    public var provider: DeckProvider
    public var rows: [DeckAccountRow]
    /// Issue #315 (generalized by #319): how many of this column's accounts
    /// the hide/show system is currently hiding, whatever the mode. Purely
    /// presentational bookkeeping so the header count can keep telling the
    /// truth about the ROSTER ("7 subscriptions" over 4 visible rows is the
    /// deliberate, minimal hint that the filter is on — Tim's suggestion on
    /// the issue; no banner).
    public var hiddenAccountCount: Int

    public var id: String { provider.rawValue }
    public var title: String { provider.displayName }
    /// Issue #458 (Tim's design amendment): the header line reads
    /// "7 subscriptions · 341% left", so this half says SUBSCRIPTIONS. Issue
    /// #459 then swept the rest of the app's user-facing copy to match.
    public var subscriptionCountText: String {
        // Issue #315: counts ALL of the provider's deck accounts, hidden
        // ones included — hiding is visual, and the count not shrinking is
        // the quiet cue that rows are filtered, not gone.
        let total = rows.count + hiddenAccountCount
        // Issue #871: "0 subscriptions" over a page card would contradict it.
        if total == 0, !pageCards.isEmpty { return "" }
        return total == 1 ? "1 subscription" : "\(total) subscriptions"
    }

    /// The line a column with no visible account shows, or nil when its page
    /// cards fill it (issue #871).
    public var emptyText: String? {
        guard rows.isEmpty else { return nil }
        // Issue #319: an all-hidden column says so instead of the
        // misleading "No subscriptions" (the count above still states the
        // roster total). The footer eye and Settings stay reachable,
        // so this state never strands anyone.
        if hiddenAccountCount > 0 { return "All subscriptions hidden" }
        return pageCards.isEmpty ? "No subscriptions" : nil
    }

    /// Issue #868: usage-page cards this Mac has no account for, listed
    /// read-only under the provider's own cards. Not counted as subscriptions.
    public var pageCards: [DeckPageCardRow]

    public init(provider: DeckProvider, rows: [DeckAccountRow], hiddenAccountCount: Int = 0, pageCards: [DeckPageCardRow] = []) {
        self.provider = provider
        self.rows = rows
        self.hiddenAccountCount = hiddenAccountCount
        self.pageCards = pageCards
    }
}

/// Issue #868: one read-only usage-page card: its name, tier, windows,
/// and the line saying where and when the page read it.
public struct DeckPageCardRow: Equatable, Identifiable, Sendable {
    public var id: String
    public var label: String
    public var team: Bool
    /// The muted word after the name: "Team", or the card's plan (#871).
    public var tier: String?
    public var provider: DeckProvider?
    public var windows: [DeckWindow]
    /// The line the collapsed card shows, picked like an account card's.
    public var lead: DeckWindow?
    public var sourceText: String
    /// Shown only with "Show subscription emails" on, like an account card's.
    public var email: String?
    /// Why the page could not take a newer reading (#873), or nil.
    public var problem: String?

    public init(
        id: String, label: String, team: Bool, tier: String? = nil, provider: DeckProvider? = nil,
        windows: [DeckWindow], lead: DeckWindow? = nil, sourceText: String, email: String? = nil, problem: String? = nil
    ) {
        self.id = id
        self.label = label
        self.team = team
        self.tier = tier ?? (team ? "Team" : nil)
        self.provider = provider
        self.windows = windows
        self.lead = lead ?? windows.first
        self.sourceText = sourceText
        self.email = email
        self.problem = problem
    }

    /// The deck row for a daemon page card, or nil when it has neither a
    /// window nor a problem to tell.
    public static func make(
        _ card: DeckPageCard,
        thresholds: UsageThresholds,
        now: Date,
        leadWindow: DeckLeadWindow = .lowest,
        prefersGeneralWeeklyHeadline: Bool = false
    ) -> DeckPageCardRow? {
        let provider = DeckProvider.from(card.provider)
        let windows = card.usage
            .map { DeckBuilder.window(from: $0, thresholds: thresholds, now: now) }
            .filter { !DeckBuilder.isMeaninglessWindow($0) }
            .sorted { lhs, rhs in
                let l = DeckBuilder.windowRank(scope: lhs.scope)
                let r = DeckBuilder.windowRank(scope: rhs.scope)
                if l != r { return l < r }
                return lhs.scope.localizedCaseInsensitiveCompare(rhs.scope) == .orderedAscending
            }
        guard !windows.isEmpty || card.problem != nil else { return nil }
        let lead = DeckAccountRow.leadWindow(
            in: windows, provider: provider, leadWindow: leadWindow,
            prefersGeneralWeeklyHeadline: prefersGeneralWeeklyHeadline
        )
        let newest = card.usage.compactMap { snapshot in
            DeckDateParsing.date(from: snapshot.observedAt).map { (at: $0, source: snapshot.hubSource) }
        }.max { $0.at < $1.at }
        let read = newest.map { "Read \(DeckFreshness.ageText(observedAt: $0.at, now: now))" }
        // A card whose account is known reads like an account card.
        let parts: [String?] = [read, newest?.source, card.email == nil ? "from the usage page" : nil]
        let sourceText = parts.compactMap { $0 }.joined(separator: " · ")
        return DeckPageCardRow(
            id: card.id, label: card.label, team: card.team == true, tier: card.team == true ? nil : card.plan, provider: provider,
            windows: windows, lead: lead, sourceText: sourceText, email: card.email, problem: card.problem
        )
    }
}

// MARK: - What changed since the last open (Tim directive 2026-08-02)

/// One card's headline movement between two popover opens: the displayed
/// (binding) window's remaining % then and now. Only produced for the SAME
/// scope — a card whose binding window switched (say 5-hour → Fable weekly
/// via the headline preference) shows fresh numbers with no animation, never
/// a misleading cross-window "drop".
public struct DeckUsageChange: Equatable, Sendable {
    public var scope: String
    public var previousRemaining: Double
    public var currentRemaining: Double

    public init(scope: String, previousRemaining: Double, currentRemaining: Double) {
        self.scope = scope
        self.previousRemaining = previousRemaining
        self.currentRemaining = currentRemaining
    }

    /// The raw value a card may seed its decorative headline roll with.
    /// If old and new round to different displayed percentages, start at the
    /// committed value: the filter has already judged that value, so showing
    /// the stale integer even briefly would make the card contradict its own
    /// visibility. Same-rounded raw drift may start at the prior value because
    /// both endpoints render the identical integer.
    public var headlineAnimationStartRemaining: Double {
        let previousPoints = DeckWindow.roundedRemainingPercentagePoints(previousRemaining)
        let currentPoints = DeckWindow.roundedRemainingPercentagePoints(currentRemaining)
        return previousPoints == currentPoints ? previousRemaining : currentRemaining
    }

    /// Resolves the actual animated headline text against the window's live,
    /// committed display value. Animation state is eligible only for the same
    /// scope and only when it rounds to the committed percentage; otherwise
    /// the live text wins. This is the final backstop against stale delayed
    /// state, binding-window switches, and percentless/spend headlines.
    public func headlineText(
        animationRemaining: Double?,
        displayedWindow: DeckWindow,
        liveText: String
    ) -> String {
        guard let animationRemaining,
              scope == displayedWindow.scope,
              let committed = displayedWindow.displayedRemainingPercent
        else { return liveText }
        let animationPoints = DeckWindow.roundedRemainingPercentagePoints(animationRemaining)
        guard Double(animationPoints) == committed else { return liveText }
        return "\(animationPoints)% left"
    }
}

/// Persists each account's displayed headline at every popover open and
/// answers "what moved since I last looked" — the cards that changed glow
/// briefly. The view may roll only display-equivalent raw endpoints; a new
/// rounded integer starts at the committed value so the headline cannot
/// contradict a visibility decision made from that same integer.
/// App-local UserDefaults (the #73 pattern); one snapshot per open, so a
/// mid-open refresh simply glows on the NEXT open. Whole-percent threshold:
/// the headline renders integers, so sub-point drift that cannot change the
/// text cannot glow either.
public final class DeckChangeTracker {
    static let defaultsKey = "modeldeck.popover.lastSeenHeadlines"
    private struct Seen: Codable {
        var scope: String
        var remaining: Double
    }

    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    /// Diffs the rows' binding windows against the previous open's snapshot,
    /// stores the current snapshot, and returns the changes by account id.
    public func capture(rows: [DeckAccountRow]) -> [String: DeckUsageChange] {
        let previous = load()
        var next: [String: Seen] = [:]
        var changes: [String: DeckUsageChange] = [:]
        for row in rows {
            guard let worst = row.worstWindow, let remaining = worst.remainingPercent else { continue }
            next[row.id] = Seen(scope: worst.scope, remaining: remaining)
            guard let prior = previous[row.id], prior.scope == worst.scope else { continue }
            if DeckWindow.roundedRemainingPercentagePoints(prior.remaining)
                != DeckWindow.roundedRemainingPercentagePoints(remaining) {
                changes[row.id] = DeckUsageChange(
                    scope: worst.scope,
                    previousRemaining: prior.remaining,
                    currentRemaining: remaining
                )
            }
        }
        save(next)
        return changes
    }

    private func load() -> [String: Seen] {
        guard let data = defaults.data(forKey: Self.defaultsKey) else { return [:] }
        return (try? JSONDecoder().decode([String: Seen].self, from: data)) ?? [:]
    }

    private func save(_ snapshot: [String: Seen]) {
        if let data = try? JSONEncoder().encode(snapshot) {
            defaults.set(data, forKey: Self.defaultsKey)
        }
    }
}

/// Pure builders turning daemon `DeckState` into deck rows/columns.
public enum DeckBuilder {
    /// Counts `rows` builds in the current task. Tests bind it to prove one
    /// render builds once, whichever path a reader takes (issue #752).
    @TaskLocal static var buildCounter: BuildCounter?

    final class BuildCounter: @unchecked Sendable {
        var count = 0
        var pageCards = 0
    }

    /// All rows for enabled accounts, unsorted.
    public static func rows(
        state: DeckState,
        thresholds: UsageThresholds = .default,
        now: Date = Date(),
        leadWindow: DeckLeadWindow = .lowest,
        leadWindowOverrides: [String: DeckLeadWindow] = [:],
        preferGeneralWeeklyHeadline: Bool = false
    ) -> [DeckAccountRow] {
        buildCounter?.count += 1
        let usageByAccount = Dictionary(grouping: state.usage, by: \.accountId)
        return state.accounts
            .filter(\.enabled)
            .map { account in
                let snapshots = usageByAccount[account.id] ?? []
                let windows = snapshots
                    .map { window(from: $0, thresholds: thresholds, now: now) }
                    .filter { !isMeaninglessWindow($0) }
                    .filter { !isUnusedCodexModelWindow($0, provider: DeckProvider.from(account.provider)) }
                    .sorted { lhs, rhs in
                        let l = windowRank(scope: lhs.scope)
                        let r = windowRank(scope: rhs.scope)
                        if l != r { return l < r }
                        return lhs.scope.localizedCaseInsensitiveCompare(rhs.scope) == .orderedAscending
                    }
                let provider = DeckProvider.from(account.provider)
                return DeckAccountRow(
                    account: account,
                    provider: provider,
                    windows: windows,
                    isActive: account.isDefault,
                    activationState: provider.map { state.activationState(for: $0) } ?? .unknown,
                    // Issue #89: from ALL snapshots (pre-filter) — the card's
                    // data age must not shift when a spend row is hidden.
                    newestObservedAt: snapshots
                        .compactMap { DeckDateParsing.date(from: $0.observedAt) }
                        .max(),
                    // Issue #746: a per-card override wins over the deck setting.
                    leadWindow: leadWindowOverrides[account.id] ?? leadWindow,
                    prefersGeneralWeeklyHeadline: preferGeneralWeeklyHeadline,
                    proxy: state.proxy,
                    hubReading: snapshots
                        .filter { $0.source == "pool-hub" }
                        .compactMap { snapshot in
                            DeckDateParsing.date(from: snapshot.observedAt).map {
                                DeckAccountRow.HubReading(observedAt: $0, source: snapshot.hubSource)
                            }
                        }
                        .max { $0.observedAt < $1.observedAt }
                )
            }
    }

    /// Rows sorted by the given order. Ties break by label so the order is stable.
    ///
    /// Issue #178: `direction` inverts the mode's PRIMARY key only.
    /// Invariants in both directions:
    /// - rows with no data for the key sort LAST either way (a card with
    ///   nothing to show never floats to the top because the arrow flipped);
    /// - the #53-era label tie-break stays ascending either way, so rows
    ///   tied on the key keep one stable relative order in both directions;
    /// - Provider mode keeps its grouping fixed (Claude, Codex, unknown —
    ///   mirroring the two-column left→right order) and flips only the
    ///   within-group reset order.
    /// The `.ascending` default keeps every pre-#178 call site byte-identical.
    public static func sorted(
        _ rows: [DeckAccountRow],
        by order: DeckSortOrder,
        direction: DeckSortDirection = .ascending
    ) -> [DeckAccountRow] {
        rows.sorted { lhs, rhs in
            switch order {
            case .nextReset:
                // Issue #43: keyed on the displayed (binding) window's
                // reset, never a hidden window's.
                if let outcome = compare(lhs.displayedReset, rhs.displayedReset, direction: direction) {
                    return outcome
                }
            case .lowestRemaining:
                if let outcome = compare(lhs.lowestRemaining, rhs.lowestRemaining, direction: direction) {
                    return outcome
                }
            case .provider:
                // Issue #30: group by provider even in single-column mode;
                // within a provider group keep the Reset order (displayed
                // binding reset, issue #43). In two-column mode every row in
                // a column shares a provider, so this degrades to Reset.
                let lp = providerRank(lhs.provider)
                let rp = providerRank(rhs.provider)
                if lp != rp { return lp < rp }
                if let outcome = compare(lhs.displayedReset, rhs.displayedReset, direction: direction) {
                    return outcome
                }
            }
            return lhs.account.label.localizedCaseInsensitiveCompare(rhs.account.label) == .orderedAscending
        }
    }

    /// Direction-aware key comparison: nil returns "no ordering decision"
    /// (fall through to the label tie-break) for equal keys; rows missing
    /// the key sink to the bottom in BOTH directions.
    static func compare<Key: Comparable>(
        _ lhs: Key?,
        _ rhs: Key?,
        direction: DeckSortDirection
    ) -> Bool? {
        switch (lhs, rhs) {
        case let (l?, r?):
            if l == r { return nil }
            return direction == .ascending ? l < r : l > r
        case (nil, nil):
            return nil
        case (nil, .some):
            return false // no-data row sinks
        case (.some, nil):
            return true
        }
    }

    /// Provider grouping order: Claude, Codex, Google, then Grok
    /// (mirroring the column left→right order), unknown providers last.
    static func providerRank(_ provider: DeckProvider?) -> Int {
        switch provider {
        case .claude: return 0
        case .codex: return 1
        case .google: return 2
        case .grok: return 3
        case nil: return 4
        }
    }

    /// Column mode: Claude left, Codex next, Grok last, each sorted
    /// independently. Accounts with unknown providers are omitted from
    /// columns (they still appear in single-column mode).
    ///
    /// Decision 0035: Claude and Codex always get a column — an empty one
    /// still says "No subscriptions", which is the add-account nudge. Grok's
    /// column appears only when Grok accounts exist, so nobody who doesn't
    /// use Grok pays a third of the deck's width for it.
    public static func columns(
        state: DeckState,
        sortOrder: DeckSortOrder,
        direction: DeckSortDirection = .ascending,
        thresholds: UsageThresholds = .default,
        now: Date = Date(),
        leadWindow: DeckLeadWindow = .lowest,
        leadWindowOverrides: [String: DeckLeadWindow] = [:],
        preferGeneralWeeklyHeadline: Bool = false
    ) -> [DeckColumn] {
        columns(
            rows: rows(
                state: state, thresholds: thresholds, now: now,
                leadWindow: leadWindow, leadWindowOverrides: leadWindowOverrides,
                preferGeneralWeeklyHeadline: preferGeneralWeeklyHeadline
            ),
            pageCards: pageCards(
                state: state, thresholds: thresholds, now: now, leadWindow: leadWindow,
                preferGeneralWeeklyHeadline: preferGeneralWeeklyHeadline
            ),
            sortOrder: sortOrder, direction: direction
        )
    }

    /// Column mode from already-built cards, so one build can feed every
    /// reader of a render (`DeckPopoverModel.cards(for:now:)`).
    public static func columns(
        rows allRows: [DeckAccountRow],
        pageCards: [DeckPageCardRow] = [],
        sortOrder: DeckSortOrder,
        direction: DeckSortDirection = .ascending
    ) -> [DeckColumn] {
        [DeckProvider.claude, .codex, .google, .grok].compactMap { provider in
            let providerRows = allRows.filter { $0.provider == provider }
            let providerCards = pageCards.filter { $0.provider == provider }
            if provider == .grok, providerRows.isEmpty { return nil }
            if provider == .google, providerCards.isEmpty { return nil }
            return DeckColumn(
                provider: provider,
                rows: sorted(providerRows, by: sortOrder, direction: direction),
                pageCards: providerCards
            )
        }
    }

    /// The usage page's own cards (issue #868), in the page's order.
    static func pageCards(
        state: DeckState,
        thresholds: UsageThresholds = .default,
        now: Date = Date(),
        leadWindow: DeckLeadWindow = .lowest,
        preferGeneralWeeklyHeadline: Bool = false
    ) -> [DeckPageCardRow] {
        buildCounter?.pageCards += 1
        return state.pageCards.compactMap {
            DeckPageCardRow.make(
                $0, thresholds: thresholds, now: now, leadWindow: leadWindow,
                prefersGeneralWeeklyHeadline: preferGeneralWeeklyHeadline
            )
        }
    }

    /// Single-column mode: both providers interleaved by the sort order.
    public static func interleavedRows(
        state: DeckState,
        sortOrder: DeckSortOrder,
        direction: DeckSortDirection = .ascending,
        thresholds: UsageThresholds = .default,
        now: Date = Date(),
        leadWindow: DeckLeadWindow = .lowest,
        leadWindowOverrides: [String: DeckLeadWindow] = [:],
        preferGeneralWeeklyHeadline: Bool = false
    ) -> [DeckAccountRow] {
        sorted(
            rows(
                state: state, thresholds: thresholds, now: now,
                leadWindow: leadWindow, leadWindowOverrides: leadWindowOverrides,
                preferGeneralWeeklyHeadline: preferGeneralWeeklyHeadline
            ),
            by: sortOrder, direction: direction
        )
    }

    // MARK: - Windows

    static func window(from snapshot: UsageSnapshot, thresholds: UsageThresholds, now: Date) -> DeckWindow {
        let remaining = snapshot.remainingPercent ?? snapshot.usedPercent.map { 100 - $0 }
        let resetDate = DeckDateParsing.date(from: snapshot.resetsAt)
        let observedDate = DeckDateParsing.date(from: snapshot.observedAt)
        let duration = WindowPresentation.windowDuration(
            scope: snapshot.scope,
            detailMinutes: snapshot.detail?.windowDurationMins
        )
        // Issue #101: classify the window (anchored / unanchored /
        // recently rolled) so correct-but-confusing states get honest copy.
        // Spend rows are excluded — they carry no rate-limit window.
        let anchor: WindowAnchor = UsageScope.isSpend(snapshot.scope) ? .anchored : WindowPresentation.anchor(
            remainingPercent: remaining,
            resetsAt: resetDate,
            observedAt: observedDate,
            windowDuration: duration,
            now: now
        )
        // Issue #175: idle rollforward — render-time derivation ONLY. The
        // snapshot's stored fields pass through untouched; only the row's
        // COPY changes once the window has provably closed.
        let rollforward = IdleRollforward.notice(
            scope: snapshot.scope,
            anchor: anchor,
            resetsAt: resetDate,
            observedAt: observedDate,
            windowDuration: duration,
            now: now
        )
        let text: String
        var rollover: String?
        switch anchor {
        case .unanchored(let duration):
            // The provider's resetsAt is a placeholder that drifts on every
            // refresh — never show it as a timestamp — or null outright
            // (#247), where this copy replaces a blank slot that read as
            // "account not getting picked up".
            text = WindowPresentation.unanchoredResetText(windowDuration: duration)
        case .recentlyRolled(let rolledAt, let duration):
            text = resetText(for: resetDate, now: now)
            rollover = WindowPresentation.rolloverText(
                rolledAt: rolledAt,
                windowDuration: duration,
                now: now
            )
        case .anchored:
            text = resetText(for: resetDate, now: now)
        }
        return DeckWindow(
            scope: snapshot.scope,
            // Issue #866: an undocumented field's reading says so in its title.
            title: windowTitle(for: snapshot.scope) + (snapshot.detail?.unconfirmed == true ? " (unconfirmed)" : ""),
            remainingPercent: remaining,
            resetsAt: resetDate,
            resetText: text,
            // Issue #175: a rolled-idle window's severity is .unknown for
            // DISPLAY (muted dash, no red/gold from a closed window's %);
            // the stored percent itself is untouched and still drives
            // ordering — and every non-presentation consumer (menu-bar %,
            // /api/capacity, notifications) reads the snapshots directly,
            // never this field.
            severity: rollforward != nil
                ? .unknown
                : UsageSeverity.severity(remainingPercent: remaining, thresholds: thresholds),
            stale: snapshot.stale,
            anchor: anchor,
            rolloverText: rollover,
            // Issue #139: dollar copy only on spend rows, only from
            // payload-stated amounts + currency.
            spendText: UsageScope.isSpend(snapshot.scope)
                ? spendAmountText(snapshot.detail?.spend)
                : nil,
            idleRollforward: rollforward,
            observedAt: observedDate
        )
    }

    /// Issue #28: a spend row with no reset data and zero/unknown usage is
    /// meaningless for subscription users — hide it entirely.
    /// Issue #139: payload-stated amounts make the row meaningful again —
    /// "$0.00 of $500.00" tells the user a live extra-usage budget exists.
    /// Issue #621: a window of a kind the deck has no title for hides under
    /// the same rule — Anthropic's payload carried a "nimbus_quill" limit at
    /// 0% with no reset on every account for weeks.
    /// Issue #745 (Tim, 2026-10-08): a reset date alone no longer earns an
    /// unknown kind a row — "iguana_necktie" arrived with an expiry date at
    /// 0% used, and nobody can act on it. An unknown kind shows only once
    /// the provider states real usage on it. Known kinds are never hidden;
    /// spend keeps the #28/#139 rule, where a reset or dollars still count.
    static func isMeaninglessWindow(_ window: DeckWindow) -> Bool {
        if window.isSpend {
            guard window.resetsAt == nil, window.spendText == nil else { return false }
        } else if isKnownKind(window.scope) {
            return false
        }
        guard let remaining = window.remainingPercent else { return true } // unknown usage
        return remaining >= 100 // zero usage
    }

    /// Issue #728 (Tim, 2026-09-22): a Codex card shows the account weekly
    /// as its main window and a general 5-hour window beneath it, nothing
    /// else, unless a model-scoped window carries real usage. Codex reports
    /// per-model windows (the "GPT-5.3-Codex-Spark" pair, "gpt-reserve")
    /// that sat at 0% used on every account for two months and crowded the
    /// expanded card with three "Starts on first use" rows Tim never acts
    /// on. Codex ONLY: on a Claude card the model-scoped weekly is the
    /// window that matters. The row returns the moment the provider states
    /// usage for it, so nothing is silently lost.
    static func isUnusedCodexModelWindow(_ window: DeckWindow, provider: DeckProvider?) -> Bool {
        // CodeRabbit on PR #730: the daemon may spell the provider "openai";
        // compare the mapped provider, never the raw string.
        guard provider == .codex, windowRank(scope: window.scope) == 2 else { return false }
        guard let remaining = window.remainingPercent else { return true }
        return remaining >= 100
    }

    /// Whether the scope is of a kind the deck recognises, independent of
    /// how its title happens to be spelled (CodeRabbit on #622).
    static func isKnownKind(_ scope: String) -> Bool {
        knownTitle(for: scope) != nil
    }

    /// Issue #139: "$245.63 of $500.00" from the daemon's payload-stated
    /// spend amounts. Nil — and therefore unchanged percent-only copy —
    /// whenever the payload stated no amounts, a non-positive limit, or no
    /// currency (a currency is NEVER assumed; formatting uses the payload's
    /// ISO code via NumberFormatter, so non-USD budgets render honestly).
    public static func spendAmountText(
        _ spend: SpendAmounts?,
        locale: Locale = .current
    ) -> String? {
        guard let spend,
              let usedMinor = spend.usedMinor,
              let limitMinor = spend.limitMinor,
              limitMinor > 0,
              let currency = spend.currency,
              !currency.isEmpty
        else { return nil }
        let divisor = pow(10, spend.exponent ?? 2)
        guard divisor > 0 else { return nil }
        let formatter = NumberFormatter()
        formatter.numberStyle = .currency
        formatter.currencyCode = currency
        formatter.locale = locale
        guard let used = formatter.string(from: NSNumber(value: usedMinor / divisor)),
              let limit = formatter.string(from: NSNumber(value: limitMinor / divisor))
        else { return nil }
        return "\(used) of \(limit)"
    }

    /// Display title for a daemon scope: "5h" → "5-hour limit",
    /// "week" → "Weekly · all models", model-scoped weeklies (both the
    /// "week:<model>" prefix form and the daemon's "<Model> weekly" labels)
    /// → "Weekly · <Model>", "spend" → "Spend", anything else passes through.
    public static func windowTitle(for scope: String) -> String {
        knownTitle(for: scope) ?? scope
    }

    /// The title for a scope of a kind the deck recognises; nil for any
    /// other scope (#621 hides those while they carry nothing).
    static func knownTitle(for scope: String) -> String? {
        let lower = scope.lowercased()
        switch lower {
        case "5h", "5hr", "5-hour", "five_hour", "session":
            return "5-hour limit"
        case "week", "weekly", "7d":
            return "Weekly · all models"
        case "spend":
            return "Spend"
        // Decision 0035: Grok bills against one pool on a weekly OR monthly
        // period, so "monthly" is a real window here. "usage period" is what
        // the daemon emits when the provider states a percent but not which
        // period it belongs to — the number is still ground truth.
        case "month", "monthly", "30d":
            return "Monthly · all models"
        case "usage period":
            return "Usage period"
        default:
            for separator in [":", "_", "-", " "] where lower.hasPrefix("week\(separator)") {
                let model = scope.dropFirst("week".count + separator.count)
                if !model.isEmpty {
                    return "Weekly · \(model.prefix(1).uppercased() + model.dropFirst())"
                }
            }
            // Daemon-labelled model-scoped weekly, e.g. "Fable weekly".
            for separator in [" ", "_", "-"] where lower.hasSuffix("\(separator)weekly") {
                let model = scope.dropLast("weekly".count + separator.count)
                if !model.isEmpty, !UsageScope.isSpend(String(model)) {
                    return "Weekly · \(model.prefix(1).uppercased() + model.dropFirst())"
                }
            }
            return nil
        }
    }

    /// Expanded-view ordering: 5-hour first, weekly-all-models, then
    /// model-scoped windows (mockup §02 ordering); spend is always the
    /// tertiary last row (issue #28).
    static func windowRank(scope: String) -> Int {
        if UsageScope.isSpend(scope) { return 3 }
        switch windowTitle(for: scope) {
        case "5-hour limit": return 0
        // The account's whole-pool window, whatever its period is called.
        case "Weekly · all models", "Monthly · all models", "Usage period": return 1
        default: return 2
        }
    }

    // MARK: - Reset text

    /// Human reset text in Claude Code's usage-panel style (issue #28):
    /// "Resets in 57 min" within the hour, "Resets in 3 hr 10 min" within a
    /// day, "Resets Wed 5:59 PM" within a week, "Resets Jul 24" beyond.
    /// Issue #137 (Tim directive, supersedes #30's zone suffix): times are
    /// always the viewer's local clock, so row copy carries NO time-zone
    /// abbreviation — native macOS convention. The zone survives in the
    /// hover tooltip (`absoluteResetText`) as the certainty backstop.
    public static func resetText(for date: Date?, now: Date, calendar: Calendar = .current) -> String {
        guard let date else { return "no reset data" }
        let interval = date.timeIntervalSince(now)
        if interval <= 0 { return "resetting now" }
        if interval < 3_600 {
            return "Resets in \(max(1, Int(interval / 60))) min"
        }
        if interval < 86_400 {
            let hours = Int(interval / 3_600)
            let minutes = Int(interval.truncatingRemainder(dividingBy: 3_600) / 60)
            return minutes > 0 ? "Resets in \(hours) hr \(minutes) min" : "Resets in \(hours) hr"
        }
        // CodeRabbit (PR #138): honor an injected calendar's locale so tests
        // can pin en_US for deterministic weekday/month symbols. Production
        // passes .current, whose locale IS the user's locale — unchanged.
        let formatter = cachedFormatter(interval < 7 * 86_400 ? "EEE h:mm a" : "MMM d", calendar: calendar)
        return "Resets \(formatter.string(from: date))"
    }

    /// Issue #67: the full absolute reset timestamp for hover tooltips —
    /// "Sun Jul 26, 6:59 AM PDT" — the backstop on every reset text
    /// (collapsed and expanded) so the exact moment is always reachable
    /// even where layout must compromise. Nil when no reset data exists.
    /// Issue #137: row copy dropped its zone suffix, so this tooltip is now
    /// the ONLY place the zone renders — it must keep the abbreviation.
    public static func absoluteResetText(for date: Date?, calendar: Calendar = .current) -> String? {
        guard let date else { return nil }
        // Same locale injection as resetText (CodeRabbit, PR #138).
        return cachedFormatter("EEE MMM d, h:mm a zzz", calendar: calendar).string(from: date)
    }

    private struct FormatterKey: Hashable {
        let format: String
        let calendar: Calendar
    }
    private static let formatterLock = NSLock()
    nonisolated(unsafe) private static var formatters: [FormatterKey: DateFormatter] = [:]

    /// One DateFormatter per (format, calendar): building one per call cost
    /// ~0.14 ms on every deck render. The calendar carries the time zone and
    /// locale, so a zone or locale change keys a fresh formatter.
    static func cachedFormatter(_ format: String, calendar: Calendar) -> DateFormatter {
        formatterLock.withLock {
            let key = FormatterKey(format: format, calendar: calendar)
            if let formatter = formatters[key] { return formatter }
            let formatter = DateFormatter()
            formatter.calendar = calendar
            formatter.timeZone = calendar.timeZone
            formatter.locale = calendar.locale
            formatter.dateFormat = format
            formatters[key] = formatter
            return formatter
        }
    }
}

/// Lenient ISO-8601 parsing for the daemon's timestamp strings.
public enum DeckDateParsing {
    // Built once and never mutated: constructing two per call was most of a
    // deck render's cost (#752). Not annotated Sendable; a 32-task concurrent
    // parse stress run in the #752 review returned no wrong results.
    nonisolated(unsafe) private static let fractionalSeconds: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()
    nonisolated(unsafe) private static let wholeSeconds = ISO8601DateFormatter()

    public static func date(from string: String?) -> Date? {
        guard let string, !string.isEmpty else { return nil }
        if let date = iso8601(string) { return date }
        // Millisecond epoch (the daemon stores JS Date.now() in places).
        if let epoch = Double(string) {
            return Date(timeIntervalSince1970: epoch > 10_000_000_000 ? epoch / 1000 : epoch)
        }
        return nil
    }

    /// ISO-8601 with or without fractional seconds; no epoch fallback.
    /// Fractional first: the daemon writes JS toISOString() timestamps, and
    /// each format rejects the other's strings, so the order only costs time.
    static func iso8601(_ string: String) -> Date? {
        fractionalSeconds.date(from: string) ?? wholeSeconds.date(from: string)
    }
}

/// Failures specific to the Activate flow (issue #6).
public enum DeckActivationError: Error, Equatable, Sendable, LocalizedError {
    /// The POST succeeded but a fresh `GET /api/state` did not confirm the
    /// switch — the optimistic badge must be reverted.
    case verificationFailed

    public var errorDescription: String? {
        switch self {
        case .verificationFailed:
            return "The daemon did not confirm the switch."
        }
    }
}

/// Issue #100: one provider's live activation-trouble record — the daemon's
/// verbatim clobber-guard guidance (issue #55) or a generic activation
/// failure, attached to the account whose attempt earned it. Kept as a
/// single record per provider so the roster's one-banner-per-section surface
/// always renders the LATEST outcome; a stale record can never mask a newer
/// failure, and an orphaned record (its account removed from the roster)
/// stays surfaceable at the provider level.
public struct ActivationTrouble: Equatable, Sendable {
    public enum Kind: Equatable, Sendable {
        /// The daemon's `code: "active-link-blocked"` refusal — rendered
        /// verbatim as guidance (issue #55), never as a generic failure.
        case guidance
        /// Any other activation failure.
        case error
    }

    public var accountID: String
    public var kind: Kind
    public var message: String

    public init(accountID: String, kind: Kind, message: String) {
        self.accountID = accountID
        self.kind = kind
        self.message = message
    }
}

/// Issue #93: the daemon's informational activation warnings, remembered
/// per provider after a successful switch. `accountID` is the row whose
/// activation earned them (so the notice can attach to the right section
/// even after a later state refresh).
public struct PostActivationWarnings: Equatable, Sendable {
    public var accountID: String
    public var warnings: [String]

    public init(accountID: String, warnings: [String]) {
        self.accountID = accountID
        self.warnings = warnings
    }
}

/// The Settings window's panes (issue #118): the deck's "Sign in again…"
/// action must open Settings ON the Accounts pane, so the tab selection is
/// model state rather than view-local.
public enum SettingsPane: Hashable, Sendable {
    case accounts
    case general
}

/// UI state for the popover deck: layout, sort order, which rows are
/// expanded, and the Activate flow (optimistic flip → POST → verify →
/// commit-or-revert). Row/column content stays pure derivation over
/// `MenuBarStatusModel.deckState`, plus the activation override. Since the
/// 2026-07-19 spec amendment the Activate flow is driven from
/// Settings → Accounts; the machinery here is unchanged.
@MainActor
public final class DeckPopoverModel: ObservableObject {
    static let layoutDefaultsKey = "modeldeck.popover.layout"
    static let sortDefaultsKey = "modeldeck.popover.sort"
    static let showEmailsDefaultsKey = "modeldeck.popover.showEmails"
    /// The pre-#746 switch: read once for migration, never written again.
    static let preferModelWindowDefaultsKey = "modeldeck.popover.preferModelWindow"
    static let leadWindowDefaultsKey = "modeldeck.popover.leadWindow"
    static let leadWindowOverridesDefaultsKey = "modeldeck.popover.leadWindowOverrides"
    static let focusGeneralWeeklyDefaultsKey = "modeldeck.popover.focusGeneralWeekly"
    static let glassDefaultsKey = "modeldeck.popover.glass"
    static let hideZeroWeightDefaultsKey = "modeldeck.popover.hideZeroWeight"
    static let dismissedHeaderNoticesDefaultsKey = "modeldeck.popover.dismissedHeaderNotices"

    @Published public var layout: DeckLayout {
        didSet {
            defaults.set(layout.rawValue, forKey: Self.layoutDefaultsKey)
            guard !isAdoptingConfirmedSettings, oldValue != layout else { return }
            onSelectionChange?(layout, sortOrder)
        }
    }
    @Published public var sortOrder: DeckSortOrder {
        didSet {
            defaults.set(sortOrder.rawValue, forKey: Self.sortDefaultsKey)
            guard !isAdoptingConfirmedSettings, oldValue != sortOrder else { return }
            onSelectionChange?(layout, sortOrder)
        }
    }

    /// Issue #178: per-mode sort direction. Defaults `.ascending` for every
    /// mode (pre-#178 behavior byte-identical); persisted per mode via
    /// UserDefaults exactly like the sort choice itself, popover-local like
    /// the Provider mode (the daemon settings schema has no direction field,
    /// so this never syncs and never fires `onSelectionChange`).
    @Published public private(set) var sortDirections: [DeckSortOrder: DeckSortDirection]

    static func sortDirectionDefaultsKey(for order: DeckSortOrder) -> String {
        "modeldeck.popover.sortDirection.\(order.rawValue)"
    }

    /// The persisted direction for a mode; `.ascending` until toggled.
    public func sortDirection(for order: DeckSortOrder) -> DeckSortDirection {
        sortDirections[order] ?? .ascending
    }

    /// The active mode's direction — what the deck currently renders with.
    public var sortDirection: DeckSortDirection {
        sortDirection(for: sortOrder)
    }

    /// Issue #178 segment-click handler: first click on an INACTIVE segment
    /// activates that mode with its remembered (or default) direction —
    /// unchanged pre-#178 behavior; a click on the ALREADY-active segment
    /// flips that mode's direction only. Other modes' directions are
    /// untouched either way.
    public func selectSort(_ order: DeckSortOrder) {
        if order == sortOrder {
            let flipped = sortDirection(for: order).flipped
            sortDirections[order] = flipped
            defaults.set(flipped.rawValue, forKey: Self.sortDirectionDefaultsKey(for: order))
        } else {
            sortOrder = order
        }
    }

    /// Fires whenever the USER changes layout or sort (popover controls).
    /// The app forwards these to the daemon settings sync. It never fires
    /// for `adopt(confirmedLayout:confirmedSortOrder:)` — a daemon-confirmed
    /// document echoed back would seed a settings ping-pong (see the
    /// PR #68-era idle re-render loop) — nor for assignments that don't
    /// change the value.
    public var onSelectionChange: ((DeckLayout, DeckSortOrder) -> Void)?

    /// True while a daemon-confirmed settings document is being applied.
    /// Suppresses `onSelectionChange`: the daemon already holds these values,
    /// and pushing them back is how the launch-time ping-pong loop started —
    /// `layout`'s didSet fired mid-apply with the not-yet-updated `sortOrder`
    /// captured, pushed that stale sort to the daemon, whose confirmed
    /// response re-applied and flipped it back, forever (the per-field no-op
    /// guards in the sync model can't catch a stale value that genuinely
    /// differs from the freshly confirmed document).
    private var isAdoptingConfirmedSettings = false

    /// Apply a daemon-confirmed document's layout/sort WITHOUT echoing them
    /// back through `onSelectionChange`. Pass nil to leave a field alone
    /// (e.g. the popover-local provider grouping, which the daemon never
    /// stores). Values still persist to UserDefaults exactly like user
    /// selections.
    public func adopt(confirmedLayout: DeckLayout?, confirmedSortOrder: DeckSortOrder?) {
        isAdoptingConfirmedSettings = true
        defer { isAdoptingConfirmedSettings = false }
        if let confirmedLayout { layout = confirmedLayout }
        if let confirmedSortOrder { sortOrder = confirmedSortOrder }
    }
    @Published public private(set) var expandedAccountIDs: Set<String> = []

    /// Issue #113: which warning affordance's explanation popover is up, or
    /// nil. `.help` tooltips are unreliable inside a MenuBarExtra window,
    /// so every warning affordance opens an anchored explanation on click.
    /// At most ONE explanation is presented at a time — clicking the same
    /// affordance again dismisses it, clicking a different one switches.
    @Published public private(set) var presentedWarning: DeckWarningID?

    /// Whether this affordance's explanation popover is currently up.
    public func isWarningPresented(_ id: DeckWarningID) -> Bool {
        presentedWarning == id
    }

    /// Click handler: present this affordance's explanation, or dismiss it
    /// when it is already up.
    public func toggleWarning(_ id: DeckWarningID) {
        presentedWarning = presentedWarning == id ? nil : id
    }

    /// Binding-shaped setter for SwiftUI `.popover(isPresented:)`: a
    /// dismissal (outside click, Escape) clears only the matching id — a
    /// stale false from a popover that already lost the slot must never
    /// dismiss its successor.
    public func setWarningPresented(_ id: DeckWarningID, _ presented: Bool) {
        if presented {
            presentedWarning = id
        } else if presentedWarning == id {
            presentedWarning = nil
        }
    }

    /// Issue #113 (CodeRabbit): SwiftUI does NOT reset an `isPresented`
    /// binding when the anchoring `.popover` leaves the hierarchy — if a
    /// warning affordance disappears while its explanation is up (a stale
    /// account refreshes, keychain access is granted, the cadence cap
    /// lifts), `presentedWarning` would stay set and desync the
    /// one-at-a-time slot. Every fresh deck state runs this reconcile: a
    /// presented warning whose affordance is no longer live is cleared.
    public func reconcileWarnings(
        rows: [DeckAccountRow],
        staleness: (DeckAccountRow) -> DeckFreshness.CardStaleness?,
        cadenceNoticeVisible: Bool,
        healthChipProviders: [DeckProvider] = [],
        updateBadgeVisible: Bool = false,
        proxyCredentialBroken: (DeckAccountRow) -> Bool = { _ in false }
    ) {
        guard let presented = presentedWarning,
              !Self.liveWarningIDs(
                  rows: rows,
                  staleness: staleness,
                  cadenceNoticeVisible: cadenceNoticeVisible,
                  healthChipProviders: healthChipProviders,
                  updateBadgeVisible: updateBadgeVisible,
                  proxyCredentialBroken: proxyCredentialBroken,
                  weeklyGraphsOffered: usageAnalyticsDashboardURL != nil
              ).contains(presented)
        else { return }
        presentedWarning = nil
    }

    /// Which warning affordances the deck currently renders — the mirror of
    /// the view's `if` conditions, kept here so the reconcile is testable.
    /// The footer's oldest-data line always renders (even "Not updated yet"
    /// is clickable), so `.footerFreshness` is always live.
    /// Issue #235: `healthChipProviders` names the providers whose header
    /// health chips currently render (both in two-column mode, none in
    /// single-column, which has no column headers), so an open detail
    /// popover survives refreshes but is released on a layout switch.
    /// The release rides the next fresh-state reconcile rather than the
    /// switch itself; in practice the anchor can't linger visibly either
    /// way — layout changes come from Settings or the gear menu, and
    /// opening Settings closes the deck popover (#231's fronting), taking
    /// any anchored popover with it. This reconcile is the model-side
    /// safety net for the presented-warning slot.
    /// Issue #241: `updateBadgeVisible` mirrors the header's passive
    /// staged-update badge (the dismissed restart prompt), so its Restart
    /// popover is released when the badge goes — restart clicked, or the
    /// staged phase cleared.
    /// Issue #542: `proxyCredentialBroken` mirrors the card's new
    /// credential indicator. It rides a closure for the same reason
    /// `staleness` does — the verdict needs the repair model and the deck's
    /// routed-failure alerts, neither of which this model holds.
    /// Issue #771: a card's "This week" graph is live while the card offers
    /// one (`weeklyGraphOffer(for:isExpanded:)`): a weekly to draw, and
    /// `weeklyGraphsOffered` (the analytics flag the daemon's history route
    /// needs).
    public static func liveWarningIDs(
        rows: [DeckAccountRow],
        staleness: (DeckAccountRow) -> DeckFreshness.CardStaleness?,
        cadenceNoticeVisible: Bool,
        healthChipProviders: [DeckProvider] = [],
        updateBadgeVisible: Bool = false,
        proxyCredentialBroken: (DeckAccountRow) -> Bool = { _ in false },
        weeklyGraphsOffered: Bool = true
    ) -> Set<DeckWarningID> {
        var live: Set<DeckWarningID> = [DeckWarningID(topic: .footerFreshness)]
        if cadenceNoticeVisible {
            live.insert(DeckWarningID(topic: .refreshCadence))
        }
        if updateBadgeVisible {
            live.insert(DeckWarningID(topic: .updateReady))
        }
        for provider in healthChipProviders {
            live.insert(DeckWarningID(topic: .availabilityHealth, elementID: provider.rawValue))
        }
        for row in rows {
            if row.account.hasDuplicateToken {
                live.insert(DeckWarningID(topic: .duplicateToken, elementID: row.id))
            }
            if row.keychainRecovery != nil {
                live.insert(DeckWarningID(topic: .keychainAccess, elementID: row.id))
            }
            if row.signInRecovery != nil {
                live.insert(DeckWarningID(topic: .signInRequired, elementID: row.id))
            }
            if staleness(row) != nil {
                live.insert(DeckWarningID(topic: .staleData, elementID: row.id))
            }
            if proxyCredentialBroken(row) {
                live.insert(DeckWarningID(topic: .proxyCredential, elementID: row.id))
            }
            if weeklyGraphsOffered, WeeklyUsageGraph.window(for: row) != nil {
                live.insert(DeckWarningID(topic: .weeklyGraph, elementID: row.id))
            }
        }
        return live
    }

    // MARK: Sign in again from the deck (issue #118)

    /// Which Settings pane the Settings window shows. Held here because the
    /// deck model is already the one model both windows share (activation
    /// moved to Settings → Accounts on the same grounds) — the popover's
    /// "Sign in again…" action must land the user ON the Accounts pane,
    /// not wherever the tab selection last sat.
    @Published public var settingsPane: SettingsPane = .accounts

    /// Fired by `requestSignInAgain(for:)` with the target account's id.
    /// The app resolves the id against the FRESH daemon state (via
    /// `signInAgainTarget`) and hands the account to the roster's existing
    /// `AccountSignInModel.beginSignIn` — the exact same code path as
    /// clicking "Sign in again" on the roster row. No new credential
    /// machinery: this is pure navigation plumbing.
    public var onSignInAgain: ((String) -> Void)?

    /// Issue #152: fired by `requestDuplicateRelogin(for:)` with the target
    /// account's id — the duplicate-login warning's "Re-log in" action. The
    /// app resolves the id against the FRESH daemon state (via
    /// `duplicateReloginTarget`) and hands the account to the SAME
    /// `AccountSignInModel.beginSignIn` path as #118's "Sign in again…" —
    /// one re-login mechanism, two entry points. The flow only launches the
    /// provider's own login for the user to complete; nothing automatic.
    public var onDuplicateRelogin: ((String) -> Void)?

    /// Issue #185: fired by `requestStaleRefresh()` — the stale badge
    /// explanation's "Refresh now" button. The app wires it to the SAME
    /// forced provider poll the footer Refresh button runs
    /// (`MenuBarStatusModel.refreshFromProviders`, issue #72), so the badge
    /// finally offers the fix instead of only naming the symptom.
    public var onStaleRefresh: (() -> Void)?

    /// Issue #185: the stale badge's one-click path — dismiss the
    /// explanation the button lives in, then fire the app's forced-refresh
    /// callback. Deliberately no staleness re-check beyond the dismissal:
    /// refreshing a card that just healed is harmless (the footer button
    /// offers the same poll at all times), and a guard would need the
    /// clock + interval this model doesn't hold.
    public func requestStaleRefresh() {
        presentedWarning = nil
        onStaleRefresh?()
    }

    // MARK: Add account from the deck (issue #226)

    /// Issue #226: true while a deck-initiated "Add Subscription…" request is
    /// waiting for Settings → Accounts to pick it up. Published so the pane
    /// can react the moment the request lands even when the Settings window
    /// is already open on the Accounts tab (no onAppear fires then).
    @Published public private(set) var pendingAddAccountRequest = false

    /// The deck's "Add Subscription…" path (both the fresh-install CTA and the
    /// populated footer affordance): routes Settings to the Accounts pane —
    /// same navigation contract as `requestSignInAgain` — and marks the
    /// pending request the pane consumes to present its EXISTING
    /// `AddAccountSheet`. Pure navigation plumbing: the #8 three-step flow
    /// (`AddAccountModel`) is reused untouched, exactly as issue #226
    /// requires. The next screen already asks Claude vs Codex, so the deck
    /// deliberately carries ONE provider-neutral entry point per surface
    /// (Tim's clarification on #226), never per-column buttons.
    public func requestAddAccount() {
        presentedWarning = nil
        settingsPane = .accounts
        pendingAddAccountRequest = true
    }

    /// One-shot consume for the Accounts pane: true exactly once per
    /// `requestAddAccount()`, then false until the next request — so a pane
    /// re-appear (tab switch, window reopen) can never resurrect a request
    /// that already presented the sheet.
    public func consumeAddAccountRequest() -> Bool {
        guard pendingAddAccountRequest else { return false }
        pendingAddAccountRequest = false
        return true
    }

    /// Issue #226: whether the deck should render the fresh-install
    /// empty-state CTA — no VISIBLE rows in the GIVEN layout (disabled
    /// accounts never count). Layout-aware (CodeRabbit on PR #232) because
    /// the two layouts genuinely disagree about visibility: two-column mode
    /// omits unknown-provider rows (`DeckBuilder.columns` renders Claude and
    /// Codex columns only) while single-column mode keeps them
    /// (`interleavedRows`). Keying both on the layout's own derivation keeps
    /// the CTA and the rendered deck from ever disagreeing about emptiness —
    /// a bare `rows.isEmpty` showed two dead columns with no CTA when the
    /// only enabled account had an unknown provider.
    nonisolated public static func isDeckEmpty(
        state: DeckState,
        layout: DeckLayout,
        now: Date = Date()
    ) -> Bool {
        isDeckEmpty(rows: DeckBuilder.rows(state: state, now: now), pageCards: DeckBuilder.pageCards(state: state, now: now), layout: layout)
    }

    nonisolated static func isDeckEmpty(rows: [DeckAccountRow], pageCards: [DeckPageCardRow], layout: DeckLayout) -> Bool {
        // Issue #868 (#869 review): both layouts list the usage page's
        // cards, so a Mac with only page cards is not empty.
        if !pageCards.isEmpty { return false }
        switch layout {
        case .twoColumn: return rows.allSatisfy { $0.provider == nil }
        case .singleColumn: return rows.isEmpty
        }
    }

    /// The view-facing form: emptiness in THIS model's current layout.
    public func isDeckEmpty(state: DeckState, now: Date = Date()) -> Bool {
        let cards = cards(for: state, now: now)
        return Self.isDeckEmpty(rows: cards.rows, pageCards: cards.pageCards, layout: layout)
    }

    // MARK: - Menu bar pin (account percentage picker)

    /// The daemon-confirmed `menuBarAccountId` mirrored here (set by the
    /// app's settings apply, same as thresholds) so the cards' context
    /// menus can render and toggle the pin. "" = lowest across accounts;
    /// `MenuBarPinResolver` grammar otherwise. Plain assignment — adopting
    /// a confirmed document never echoes back to the daemon because pin
    /// changes go through `onPinMenuBarAccount`, never through this
    /// property's setter.
    @Published public var menuBarPinnedSetting: String = ""

    /// Issue #242: whether the Availability Health chips render the verdict
    /// word beside the shape-coded dot. Default false — dot only; the dot's
    /// shape (shared `AvailabilityVerdictShape` coding) keeps the verdict
    /// non-color-reliant, and the word stays one click away in the detail
    /// popover. Mirrored from the daemon-confirmed `deckHealthLabels`
    /// setting by the app's settings apply (plain assignment, same
    /// no-echo contract as `menuBarPinnedSetting`); toggled in Settings →
    /// General → Accessibility.
    @Published public var showsHealthVerdictLabels = false

    /// Issue #343: the usage-analytics dashboard URL, or nil while the
    /// feature flag is off — nil means the gear menu renders no "Usage
    /// Analytics…" item at all (flag off must leave nothing user-visible).
    /// Mirrored from the daemon-confirmed `usageAnalyticsEnabled` setting
    /// by the app's settings apply (plain assignment, same no-echo contract
    /// as `menuBarPinnedSetting`); the URL itself is derived from the
    /// daemon configuration via `UsageAnalytics.dashboardURL(base:)`.
    @Published public var usageAnalyticsDashboardURL: URL?

    /// Issue #771: how a card offers its "This week" graph, or nil when it
    /// offers none. The card asks this one question for everything about the
    /// graph: whether it has one, which window it draws, and which number
    /// opens it (the headline "% left" while collapsed; once expanded, the
    /// graphed window's own row and no other). The analytics flag gates the
    /// daemon's whole /api/usage/* family (404 while off, src/server.mjs),
    /// history included, so with it off no card offers a graph that could
    /// only fail to load.
    public func weeklyGraphOffer(for row: DeckAccountRow, isExpanded: Bool) -> WeeklyUsageGraph.Offer? {
        guard usageAnalyticsDashboardURL != nil, let window = WeeklyUsageGraph.window(for: row) else { return nil }
        return WeeklyUsageGraph.Offer(window: window, trigger: isExpanded ? .row(scope: window.id) : .headline)
    }

    /// Fired when a card's context menu picks a new pin value ("" = unpin,
    /// account id, or a follow-active sentinel). The app wires it to
    /// `SettingsSyncModel.setMenuBarAccount`, whose confirmed document then
    /// flows back into `menuBarPinnedSetting` via the settings apply.
    public var onPinMenuBarAccount: ((String) -> Void)?

    /// Issue #488: the daemon-confirmed `poolTotalFormat` mirrored here
    /// (same no-echo contract as `menuBarPinnedSetting`) so the column
    /// header can render its aggregate in the pool's chosen format.
    @Published public var poolTotalFormatSetting: String = ""

    /// Fired when the header's aggregate is clicked to flip sum ↔ share.
    /// The app wires it to `SettingsSyncModel.setPoolTotalFormat`, whose
    /// confirmed document then flows back into `poolTotalFormatSetting`
    /// via the settings apply — the same write the Settings picker and the
    /// menu bar's right-click flip use.
    public var onSetPoolTotalFormat: ((DeckProvider, MenuBarPinResolver.TotalFormat) -> Void)?

    /// Issue #488: the format the header renders a provider's aggregate in
    /// — the shared resolution (explicit `poolTotalFormat` entry, then a
    /// 1.0.2 menu-bar suffix for the same provider, then sum).
    public func poolTotalFormat(for provider: DeckProvider) -> MenuBarPinResolver.TotalFormat {
        MenuBarPinResolver.resolvedTotalFormat(
            provider: provider,
            poolFormats: poolTotalFormatSetting,
            menuBarSetting: menuBarPinnedSetting
        )
    }

    /// Issue #488: flip a provider pool's total between sum and share of
    /// capacity — Tim's header click. The new value round-trips through the
    /// daemon like every settings write; the header re-renders on the
    /// confirmed document.
    public func flipPoolTotalFormat(for provider: DeckProvider) {
        onSetPoolTotalFormat?(
            provider,
            poolTotalFormat(for: provider) == .share ? .sum : .share
        )
    }

    /// Whether this exact account id is the stored pin (follow-active
    /// sentinels deliberately don't match: the context menu shows the
    /// follow-active checkmark on its own item instead). Issue #292:
    /// compared on the pin's base, so a pin carrying a window choice
    /// still reads as pinned.
    public func isMenuBarPinned(_ accountID: String) -> Bool {
        MenuBarPinResolver.pinBase(menuBarPinnedSetting) == accountID
    }

    /// Issue #292: the window choice this account's pin carries; nil while
    /// the pin is plain (lowest window) or the account isn't pinned.
    public func menuBarPinWindow(for accountID: String) -> MenuBarPinResolver.PinWindow? {
        guard isMenuBarPinned(accountID) else { return nil }
        return MenuBarPinResolver.pinWindow(menuBarPinnedSetting)
    }

    /// Issue #292: pin this account showing the given window class (nil =
    /// lowest window, the plain pre-#292 pin) from a card's context menu.
    public func pinMenuBar(accountID: String, window: MenuBarPinResolver.PinWindow?) {
        onPinMenuBarAccount?(MenuBarPinResolver.pinnedValue(accountId: accountID, window: window))
    }

    public func isMenuBarFollowingActive(provider: DeckProvider) -> Bool {
        menuBarPinnedSetting == MenuBarPinResolver.followActiveSentinel(for: provider)
    }

    /// Pin/unpin this specific account from a card's context menu.
    public func toggleMenuBarPin(accountID: String) {
        onPinMenuBarAccount?(isMenuBarPinned(accountID) ? "" : accountID)
    }

    /// Toggle the provider's follow-active mode from a card's context menu.
    public func toggleMenuBarFollowActive(provider: DeckProvider) {
        onPinMenuBarAccount?(
            isMenuBarFollowingActive(provider: provider)
                ? ""
                : MenuBarPinResolver.followActiveSentinel(for: provider)
        )
    }

    /// The #118 one-click path: the "Sign in again…" button inside the
    /// sign-in-needed explanation popover. Dismisses whatever explanation is
    /// up (the button IS inside it), routes Settings to the Accounts pane,
    /// and fires `onSignInAgain`. No-op (beyond the dismissal) when the
    /// row's notice has cleared — a state refresh may have landed a
    /// verified sign-in between render and click, and re-launching the flow
    /// for a healthy account would be noise.
    public func requestSignInAgain(for row: DeckAccountRow) {
        presentedWarning = nil
        guard row.signInRecovery != nil else { return }
        settingsPane = .accounts
        onSignInAgain?(row.id)
    }

    /// Resolves a requested sign-in target against the freshest daemon
    /// state. Nil when the account vanished (removed between click and
    /// dispatch) — the flow then quietly does nothing rather than launching
    /// a login for a ghost. Nil likewise when the account no longer needs a
    /// sign-in (a verified sign-in landed between the render-time click and
    /// this dispatch): the recovery check uses the SAME derivation the card
    /// notice renders from (`DeckFreshness.signInRecovery`, issue #114), so
    /// the action and the notice can never diverge on who needs signing in.
    nonisolated public static func signInAgainTarget(
        accountID: String,
        state: DeckState?
    ) -> DeckAccount? {
        state?.accounts.first {
            $0.id == accountID && DeckFreshness.signInRecovery(for: $0, proxy: state?.proxy) != nil
        }
    }

    /// Issue #152: the duplicate-login warning's "Re-log in" action —
    /// the anatomy of `requestSignInAgain` with the guard keyed on the
    /// duplicate flag instead of the sign-in recovery. Dismisses the
    /// explanation the button lives in and fires `onDuplicateRelogin`.
    /// No-op (beyond the dismissal) when the flag has cleared — a fresh
    /// /login may have resolved the pair between render and click.
    ///
    /// Issue #213 (Tim's field report 2026-08-02): this path no longer
    /// routes Settings anywhere — the flow renders INLINE on the deck card
    /// (phase + error from `AccountSignInModel`, same per-account slots the
    /// roster reads), and the Settings window the old hop opened came up
    /// behind the status-level deck window anyway, reading as a no-op.
    public func requestDuplicateRelogin(for row: DeckAccountRow) {
        presentedWarning = nil
        guard row.account.hasDuplicateToken else { return }
        onDuplicateRelogin?(row.id)
    }

    /// Issue #152: resolves a requested duplicate re-login against the
    /// freshest daemon state — the same never-launch-for-a-ghost contract
    /// as `signInAgainTarget`. Nil when the account vanished, and nil when
    /// it no longer carries the duplicate flag (a corrective /login landed
    /// between the render-time click and this dispatch): the check uses the
    /// SAME `hasDuplicateToken` derivation the marker renders from, so the
    /// action and the warning can never diverge. Identifier comparison
    /// only — the app never reads or stores token values.
    nonisolated public static func duplicateReloginTarget(
        accountID: String,
        state: DeckState?
    ) -> DeckAccount? {
        state?.accounts.first {
            $0.id == accountID && $0.hasDuplicateToken
        }
    }

    /// Issue #73: whether deck rows show the account identity (email) under
    /// the label. DEFAULT OFF — identity appeared on Claude rows as a side
    /// effect of #62's capture, unrequested and asymmetric. When ON, both
    /// providers render uniformly (an account without a captured identity
    /// simply shows nothing). App-local preference (UserDefaults), never
    /// synced to the daemon; Settings → Accounts always shows identities —
    /// it's the management surface.
    @Published public var showAccountEmails: Bool {
        didSet { defaults.set(showAccountEmails, forKey: Self.showEmailsDefaultsKey) }
    }

    /// Issue #746 (Tim, 2026-10-08): which window Claude cards lead with,
    /// deck-wide — Settings → General's "Claude cards lead with" picker.
    /// Replaces the 2026-08-02 "lead with the model window" switch: Opus
    /// 5.5 draws from the all-models weekly and Anthropic reports no
    /// Opus-specific window, so the choice is a window CLASS. DEFAULT
    /// `.lowest` (the original rule); an install that had the old switch
    /// on starts at `.modelWeekly`, so nothing moves until the user picks.
    /// App-local (UserDefaults, the #73 pattern), never synced to the
    /// daemon. A card that doesn't report the chosen class keeps the
    /// lowest-window pick (no preference can hide the only data a card has).
    @Published public var leadWindow: DeckLeadWindow {
        didSet {
            defaults.set(leadWindow.rawValue, forKey: Self.leadWindowDefaultsKey)
            onHealthBasisChange?(healthUsesGeneralWeekly)
        }
    }

    /// Issue #746: per-card overrides of `leadWindow`, keyed by account id
    /// (the card's context-menu "Lead With" picker). Absent = follow the
    /// deck setting. App-local like the #319 manual hide list.
    @Published public private(set) var leadWindowOverrides: [String: DeckLeadWindow] {
        didSet {
            defaults.set(
                leadWindowOverrides.mapValues(\.rawValue),
                forKey: Self.leadWindowOverridesDefaultsKey
            )
        }
    }

    public func leadWindowOverride(for accountID: String) -> DeckLeadWindow? {
        leadWindowOverrides[accountID]
    }

    /// nil clears the override, so the card follows the deck setting again.
    public func setLeadWindowOverride(_ choice: DeckLeadWindow?, for accountID: String) {
        leadWindowOverrides[accountID] = choice
    }

    /// Issue #254 (Tim, 2026-08-05): the deck header's window toggle. ON =
    /// Claude cards headline "Weekly · all models"; OFF = whatever they
    /// would otherwise show (`leadWindow`), so the button is the plain
    /// "look at the weekly" switch Tim asked for, and a default install's
    /// headline is unchanged either way. App-local (UserDefaults, the #73
    /// pattern), never synced to the daemon; it persists across popover
    /// opens like every other view preference.
    @Published public var focusGeneralWeeklyHeadline: Bool {
        didSet {
            defaults.set(focusGeneralWeeklyHeadline, forKey: Self.focusGeneralWeeklyDefaultsKey)
            onHealthBasisChange?(healthUsesGeneralWeekly)
        }
    }

    /// Issues #258/#297/#746: the pool the Availability Health chip and the
    /// menu-bar health dot evaluate for Claude — the question the deck is
    /// currently showing. The Fable pool only while the deck leads with the
    /// model window and the header toggle is off; otherwise the all-models
    /// weekly, which is also what the proxy routing weights drive on since
    /// 2026-10-08 (decision 0044). Per-card overrides don't move it: the
    /// chip is a column-level verdict.
    public var healthUsesGeneralWeekly: Bool {
        focusGeneralWeeklyHeadline || leadWindow != .modelWeekly
    }

    /// Issue #297: fired whenever `healthUsesGeneralWeekly` may have changed,
    /// so the app can mirror it into `MenuBarStatusModel.focusGeneralWeekly`
    /// — the health-mode dot evaluates the same pool as the popover chip.
    /// App-local wiring only; nothing here goes to the daemon.
    public var onHealthBasisChange: ((Bool) -> Void)?

    /// Issue #270: how opaque the deck's backing fill is. App-local
    /// (UserDefaults, the #73 pattern), never synced to the daemon — it is a
    /// display preference with no daemon-side meaning.
    @Published public var glass: DeckGlass {
        didSet { defaults.set(glass.rawValue, forKey: Self.glassDefaultsKey) }
    }

    /// The header toggle's action: flip the general-weekly focus.
    public func toggleGeneralWeeklyFocus() {
        focusGeneralWeeklyHeadline.toggle()
    }

    // MARK: Hide/Show Accounts (issues #319/#326, generalizing #315/#317)

    /// Issue #319 (Tim, 2026-08-08): the zero-weight filter grows into a
    /// general Hide/Show system — a master switch (DEFAULT ON) plus three
    /// mutually exclusive modes. Everything here keeps the #315/#316/#317
    /// contract: a PURE presentation filter applied only in `columns(for:)`
    /// / `interleavedRows(for:)` — the deck's render path. Every functional
    /// consumer (menu-bar %, Availability Health, notifications,
    /// /api/capacity, refresh, renewal) reads `DeckState`/snapshots directly
    /// and never consults any of this, so a hidden account still counts
    /// everywhere non-visual (pinned by the #315/#317/#319 suites).
    /// App-local (UserDefaults, the #73 pattern), never synced to the
    /// daemon.
    ///
    /// "Default ON" means ARMED, not hiding: the default mode is By account
    /// with an empty manual hide list, so a fresh install (and every
    /// upgrader who never touched the 0.4.1 eye) sees zero change until
    /// they hide a row or switch modes.
    public enum DeckHideMode: String, CaseIterable, Sendable {
        /// Manual list: only rows the user right-clicked Hide on are hidden.
        case byAccount = "by-account"
        /// Rows stay visible when every enabled criterion passes: their
        /// DISPLAYED percentage is at least the chosen threshold and/or
        /// their displayed reset is within the chosen horizon. Either
        /// criterion can be used alone; with neither enabled, the automatic
        /// filter is an identity. Manual overrides win in both directions.
        ///
        /// The raw value deliberately remains `by-resets`: that was the
        /// persistence format shipped by #319. Renaming it would make an
        /// upgrader's stored middle-radio selection fail decoding and fall
        /// back to By account. Keeping it turns the old selection into By
        /// remaining in place while #330 migrates the criterion flags.
        case byRemaining = "by-resets"
        /// Exactly the shipped #317 behavior: rows displaying ⑂ 0 hide.
        case byZeroWeightings = "by-zero-weightings"

        public var displayName: String {
            switch self {
            case .byAccount: return "By subscription"
            case .byRemaining: return "By remaining"
            case .byZeroWeightings: return "By zero weightings"
            }
        }
    }

    /// Issue #326: the fixed "Remaining at least" menu. Integer raw values
    /// are the persisted percentage points and are intentionally stable.
    public enum DeckRemainingThreshold: Int, CaseIterable, Sendable {
        case one = 1
        case five = 5
        case ten = 10
        case twentyFive = 25
        case fifty = 50

        public var displayName: String { "\(rawValue)%" }

        public var percentage: Double { Double(rawValue) }
    }

    /// Issue #319/#326: the renewing-soon horizon retained from By resets —
    /// a fixed dropdown, not a free stepper. Rolling windows from NOW
    /// ("12 hours" = displayed reset lands within the next 12 hours).
    /// Raw values are the persistence format — never rename a case's raw
    /// value. "7 days (All)" effectively includes everything: no displayed
    /// window resets further out than a week.
    public enum DeckResetsHorizon: String, CaseIterable, Sendable {
        case twelveHours = "12h"
        case oneDay = "24h"
        // Issue #324: the label became "48 hours"; the raw value stays "2d"
        // (its persistence format since #320), so a stored "2 days" pick
        // decodes to this same case — same interval, new name.
        case fortyEightHours = "2d"
        case threeDays = "3d"
        case fourDays = "4d"
        case fiveDays = "5d"
        case sixDays = "6d"
        case sevenDays = "7d"

        /// The rolling window's length.
        public var interval: TimeInterval {
            switch self {
            case .twelveHours: return 12 * 3_600
            case .oneDay: return 86_400
            case .fortyEightHours: return 2 * 86_400
            case .threeDays: return 3 * 86_400
            case .fourDays: return 4 * 86_400
            case .fiveDays: return 5 * 86_400
            case .sixDays: return 6 * 86_400
            case .sevenDays: return 7 * 86_400
            }
        }

        public var displayName: String {
            switch self {
            case .twelveHours: return "12 hours"
            case .oneDay: return "24 hours"
            case .fortyEightHours: return "48 hours"
            case .threeDays: return "3 days"
            case .fourDays: return "4 days"
            case .fiveDays: return "5 days"
            case .sixDays: return "6 days"
            case .sevenDays: return "7 days (All)"
            }
        }

        /// Compact duration wording for the quiet no-op eye callout.
        public var filterAdjective: String {
            switch self {
            case .twelveHours: return "12-hour"
            case .oneDay: return "24-hour"
            case .fortyEightHours: return "48-hour"
            case .threeDays: return "3-day"
            case .fourDays: return "4-day"
            case .fiveDays: return "5-day"
            case .sixDays: return "6-day"
            case .sevenDays: return "7-day"
            }
        }

        /// Migration from the short-lived 1...7 days stepper this dropdown
        /// replaced (same PR line, but a stored count is migrated rather
        /// than dropped): N days maps to the N-days case, out-of-range
        /// clamps into 1...7 first. The old default (1 day) lands on the
        /// new default (24 hours) — identical behavior.
        static func fromLegacyDays(_ days: Int) -> DeckResetsHorizon {
            switch min(7, max(1, days)) {
            case 1: return .oneDay
            case 2: return .fortyEightHours
            case 3: return .threeDays
            case 4: return .fourDays
            case 5: return .fiveDays
            case 6: return .sixDays
            default: return .sevenDays
            }
        }
    }

    /// A row's manual override — ONE shared list with two effects (the
    /// "manual wins both ways" decision): `.hidden` hides the account even
    /// when the mode's automatic rule would show it; `.shown` pins it
    /// visible even when the rule would hide it (By remaining: an account
    /// that fails any enabled criterion). Absent means the automatic rule
    /// decides. Ignored entirely in By zero weightings.
    public enum ManualVisibility: Sendable, Equatable {
        case hidden
        case shown
    }

    static let hideShowEnabledDefaultsKey = "modeldeck.popover.hideShow.enabled"
    static let hideShowModeDefaultsKey = "modeldeck.popover.hideShow.mode"
    static let hideShowResetsDaysDefaultsKey = "modeldeck.popover.hideShow.resetsDays"
    static let hideShowResetsHorizonDefaultsKey = "modeldeck.popover.hideShow.resetsHorizon"
    static let hideShowRemainingThresholdDefaultsKey =
        "modeldeck.popover.hideShow.remainingThreshold"
    static let hideShowRemainingThresholdEnabledDefaultsKey =
        "modeldeck.popover.hideShow.remainingThresholdEnabled"
    static let hideShowRenewingSoonEnabledDefaultsKey =
        "modeldeck.popover.hideShow.renewingSoonEnabled"
    static let hideShowManualHiddenDefaultsKey = "modeldeck.popover.hideShow.manualHidden"
    static let hideShowManualShownDefaultsKey = "modeldeck.popover.hideShow.manualShown"

    /// The master switch — Settings section and footer eye are TWO surfaces
    /// over this ONE flag. OFF shows every account while keeping the mode,
    /// threshold, renewal settings, and manual list intact for when it
    /// comes back on.
    @Published public var hideShowEnabled: Bool {
        didSet { defaults.set(hideShowEnabled, forKey: Self.hideShowEnabledDefaultsKey) }
    }

    /// The selected mode — a single enum value, so mutual exclusivity is
    /// structural, not policed.
    @Published public var hideMode: DeckHideMode {
        didSet { defaults.set(hideMode.rawValue, forKey: Self.hideShowModeDefaultsKey) }
    }

    /// The By-remaining percentage threshold. Default 5%; comparison is
    /// inclusive, so a displayed 5.0% passes the 5% choice.
    @Published public var hideRemainingThreshold: DeckRemainingThreshold {
        didSet {
            defaults.set(
                hideRemainingThreshold.rawValue,
                forKey: Self.hideShowRemainingThresholdDefaultsKey)
        }
    }

    /// Whether By remaining's percentage criterion is enabled. Default ON.
    /// This key is new in #330; a stored 0.4.4 By-remaining selection is
    /// explicitly migrated to ON so its old threshold leg remains present.
    @Published public var hideRemainingThresholdEnabled: Bool {
        didSet {
            defaults.set(
                hideRemainingThresholdEnabled,
                forKey: Self.hideShowRemainingThresholdEnabledDefaultsKey)
        }
    }

    /// Whether By remaining's renewal criterion is enabled. Default ON.
    /// The raw key intentionally remains the 0.4.4 union sub-filter key, so
    /// every stored ON/OFF choice maps directly instead of being defaulted.
    @Published public var hideRenewingSoonEnabled: Bool {
        didSet {
            defaults.set(
                hideRenewingSoonEnabled,
                forKey: Self.hideShowRenewingSoonEnabledDefaultsKey)
        }
    }

    /// The renewing-soon horizon (dropdown selection). Default 24 hours.
    @Published public var hideResetsHorizon: DeckResetsHorizon {
        didSet {
            defaults.set(hideResetsHorizon.rawValue, forKey: Self.hideShowResetsHorizonDefaultsKey)
        }
    }

    /// The manual overrides, keyed to the daemon's stable account id (never
    /// a row index or sort position — rows reorder constantly). Two
    /// disjoint sets are the storage shape of the one conceptual list:
    /// explicit hides and explicit show-pins.
    @Published public private(set) var manuallyHiddenAccountIDs: Set<String>
    @Published public private(set) var manuallyShownAccountIDs: Set<String>

    public func manualVisibility(for accountID: String) -> ManualVisibility? {
        if manuallyHiddenAccountIDs.contains(accountID) { return .hidden }
        if manuallyShownAccountIDs.contains(accountID) { return .shown }
        return nil
    }

    public func isManuallyHidden(_ accountID: String) -> Bool {
        manuallyHiddenAccountIDs.contains(accountID)
    }

    /// Set (or clear, with nil) an account's manual override and persist.
    /// The two sets stay disjoint by construction.
    public func setManualVisibility(_ visibility: ManualVisibility?, for accountID: String) {
        manuallyHiddenAccountIDs.remove(accountID)
        manuallyShownAccountIDs.remove(accountID)
        switch visibility {
        case .hidden: manuallyHiddenAccountIDs.insert(accountID)
        case .shown: manuallyShownAccountIDs.insert(accountID)
        case nil: break
        }
        defaults.set(manuallyHiddenAccountIDs.sorted(), forKey: Self.hideShowManualHiddenDefaultsKey)
        defaults.set(manuallyShownAccountIDs.sorted(), forKey: Self.hideShowManualShownDefaultsKey)
    }

    /// Whether the context-menu line reads "Show on Deck" for this row:
    /// exactly when the CURRENT mode's rules (manual overrides included,
    /// master switch ignored — you may be peeking with the eye off) would
    /// hide it. Otherwise it reads "Hide from Deck".
    public func manualToggleOffersShow(_ row: DeckAccountRow, now: Date = Date()) -> Bool {
        hiddenUnderCurrentMode(row, now: now)
    }

    /// The context-menu Hide/Show line's action. Hide always sets
    /// `.hidden`. Show is mode-shaped (Tim's ruling: "Pin only in By
    /// remaining"):
    /// - By remaining: Show creates a `.shown` PIN — the row stays visible
    ///   even when it fails an enabled automatic criterion.
    /// - By account: Show returns the row to NEUTRAL — it leaves the
    ///   hidden set AND sheds any `.shown` pin, which is the user-visible
    ///   escape hatch for a stale pin picked up in By remaining.
    public func toggleManualVisibility(_ row: DeckAccountRow, now: Date = Date()) {
        if hiddenUnderCurrentMode(row, now: now) {
            setManualVisibility(hideMode == .byRemaining ? .shown : nil, for: row.id)
        } else {
            setManualVisibility(.hidden, for: row.id)
        }
    }

    /// Issue #319 peek (design record item 7): with the master switch OFF,
    /// every row renders — but the ones the current mode WOULD hide render
    /// dimmed, so a peek shows what the eye is protecting you from instead
    /// of silently flattening the two populations. False whenever the
    /// switch is on (hidden rows are simply absent then).
    public func isRowDimmedForPeek(_ row: DeckAccountRow, now: Date = Date()) -> Bool {
        !hideShowEnabled && hiddenUnderCurrentMode(row, now: now)
    }

    /// The peek dimming's opacity — quiet, per the deck's visual register.
    public static let peekDimmedOpacity: Double = 0.5

    /// Issue #319 (review F4): drop manual overrides whose account id has
    /// left the roster — called with the fresh state after a roster
    /// mutation (account deletion), so a later account that happens to
    /// reuse the id never arrives pre-hidden or pre-pinned. Disabled
    /// accounts keep their overrides: they are still ON the roster, just
    /// not on the deck.
    public func pruneManualOverrides(matching state: DeckState) {
        let roster = Set(state.accounts.map(\.id))
        let hidden = manuallyHiddenAccountIDs.intersection(roster)
        let shown = manuallyShownAccountIDs.intersection(roster)
        guard hidden != manuallyHiddenAccountIDs || shown != manuallyShownAccountIDs else {
            return
        }
        manuallyHiddenAccountIDs = hidden
        manuallyShownAccountIDs = shown
        defaults.set(hidden.sorted(), forKey: Self.hideShowManualHiddenDefaultsKey)
        defaults.set(shown.sorted(), forKey: Self.hideShowManualShownDefaultsKey)
    }

    /// The footer eye's action: flip the master switch. Mode, threshold,
    /// renewal settings, and the manual list all survive an off/on round trip.
    public func toggleHideShowSystem() {
        hideShowEnabled.toggle()
    }

    /// Issue #319/#326: the deck row context menu's Hide/Show line is
    /// enabled in By-account and By-remaining modes and DISABLED (visible,
    /// grayed) in By-zero-weightings — that mode's hiding is automatic,
    /// and a manual line there would suggest an override that doesn't
    /// exist. Keyed on the MODE, not the master switch: with the switch
    /// off, toggling membership while everything is visible is how a stranded
    /// manual hide gets undone.
    public var contextMenuHideShowEnabled: Bool {
        hideMode != .byZeroWeightings
    }

    /// Issue #330 Settings copy. Kept beside the persisted selections so
    /// the sentence and the controls cannot drift apart. These four shapes
    /// are the prototype-validated, Tim-confirmed verbatim patterns.
    public static let byRemainingRenewalCriterionCaption =
        "Hides subscriptions with a known reset outside the window."

    public var byRemainingCaption: String {
        let threshold = hideRemainingThreshold.displayName
        switch (hideRemainingThresholdEnabled, hideRenewingSoonEnabled) {
        case (true, true):
            return "Subscriptions with \(threshold) or more remaining AND renewing within "
                + "\(hideResetsHorizon.displayName) stay visible."
        case (true, false):
            return "Subscriptions with \(threshold) or more remaining stay visible. "
                + "Everything else is hidden."
        case (false, true):
            return "Subscriptions renewing within \(hideResetsHorizon.displayName) stay visible. "
                + "Everything else is hidden."
        case (false, false):
            return "No filters active — nothing is hidden."
        }
    }

    public var byRemainingMissingDataCaption: String? {
        guard hideRemainingThresholdEnabled || hideRenewingSoonEnabled else { return nil }
        return "Subscriptions with missing data stay visible."
    }

    /// Whether this row's DISPLAYED binding has a real absolute reset in the
    /// inclusive future window `[now, now + horizon]` (#43: never judge a
    /// sibling window the user cannot see). Missing dates and unanchored
    /// placeholders return false from this raw timestamp predicate; the
    /// combined evaluator exempts those unknowns. An anchored reset remains
    /// known through presentation-only idle rollforward metadata. A reset
    /// exactly at `now` counts; any real expired reset, however recent, fails.
    nonisolated public static func renewsWithinResetHorizon(
        _ row: DeckAccountRow, horizon: DeckResetsHorizon, now: Date
    ) -> Bool {
        guard let reset = row.renewalCriterionReset else { return false }
        return reset >= now && reset.timeIntervalSince(now) <= horizon.interval
    }

    /// Issue #330: independent By-remaining criteria. Every ENABLED
    /// criterion must pass, so one enabled criterion acts alone, both form a
    /// strict AND, and neither is an identity. The percentage comes from the
    /// row's displayed binding (`displayedRemainingPercent`) and is compared
    /// inclusively; that binding already consumes the shared
    /// `roundedRemainingPercentagePoints` derivation. Unknown data exempts
    /// only its own criterion — it never becomes an invented failure.
    nonisolated public static func isVisibleByRemainingFilter(
        _ row: DeckAccountRow,
        threshold: DeckRemainingThreshold,
        thresholdEnabled: Bool,
        renewingSoonEnabled: Bool,
        horizon: DeckResetsHorizon,
        now: Date
    ) -> Bool {
        let passesThreshold = !thresholdEnabled
            || (row.displayedRemainingPercent.map { $0 >= threshold.percentage } ?? true)
        let passesRenewal = !renewingSoonEnabled
            || row.renewalCriterionReset == nil
            || renewsWithinResetHorizon(row, horizon: horizon, now: now)
        return passesThreshold && passesRenewal
    }

    /// Issue #315, repredicated by #317: which rows the filter hides —
    /// exactly the accounts whose row DISPLAYS ⑂ 0, read from the same
    /// `proxyWeightPresentation` derivation the badge renders. The glyph and
    /// the toggle must never disagree (#317's field failure: six
    /// Fable-benched rows showed ⑂ 0 — effective weight, live weight > 0 —
    /// and the old live-weight-only predicate hid none of them, so the
    /// toggle looked dead). Hides:
    /// - live `proxyWeight == 0` (the proxy parked the account), and
    /// - a Fable-benched row while it displays its effective 0 (#272/#287);
    ///   the same row displaying its general weekly window shows its live
    ///   weight and stays visible.
    /// Still visible, matching what they display:
    /// - nil presentation (no proxy on this machine / unrouted account) —
    ///   the row shows no ⑂ at all;
    /// - absent-from-pool rows — glyph-only badge, no number (#279), so
    ///   there is no displayed 0 for the filter to agree with.
    nonisolated public static func isHiddenByZeroWeightFilter(_ row: DeckAccountRow) -> Bool {
        guard let presentation = row.proxyWeightPresentation else { return false }
        return !presentation.absentFromPool && presentation.weight == 0
    }

    /// Issue #319: whether the CURRENT mode's rules would hide this row,
    /// master switch aside (the context menu needs the mode's verdict even
    /// while the eye has everything visible):
    /// - By account: exactly the manual hides.
    /// - By remaining: manual wins both ways — an explicit `.hidden` hides
    ///   an account even when every enabled criterion passes, an explicit
    ///   `.shown` pins it visible even when an enabled criterion fails; only
    ///   override-free rows fall to the independent-criteria rule.
    /// - By zero weightings: exactly `isHiddenByZeroWeightFilter` (#317's
    ///   predicate, not a fork); manual overrides are ignored, matching
    ///   the disabled context-menu line.
    public func hiddenUnderCurrentMode(_ row: DeckAccountRow, now: Date) -> Bool {
        switch hideMode {
        case .byAccount:
            return manuallyHiddenAccountIDs.contains(row.id)
        case .byRemaining:
            switch manualVisibility(for: row.id) {
            case .hidden: return true
            case .shown: return false
            case nil:
                return !Self.isVisibleByRemainingFilter(
                    row,
                    threshold: hideRemainingThreshold,
                    thresholdEnabled: hideRemainingThresholdEnabled,
                    renewingSoonEnabled: hideRenewingSoonEnabled,
                    horizon: hideResetsHorizon,
                    now: now)
            }
        case .byZeroWeightings:
            return Self.isHiddenByZeroWeightFilter(row)
        }
    }

    /// Whether the hide/show system actually hides this row right now —
    /// the render path's predicate: master switch, then the mode.
    public func isRowHidden(_ row: DeckAccountRow, now: Date) -> Bool {
        hideShowEnabled && hiddenUnderCurrentMode(row, now: now)
    }

    /// Issue #319: whether the current settings are actually hiding at
    /// least one row of this state — drives the footer eye's glyph
    /// (eye.slash only while something is really hidden; the armed-but-
    /// empty default keeps the plain eye). Derived from the FULL row set
    /// (review F3): `columns(for:)` drops unknown-provider rows, so a
    /// hidden unknown-provider row in single-column layout would leave
    /// the glyph dishonest if this read the columns.
    public func isHidingAnyRow(state: DeckState, now: Date = Date()) -> Bool {
        guard hideShowEnabled else { return false }
        return rows(for: state, now: now).contains { isRowHidden($0, now: now) }
    }

    /// Applies the hide/show system to already-derived rows; identity when
    /// the master switch is OFF.
    func applyingHideShowFilter(_ rows: [DeckAccountRow], now: Date) -> [DeckAccountRow] {
        guard hideShowEnabled else { return rows }
        return rows.filter { !isRowHidden($0, now: now) }
    }

    // MARK: No-op eye clicks explain themselves (issue #321)

    /// Issue #321 (Tim's field finding on 0.4.2 at fresh defaults): clicking
    /// the footer eye in the armed-but-empty default changes nothing on
    /// screen — to a new user the feature looks broken. The settled design
    /// (grilling record on the issue): every eye click that changes nothing
    /// visible gets a small anchored callout on the eye explaining WHY, in
    /// mode-honest copy — forever, no seen-it state. The rejected
    /// alternative (dimming/disabling the eye on a would-be no-op) must not
    /// come back: it hurts discoverability.
    ///
    /// By remaining's four configuration-aware lines are #330 drafts in the
    /// same quiet register; they deliberately say what is hidden rather than
    /// claiming unknown values satisfy a numeric criterion.
    nonisolated public static func eyeNoOpCalloutCopy(
        for mode: DeckHideMode,
        remainingThresholdEnabled: Bool = true,
        remainingThreshold: DeckRemainingThreshold = .five,
        renewingSoonEnabled: Bool = true,
        resetsHorizon: DeckResetsHorizon = .oneDay
    ) -> String {
        switch mode {
        case .byAccount:
            return "Right-click any subscription to hide it."
        case .byRemaining:
            switch (remainingThresholdEnabled, renewingSoonEnabled) {
            case (true, true):
                return "No subscriptions are hidden by your \(remainingThreshold.displayName) "
                    + "remaining and \(resetsHorizon.filterAdjective) renewal filters."
            case (true, false):
                return "No subscriptions are hidden by your \(remainingThreshold.displayName) "
                    + "remaining filter."
            case (false, true):
                return "No subscriptions are hidden by your \(resetsHorizon.filterAdjective) "
                    + "renewal filter."
            case (false, false):
                return "No filters are active."
            }
        case .byZeroWeightings:
            return "No subscriptions are at zero weight right now."
        }
    }

    /// Whether flipping the master switch would change nothing visible:
    /// true exactly when NO row of the full row set is hidden under the
    /// current mode's rules. Computed from the SAME derivations the views
    /// render from (`DeckBuilder.rows` + `hiddenUnderCurrentMode`) — never a
    /// parallel predicate (#317's field failure was exactly a forked
    /// derivation disagreeing with the glyph). When no row is
    /// mode-hidden, both switch positions render the identical row set, no
    /// row dims for the peek, and even the eye glyph stays the plain eye —
    /// a genuinely invisible click. Conversely, ANY mode-hidden row makes
    /// the toggle visible somewhere: rows appear/disappear (or dim in the
    /// peek), and the glyph flips eye ↔ eye.slash. Keyed on the FULL row
    /// set (the #319 review-F3 discipline): a hidden unknown-provider row
    /// never renders in two-column layout, but it still flips the glyph
    /// via `isHidingAnyRow`, so that click is NOT a no-op and gets no
    /// callout. Symmetric by construction — the mode verdict ignores
    /// `hideShowEnabled` — so it reads the same before and after the flip.
    public func eyeToggleChangesNothingVisible(state: DeckState, now: Date = Date()) -> Bool {
        !rows(for: state, now: now).contains { hiddenUnderCurrentMode($0, now: now) }
    }

    /// The presented callout's text, or nil while none is up. Transient,
    /// in-memory only — never persisted (the callout fires on EVERY no-op
    /// click by design; there is no seen-it state to store).
    @Published public private(set) var eyeCalloutText: String?

    /// Bumped on every presentation so the view's ~4-second auto-dismiss
    /// timer restarts when a second no-op click lands while the callout is
    /// already up (same generation-keying idea as `usageCaptureGeneration`).
    @Published public private(set) var eyeCalloutGeneration = 0

    /// The footer eye's click path (issue #321): decide no-op-ness BEFORE
    /// the flip (the predicate is symmetric, but deciding first keeps the
    /// contract obvious), flip the master switch exactly as before, then
    /// present the mode-honest callout only when the click changed nothing
    /// visible. A click that DOES change rows never shows the callout — and
    /// clears any stale one, since the rows moving is the feedback.
    public func toggleHideShowSystemFromEye(state: DeckState?, now: Date = Date()) {
        let isNoOp = state.map { eyeToggleChangesNothingVisible(state: $0, now: now) } ?? false
        toggleHideShowSystem()
        if isNoOp {
            eyeCalloutText = Self.eyeNoOpCalloutCopy(
                for: hideMode,
                remainingThresholdEnabled: hideRemainingThresholdEnabled,
                remainingThreshold: hideRemainingThreshold,
                renewingSoonEnabled: hideRenewingSoonEnabled,
                resetsHorizon: hideResetsHorizon)
            eyeCalloutGeneration += 1
        } else {
            eyeCalloutText = nil
        }
    }

    /// Dismiss the callout unconditionally (an explicit interaction).
    public func dismissEyeCallout() {
        eyeCalloutText = nil
    }

    /// The auto-fade timeout's dismiss path: clears the callout only while
    /// the given generation is still the presented one. An expired timer
    /// from an OLDER presentation must never dismiss a newer callout
    /// (CodeRabbit on PR #322): the view's `.task(id:)` does cancel the old
    /// timer on a generation bump, but cancellation only propagates at the
    /// next view update — a continuation already enqueued on the main actor
    /// can run between the click that presented generation N+1 and the
    /// render pass that cancels generation N's task, with `Task.isCancelled`
    /// still false. The generation compare closes that window.
    public func dismissEyeCallout(ifGeneration generation: Int) {
        guard generation == eyeCalloutGeneration else { return }
        eyeCalloutText = nil
    }

    /// Binding-shaped setter for the view's `.popover(isPresented:)` — a
    /// dismissal (outside click, Escape: the "any interaction" rule) clears
    /// the callout; the popover machinery never presents through here.
    public func setEyeCalloutPresented(_ presented: Bool) {
        if !presented { eyeCalloutText = nil }
    }

    /// Issue #321 decision 5: the eye pulses subtly whenever hiding
    /// transitions none→some (the glyph flips plain→slash at the same
    /// moment) — every occurrence, no persisted flag. Bumped by
    /// `noteHidingAnyRow` on exactly that transition; the view animates the
    /// glyph once per bump.
    @Published public private(set) var eyePulseGeneration = 0

    /// The last hiding state the view reported, in-memory only. Nil until
    /// the first report: the very first observation is a BASELINE, never a
    /// transition — an app launching with rows already hidden must not
    /// pulse on its first render.
    private var lastNotedHidingAnyRow: Bool?

    /// The view feeds every rendered hiding state here (on appear and on
    /// change); a false→true transition bumps the pulse generation.
    public func noteHidingAnyRow(_ isHiding: Bool) {
        let previous = lastNotedHidingAnyRow
        lastNotedHidingAnyRow = isHiding
        if previous == false, isHiding {
            eyePulseGeneration += 1
        }
    }

    // MARK: Header notice dismissals (issue #302)

    /// Issue #302 (Tim, 2026-08-08): "anything that gets put into that
    /// space, I would like it to be dismissible." The kinds of persistent
    /// informational lines the header info space can render. Per-KIND
    /// dismissal by design: these lines are standing explanations, not
    /// one-off messages, so dismissing "the menu bar caption" means "I've
    /// understood what that number is — stop telling me", not "hide this
    /// particular percent". Raw values are the persistence format — never
    /// rename a case's raw value.
    ///
    /// Deliberately NOT here: live state that self-clears (daemon
    /// unreachable, install progress) and the #241 staged-update prompt,
    /// whose dismissal → passive badge is its own locked design.
    public enum DeckHeaderNotice: String, CaseIterable, Sendable {
        /// The #249 "Menu bar 36% — Studio · 5-hour limit" source caption.
        case menuBarSource
    }

    /// The dismissed kinds. App-local (UserDefaults, the #73 pattern),
    /// never synced to the daemon — which lines a user has read is a
    /// display preference. Dismissed means GONE: no residual chrome, and
    /// no re-enable UI (the caption's content survives in the source row's
    /// checkmark tooltip, so nothing is lost).
    @Published public private(set) var dismissedHeaderNotices: Set<DeckHeaderNotice>

    public func isHeaderNoticeDismissed(_ notice: DeckHeaderNotice) -> Bool {
        dismissedHeaderNotices.contains(notice)
    }

    public func dismissHeaderNotice(_ notice: DeckHeaderNotice) {
        guard !dismissedHeaderNotices.contains(notice) else { return }
        dismissedHeaderNotices.insert(notice)
        defaults.set(
            dismissedHeaderNotices.map(\.rawValue).sorted(),
            forKey: Self.dismissedHeaderNoticesDefaultsKey
        )
    }

    // MARK: GitHub star prompt (Tim, 2026-11-01)

    /// True while the once-ever star line should render (see
    /// `GitHubStarPrompt` for when it turns on).
    @Published public private(set) var showsGitHubStarPrompt: Bool = false

    /// Call once per deck open: counts the day and may turn the line on.
    public func noteDeckOpenedForStarPrompt(
        now: Date = Date(),
        roll: () -> Int = { Int.random(in: 0..<GitHubStarPrompt.chancePerOpen) }
    ) {
        let prompt = GitHubStarPrompt(defaults: defaults)
        prompt.deckOpened(now: now, roll: roll)
        showsGitHubStarPrompt = prompt.isShowing
    }

    /// Star clicked or line dismissed: it never shows again.
    public func finishGitHubStarPrompt() {
        GitHubStarPrompt(defaults: defaults).finish()
        showsGitHubStarPrompt = false
    }

    /// Tim directive 2026-08-02: on each popover open, cards whose headline
    /// moved since the PREVIOUS open glow briefly — "what changed since I
    /// last looked" at a glance. Number animation is permitted only when its
    /// rounded text already equals the committed headline. Captured once per
    /// open (`captureUsageChanges`); purely decorative state, never synced.
    @Published public private(set) var usageChangesByAccount: [String: DeckUsageChange] = [:]
    /// Bumped by every capture. Cards animate at most once per generation —
    /// a plain one-shot flag broke because MenuBarExtra window content can
    /// stay alive across opens, so per-card @State survives and a consumed
    /// flag silenced every later open's changes.
    @Published public private(set) var usageCaptureGeneration = 0
    private let changeTracker: DeckChangeTracker

    // MARK: Activation state (issue #6)

    /// Account currently mid-activation, or nil. One switch at a time.
    @Published public private(set) var activatingAccountID: String?
    /// Issue #100: ONE live activation-trouble record per provider key —
    /// the daemon's verbatim clobber-guard guidance (issue #55) or a generic
    /// failure, attached to the account whose attempt earned it. Single-slot
    /// BY DESIGN: activation runs one switch at a time and the roster shows
    /// one banner per provider section, so a stale record for one account
    /// must never linger and mask a newer failure on another — the exact
    /// mechanism behind issue #100's "clicked the radio, nothing happened".
    @Published private var activationTroubleByProvider: [String: ActivationTrouble] = [:]
    /// Issue #93: the daemon's informational `warnings` from the last
    /// verified-successful activation, keyed by provider activation key (one
    /// notice per provider — a newer switch supersedes the previous notice).
    /// Purely informational: the switch has already happened by the time the
    /// daemon attaches these, so they render as a calm post-activation
    /// notice, never a blocker. Cleared when the user dismisses the notice
    /// or the provider's next activation starts.
    @Published public private(set) var postActivationWarnings: [String: PostActivationWarnings] = [:]
    /// Optimistic ACTIVE override, keyed by provider key. While set, rows of
    /// that provider render the override target as active regardless of what
    /// the (still stale) daemon state says. Cleared on verified success
    /// (fresh state then agrees) or reverted on failure.
    @Published private var optimisticActive: [String: String] = [:]

    /// Called with the fresh, verified `DeckState` after a successful switch
    /// so the app can push it into `MenuBarStatusModel` without waiting for
    /// the next refresh tick.
    public var onVerifiedState: ((DeckState) -> Void)?

    // MARK: Codex profile move (issue #677)

    /// The holders the move is waiting on, or nil when the deck says
    /// nothing. Both the daemon's state field and a "Move now" answer reduce
    /// to this: either the move is still waiting on these (possibly unnamed)
    /// processes, or there is nothing to tell the user. An empty array is a
    /// real waiting state with no names, not a quiet one.
    @Published private var codexWaitingHolders: [String]?
    /// True while the POST is in flight. The button is disabled and reads
    /// "Moving…" for as long as this holds.
    @Published public private(set) var isMovingCodexProfiles = false
    /// The last "Move now" refusal or transport failure, shown after the
    /// waiting sentence. One at a time: a new attempt clears it.
    @Published private var codexMoveFailure: String?
    /// The launch-scoped "Codex profiles moved." line, raised only by a
    /// successful "Move now". Deliberately not persisted and never raised
    /// from a `done` state read: the daemon reports `done` for the rest of
    /// its life, and the deck has nothing left to say about it.
    @Published public private(set) var codexProfilesMovedNoticeVisible = false
    private var codexMovedNoticeDismissed = false

    /// Adopt the daemon's report from a fresh `/api/state`. A read that lands
    /// mid-move is ignored: it predates the answer the POST is about to give.
    public func applyCodexProfilesMigration(_ migration: CodexProfilesMigration?) {
        guard !isMovingCodexProfiles else { return }
        switch migration?.status {
        case .deferred:
            codexWaitingHolders = migration?.holders ?? []
        case .done, nil:
            codexWaitingHolders = nil
            codexMoveFailure = nil
        }
    }

    /// The header's one gray line, or nil when the deck stays quiet.
    public var codexProfilesMigrationLine: String? {
        guard let codexWaitingHolders else { return nil }
        let sentence = CodexProfilesMigrationCopy.waitingSentence(holders: codexWaitingHolders)
        guard let codexMoveFailure else { return sentence }
        return "\(sentence) \(codexMoveFailure)"
    }

    /// Whether the "Move now" button renders at all. It needs a line to sit
    /// beside and a client to call.
    public var canMoveCodexProfiles: Bool {
        codexWaitingHolders != nil && codexMigrator != nil
    }

    /// The button's title: it says what it is doing while it does it.
    public var codexProfilesMoveTitle: String {
        isMovingCodexProfiles
            ? CodexProfilesMigrationCopy.movingTitle
            : CodexProfilesMigrationCopy.moveNowTitle
    }

    /// Run the move now. One attempt at a time; the daemon is the authority
    /// on what happened, so every branch here just adopts its answer.
    public func moveCodexProfilesNow() async {
        guard let codexMigrator, codexWaitingHolders != nil, !isMovingCodexProfiles else { return }
        isMovingCodexProfiles = true
        codexMoveFailure = nil
        defer { isMovingCodexProfiles = false }
        do {
            switch try await codexMigrator.migrateCodexProfiles() {
            case .moved:
                codexWaitingHolders = nil
                if !codexMovedNoticeDismissed { codexProfilesMovedNoticeVisible = true }
            case .deferred(let holders):
                codexWaitingHolders = holders
            case .notNeeded:
                codexWaitingHolders = nil
            }
        } catch {
            // The line stays: the move is still waiting, and the reason
            // belongs next to the thing it failed to do.
            codexMoveFailure = CodexProfilesMigrationCopy.failure(error.localizedDescription)
        }
    }

    /// Dismiss the moved notice for this launch. It never comes back, the
    /// same shape as the #269 background-service notice.
    public func dismissCodexProfilesMovedNotice() {
        codexProfilesMovedNoticeVisible = false
        codexMovedNoticeDismissed = true
    }

    public var thresholds: UsageThresholds
    private let defaults: UserDefaults
    private let activator: (any AccountActivating)?
    private let stateProvider: (any DeckStateProviding)?
    /// Issue #677: nil leaves the waiting line readable with no action, the
    /// honest state for a build with no daemon connection.
    private let codexMigrator: (any CodexProfilesMigrating)?
    /// Issue #771: the cards' "This week" graphs, read when one opens. Held
    /// here because every card already observes this model.
    public let weeklyGraph: WeeklyUsageGraphModel

    public init(
        thresholds: UsageThresholds = .default,
        defaults: UserDefaults = .standard,
        activator: (any AccountActivating)? = nil,
        stateProvider: (any DeckStateProviding)? = nil,
        codexMigrator: (any CodexProfilesMigrating)? = nil,
        historyProvider: (any UsageHistoryProviding)? = nil
    ) {
        self.thresholds = thresholds
        self.defaults = defaults
        self.activator = activator
        self.stateProvider = stateProvider
        self.codexMigrator = codexMigrator
        self.weeklyGraph = WeeklyUsageGraphModel(provider: historyProvider)
        self.changeTracker = DeckChangeTracker(defaults: defaults)
        self.layout = defaults.string(forKey: Self.layoutDefaultsKey)
            .flatMap(DeckLayout.init(rawValue:)) ?? .twoColumn
        self.sortOrder = defaults.string(forKey: Self.sortDefaultsKey)
            .flatMap(DeckSortOrder.init(rawValue:)) ?? .nextReset
        // Issue #178: absent keys read `.ascending` — every mode's default
        // direction is today's order until the user flips it.
        self.sortDirections = Dictionary(
            uniqueKeysWithValues: DeckSortOrder.allCases.compactMap { order in
                defaults.string(forKey: Self.sortDirectionDefaultsKey(for: order))
                    .flatMap(DeckSortDirection.init(rawValue:))
                    .map { (order, $0) }
            }
        )
        // Absent key reads false — the issue #73 default-off requirement.
        self.showAccountEmails = defaults.bool(forKey: Self.showEmailsDefaultsKey)
        // Issue #746: an absent key reads the pre-#746 switch, so an install
        // that led with the model window keeps doing so until the user
        // picks; a fresh install reads "Lowest window".
        self.leadWindow = defaults.string(forKey: Self.leadWindowDefaultsKey)
            .flatMap(DeckLeadWindow.init(rawValue:))
            ?? (defaults.bool(forKey: Self.preferModelWindowDefaultsKey) ? .modelWeekly : .lowest)
        self.leadWindowOverrides = (
            defaults.dictionary(forKey: Self.leadWindowOverridesDefaultsKey) as? [String: String] ?? [:]
        ).compactMapValues(DeckLeadWindow.init(rawValue:))
        // Absent key reads false — the header toggle starts off, so a fresh
        // install's headline is whatever it was before issue #254.
        self.focusGeneralWeeklyHeadline = defaults.bool(forKey: Self.focusGeneralWeeklyDefaultsKey)
        // Issue #270: an ABSENT key reads `.frosted`, not `.clear` — existing
        // installs are meant to get the reduced transparency without touching
        // anything. An unrecognized value (a downgrade, a hand-edited plist)
        // also falls back to the default rather than to a blank window.
        self.glass = defaults.string(forKey: Self.glassDefaultsKey)
            .flatMap(DeckGlass.init(rawValue:)) ?? .default
        // Issue #319: the master switch defaults ON (absent key reads true —
        // the armed-but-empty default; nothing hides until a mode or manual
        // hide says so).
        self.hideShowEnabled = defaults.object(forKey: Self.hideShowEnabledDefaultsKey) == nil
            ? true
            : defaults.bool(forKey: Self.hideShowEnabledDefaultsKey)
        // Issue #319 migration: a 0.4.1 user who turned the eye toggle ON
        // was hiding zero-weight rows — the new system reproduces exactly
        // that as mode "By zero weightings" (master ON is the new default
        // anyway). The legacy key is read once here and never written
        // again; everyone else lands on the By-account default.
        let storedHideModeRawValue = defaults.string(forKey: Self.hideShowModeDefaultsKey)
        self.hideMode = storedHideModeRawValue
            .flatMap(DeckHideMode.init(rawValue:))
            ?? (defaults.bool(forKey: Self.hideZeroWeightDefaultsKey)
                ? .byZeroWeightings
                : .byAccount)
        // Issue #326: absent (including an upgrade from the old By-resets
        // mode) reads 5%. Unknown/hand-edited values also fall back safely.
        self.hideRemainingThreshold = DeckRemainingThreshold(rawValue: defaults.integer(
            forKey: Self.hideShowRemainingThresholdDefaultsKey
        )) ?? .five
        // Issue #330 migration: 0.4.4 had no threshold-enable key because
        // its threshold leg was structural. It therefore migrates ON. Write
        // that result for a literal stored By-remaining mode so the migrated
        // state is explicit and cannot drift with a future default change.
        let storedThresholdEnabled = defaults.object(
            forKey: Self.hideShowRemainingThresholdEnabledDefaultsKey)
        self.hideRemainingThresholdEnabled = storedThresholdEnabled == nil
            ? true
            : defaults.bool(forKey: Self.hideShowRemainingThresholdEnabledDefaultsKey)
        if storedThresholdEnabled == nil,
           storedHideModeRawValue == DeckHideMode.byRemaining.rawValue {
            defaults.set(true, forKey: Self.hideShowRemainingThresholdEnabledDefaultsKey)
        }
        // Reuse the exact 0.4.4 union sub-filter key as the independent
        // renewal criterion. An explicit false remains false; an absent key
        // retains 0.4.4's ON default for untouched installs.
        self.hideRenewingSoonEnabled = defaults.object(
            forKey: Self.hideShowRenewingSoonEnabledDefaultsKey
        ) == nil
            ? true
            : defaults.bool(forKey: Self.hideShowRenewingSoonEnabledDefaultsKey)
        // Absent key reads 24 hours (the grilled-design default). A stored
        // day count from the short-lived stepper migrates to its matching
        // dropdown case (1 day → 24 hours; out-of-range clamps first); an
        // unrecognized raw value falls back to the default.
        self.hideResetsHorizon = defaults.string(forKey: Self.hideShowResetsHorizonDefaultsKey)
            .flatMap(DeckResetsHorizon.init(rawValue:))
            ?? (defaults.object(forKey: Self.hideShowResetsDaysDefaultsKey) == nil
                ? .oneDay
                : DeckResetsHorizon.fromLegacyDays(
                    defaults.integer(forKey: Self.hideShowResetsDaysDefaultsKey)))
        // Absent keys read empty — nothing starts manually hidden or
        // pinned. Keyed to stable account ids, so an id no longer on the
        // roster is inert (and harmless) rather than shifting onto some
        // other row. Hidden wins if a hand-edited plist lists an id in
        // both sets (`manualVisibility` checks hidden first).
        self.manuallyHiddenAccountIDs = Set(
            defaults.stringArray(forKey: Self.hideShowManualHiddenDefaultsKey) ?? []
        )
        self.manuallyShownAccountIDs = Set(
            defaults.stringArray(forKey: Self.hideShowManualShownDefaultsKey) ?? []
        )
        // Issue #302: absent key reads empty — nothing starts dismissed.
        // Unrecognized raw values (a downgrade, a removed kind) are dropped
        // rather than crashing or resurrecting as some other notice.
        self.dismissedHeaderNotices = Set(
            (defaults.stringArray(forKey: Self.dismissedHeaderNoticesDefaultsKey) ?? [])
                .compactMap(DeckHeaderNotice.init(rawValue:))
        )
        // App launch counts as a usage day for the star prompt, so a user
        // who keeps the deck closed still accrues days while it runs.
        let starPrompt = GitHubStarPrompt(defaults: defaults)
        starPrompt.recordUsageDay()
        self.showsGitHubStarPrompt = starPrompt.isShowing
    }

    public func isExpanded(_ accountID: String) -> Bool {
        expandedAccountIDs.contains(accountID)
    }

    /// Call once per popover open, BEFORE the cards render: diffs the
    /// current state's binding windows against the snapshot stored at the
    /// previous open and publishes the changed cards. Rows are built with
    /// the same headline preference the deck renders with, so the diffed
    /// number is exactly the number on screen.
    public func captureUsageChanges(state: DeckState?, now: Date = Date()) {
        guard let state else {
            usageChangesByAccount = [:]
            return
        }
        usageChangesByAccount = changeTracker.capture(rows: rows(for: state, now: now))
        usageCaptureGeneration += 1
    }

    public func usageChange(for accountID: String) -> DeckUsageChange? {
        usageChangesByAccount[accountID]
    }

    public func toggleExpansion(of accountID: String) {
        if expandedAccountIDs.contains(accountID) {
            expandedAccountIDs.remove(accountID)
        } else {
            expandedAccountIDs.insert(accountID)
        }
    }

    /// Two-column mode content.
    public func columns(for state: DeckState, now: Date = Date()) -> [DeckColumn] {
        let cards = cards(for: state, now: now)
        return DeckBuilder.columns(rows: cards.rows, pageCards: cards.pageCards, sortOrder: sortOrder, direction: sortDirection)
        .map { column in
            // Issue #315/#319: filter LAST, after the activation override,
            // and remember how many rows it removed so the header count can
            // keep describing the whole roster.
            let rows = applyingActivation(column.rows)
            let visible = applyingHideShowFilter(rows, now: now)
            return DeckColumn(
                provider: column.provider,
                rows: visible,
                hiddenAccountCount: rows.count - visible.count,
                pageCards: column.pageCards
            )
        }
    }

    /// Single-column mode content (both providers interleaved by sort).
    public func interleavedRows(for state: DeckState, now: Date = Date()) -> [DeckAccountRow] {
        applyingHideShowFilter(
            applyingActivation(
                DeckBuilder.sorted(rows(for: state, now: now), by: sortOrder, direction: sortDirection)
            ),
            now: now
        )
    }

    /// Every card for this state, built once per state, settings and minute.
    /// One render reads the rows up to seven times (width, emptiness,
    /// columns, eye, footer), and each build parses every usage timestamp;
    /// rebuilding per read made clicks lag. Within the minute, time-based
    /// copy ("Resets in", the "Week reset at" rollover line) can trail the
    /// clock by under a minute, but a shown window's reset passing always
    /// rebuilds, so its percent, colour and hide verdict flip on time.
    /// The usage page's own cards (#868) are built and kept with them.
    func cards(for state: DeckState, now: Date) -> DeckCards {
        let minute = (now.timeIntervalSince1970 / 60).rounded(.down)
        let key = CardsKey(
            state: state, thresholds: thresholds, leadWindow: leadWindow,
            leadWindowOverrides: leadWindowOverrides,
            preferGeneralWeeklyHeadline: focusGeneralWeeklyHeadline,
            minute: Int(minute)
        )
        if let cardsCache, cardsCache.key == key, now < cardsCache.validUntil { return cardsCache.cards }
        let cards = DeckCards(
            rows: DeckBuilder.rows(
                state: state, thresholds: thresholds, now: now,
                leadWindow: leadWindow, leadWindowOverrides: leadWindowOverrides,
                preferGeneralWeeklyHeadline: focusGeneralWeeklyHeadline
            ),
            pageCards: DeckBuilder.pageCards(
                state: state, thresholds: thresholds, now: now, leadWindow: leadWindow,
                preferGeneralWeeklyHeadline: focusGeneralWeeklyHeadline
            )
        )
        let nextMinute = Date(timeIntervalSince1970: (minute + 1) * 60)
        let windows = cards.rows.flatMap(\.windows) + cards.pageCards.flatMap(\.windows)
        let nextReset = windows.compactMap(\.resetsAt).filter { $0 > now }.min()
        cardsCache = (key, cards, min(nextReset ?? nextMinute, nextMinute))
        return cards
    }

    func rows(for state: DeckState, now: Date) -> [DeckAccountRow] {
        cards(for: state, now: now).rows
    }

    struct DeckCards {
        let rows: [DeckAccountRow]
        let pageCards: [DeckPageCardRow]
    }

    private struct CardsKey: Equatable {
        let state: DeckState
        let thresholds: UsageThresholds
        let leadWindow: DeckLeadWindow
        let leadWindowOverrides: [String: DeckLeadWindow]
        let preferGeneralWeeklyHeadline: Bool
        let minute: Int
    }

    private var cardsCache: (key: CardsKey, cards: DeckCards, validUntil: Date)?

    // MARK: - Activate (issue #6)

    /// Whether Activate can be offered at all (client + verifier wired in).
    public var canActivate: Bool {
        activator != nil && stateProvider != nil
    }

    public func activationError(for accountID: String) -> String? {
        activationTroubleByProvider.values
            .first { $0.accountID == accountID && $0.kind == .error }?.message
    }

    /// The daemon's one-time-migration guidance for a refused activation of
    /// this account (issue #55), or nil.
    public func blockedActivationGuidance(for accountID: String) -> String? {
        activationTroubleByProvider.values
            .first { $0.accountID == accountID && $0.kind == .guidance }?.message
    }

    /// Issue #100: the provider's live activation-trouble record, whichever
    /// account earned it. The roster's banner derivation uses this to keep a
    /// failure visible even when its account has since left the roster —
    /// the per-account lookups above can never find an orphaned record.
    public func activationTrouble(for provider: DeckProvider) -> ActivationTrouble? {
        activationTroubleByProvider[provider.rawValue]
    }

    /// Issue #93: the informational warnings from this provider's last
    /// activation, or nil when there is nothing to show.
    public func postActivationWarnings(for provider: DeckProvider) -> PostActivationWarnings? {
        postActivationWarnings[provider.rawValue]
    }

    /// Issue #93: the user acknowledged the notice — it never comes back for
    /// that activation (the next switch computes fresh warnings).
    public func dismissPostActivationWarnings(for provider: DeckProvider) {
        postActivationWarnings[provider.rawValue] = nil
    }

    /// One-click switch for a non-active account (Settings → Accounts since
    /// the 2026-07-19 spec amendment): flip the active checkmark
    /// optimistically, `POST …/activate`, then verify against a fresh
    /// `GET /api/state`; on any failure revert the flip and surface an
    /// inline error. The daemon owns the new-sessions-only semantics — this
    /// never touches running sessions and adds nothing beyond the call.
    ///
    /// Issue #61: the DB-active row is allowed back in when its activation
    /// is link-pending (blocked/unlinked/mismatched) — the Complete
    /// Activation affordance re-runs the same daemon activate to lay the
    /// symlink once the user has cleared the blocker.
    public func activate(_ row: DeckAccountRow) async {
        let key = Self.activationKey(for: row.account)
        // Issue #100: NO silent terminal states, and no STALE ones either.
        // A new attempt supersedes the provider's previous trouble record
        // immediately — every path below either succeeds (leaving no stale
        // record on screen) or re-records its own outcome. An attempt that
        // ends in "nothing happened" is the bug.
        activationTroubleByProvider[key] = nil
        guard activatingAccountID == nil else {
            // The roster disables activation controls while a switch runs,
            // so reaching here means a stale render raced an in-flight
            // switch. Say so instead of swallowing the click.
            activationTroubleByProvider[key] = ActivationTrouble(
                accountID: row.id,
                kind: .error,
                message: "Another activation is still running — try again once it finishes."
            )
            return
        }
        guard let activator, let stateProvider else {
            activationTroubleByProvider[key] = ActivationTrouble(
                accountID: row.id,
                kind: .error,
                message: "Activation isn't available — this build has no daemon connection."
            )
            return
        }
        guard !row.isActive || row.activationState.needsLinkCompletion else {
            // The app already believes this account is active with nothing
            // left to complete, so the click can only have come from a stale
            // render. Resync so the radio/marker snaps to the daemon's truth
            // (a no-op re-render when nothing actually changed); a failed
            // read surfaces like any other activation failure.
            do {
                let fresh = try await stateProvider.deckState()
                onVerifiedState?(fresh)
            } catch {
                activationTroubleByProvider[key] = ActivationTrouble(
                    accountID: row.id,
                    kind: .error,
                    message: Self.activationMessage(for: error)
                )
            }
            return
        }
        let previous = optimisticActive[key]
        postActivationWarnings[key] = nil // a new switch supersedes the old notice
        activatingAccountID = row.id
        optimisticActive[key] = row.id // optimistic flip — badge moves now
        defer { activatingAccountID = nil }
        do {
            let outcome = try await activator.activateAccount(id: row.id)
            // Issue #93: once the POST returned, the daemon has flipped —
            // record its informational warnings NOW, before verification,
            // so a later verification failure can't swallow an honest
            // heads-up about running unpinned sessions.
            if !outcome.warnings.isEmpty {
                postActivationWarnings[key] = PostActivationWarnings(
                    accountID: row.id,
                    warnings: outcome.warnings
                )
            }
            let fresh = try await stateProvider.deckState()
            guard fresh.accounts.first(where: { $0.id == row.id })?.isDefault == true else {
                throw DeckActivationError.verificationFailed
            }
            // Verified: the fresh state carries the badge itself, so the
            // override can go before the state is pushed to the UI.
            optimisticActive[key] = nil
            // A click raced against THIS flight may have recorded "still
            // running" trouble mid-flight — the verified success supersedes
            // it, same no-stale-record principle as the top-of-attempt clear.
            activationTroubleByProvider[key] = nil
            onVerifiedState?(fresh)
        } catch {
            optimisticActive[key] = previous // revert the flip
            if let guidance = Self.blockedGuidance(for: error) {
                // Issue #55: the clobber-guard refusal is guidance, not a
                // generic failure — the daemon's message renders VERBATIM
                // in a prominent inline alert near the row.
                activationTroubleByProvider[key] = ActivationTrouble(
                    accountID: row.id, kind: .guidance, message: guidance
                )
            } else {
                activationTroubleByProvider[key] = ActivationTrouble(
                    accountID: row.id, kind: .error, message: Self.activationMessage(for: error)
                )
            }
        }
    }

    /// The daemon's verbatim guidance when activation hit the clobber guard
    /// (`code: "active-link-blocked"`), nil for every other failure.
    nonisolated static func blockedGuidance(for error: Error) -> String? {
        guard case DaemonClientError.daemonCodedError(let message, let code, _, _) = error,
              code == DaemonClientError.activeLinkBlockedCode
        else { return nil }
        return message
    }

    /// Issue #228 safety net: drop any optimistic override that a fresh
    /// daemon state CONTRADICTS while no activation is in flight. On every
    /// normal path the flight itself clears the override (verified success)
    /// or reverts it (any failure), so a surviving contradicted override is
    /// a leak — and an optimistic ✓ the daemon disowns must never outlive
    /// the attempt that painted it. Called with each fresh state the app
    /// applies; a mid-flight refresh is left alone (the stale daemon state
    /// hasn't caught up with the switch yet — that is what the override is
    /// FOR).
    public func reconcileActivation(with state: DeckState) {
        guard activatingAccountID == nil, !optimisticActive.isEmpty else { return }
        for key in Self.staleOptimisticKeys(optimisticActive, state: state) {
            optimisticActive[key] = nil
        }
    }

    /// The override entries the given daemon state contradicts: the target
    /// account is missing or not the provider's default. Pure so the
    /// reconcile rule is directly unit-testable.
    nonisolated static func staleOptimisticKeys(
        _ overrides: [String: String],
        state: DeckState
    ) -> [String] {
        overrides.compactMap { key, target in
            state.accounts.first(where: { $0.id == target })?.isDefault == true ? nil : key
        }
    }

    /// Rows with the optimistic ACTIVE override applied: within an
    /// overridden provider, exactly the target row is active.
    func applyingActivation(_ rows: [DeckAccountRow]) -> [DeckAccountRow] {
        guard !optimisticActive.isEmpty else { return rows }
        return rows.map { row in
            guard let target = optimisticActive[Self.activationKey(for: row.account)] else { return row }
            var row = row
            row.isActive = row.id == target
            return row
        }
    }

    /// Override scope key: one active account per provider (spec "Active
    /// semantics"), so overrides are keyed by the daemon's provider string.
    static func activationKey(for account: DeckAccount) -> String {
        DeckProvider.from(account.provider)?.rawValue ?? account.provider.lowercased()
    }

    static func activationMessage(for error: Error) -> String {
        switch error {
        case DeckActivationError.verificationFailed:
            return "Switch not confirmed — the daemon still reports the previous subscription."
        case DaemonClientError.daemonError(let message, _),
             DaemonClientError.daemonCodedError(let message, _, _, _):
            return "Couldn't activate: \(message)"
        default:
            return "Couldn't activate: \(error.localizedDescription)"
        }
    }
}
