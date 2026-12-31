import Foundation
import Observation

/// Transport seam for the settings document; `DaemonClient` conforms and
/// tests stub it.
public protocol SettingsSyncing: Sendable {
    func fetchSettings() async throws -> DaemonSettings
    func pushSettings(_ patch: DaemonSettingsPatch) async throws -> DaemonSettings
}

extension DaemonClient: SettingsSyncing {
    public func fetchSettings() async throws -> DaemonSettings {
        try await settings()
    }

    public func pushSettings(_ patch: DaemonSettingsPatch) async throws -> DaemonSettings {
        try await saveSettings(patch)
    }
}

/// The Settings window's source of truth. The daemon owns the settings
/// document (`GET/PUT /api/settings`); this model loads it at launch, PUTs
/// partial patches as the user edits, adopts the daemon's merged response,
/// and re-broadcasts every accepted document through `onApply` so the running
/// models (popover layout/sort, refresh cadence, thresholds, notifications)
/// update live. On a failed save nothing is applied — the UI keeps showing
/// the last daemon-confirmed values plus an inline error.
@MainActor
public final class SettingsSyncModel: ObservableObject {
    @Published public private(set) var settings: DaemonSettings = .defaults
    /// True once the first successful daemon load happened; until then
    /// `settings` are the typed defaults.
    @Published public private(set) var isLoaded = false
    @Published public private(set) var isSaving = false
    @Published public private(set) var lastError: String?

    /// Called with every daemon-confirmed document (initial load and each
    /// successful save). The app wires this to the live models.
    public var onApply: ((DaemonSettings) -> Void)?

    private let sync: any SettingsSyncing

    public init(sync: any SettingsSyncing) {
        self.sync = sync
    }

    /// Initial load from `GET /api/settings`. On failure the typed defaults
    /// stay in effect and the error is surfaced.
    public func load() async {
        do {
            let loaded = try await sync.fetchSettings()
            settings = loaded
            isLoaded = true
            lastError = nil
            onApply?(loaded)
        } catch {
            lastError = Self.message(for: error)
        }
    }

    /// PUT a partial patch; adopt and apply the daemon's merged response.
    /// No-ops on an empty patch. A patch arriving while a save is in flight
    /// is coalesced into `pendingPatch` and pushed right after — changes are
    /// never silently dropped.
    public func update(_ patch: DaemonSettingsPatch) async {
        guard !patch.isEmpty else { return }
        if isSaving {
            pendingPatch = pendingPatch.merging(patch)
            return
        }
        isSaving = true
        var next: DaemonSettingsPatch? = patch
        while let current = next {
            await push(current)
            next = pendingPatch.isEmpty ? nil : pendingPatch
            pendingPatch = DaemonSettingsPatch()
        }
        isSaving = false
    }

    /// Old-daemon tolerance: keys newer than the daemon's settings schema
    /// come back as "unknown setting: <key>". Each such key is stripped and
    /// the patch retried, so the rest of the change survives; a patch reduced
    /// to nothing is a successful no-op (that daemon has no behavior keyed on
    /// the field anyway). Covers the issue #90 provenance flag and the issue
    /// #123 menu bar pin.
    private static let strippableUnknownKeys: [(
        name: String,
        isPresent: (DaemonSettingsPatch) -> Bool,
        strip: (inout DaemonSettingsPatch) -> Void
    )] = [
        (
            "autoRefreshIntervalCustomized",
            { $0.autoRefreshIntervalCustomized != nil },
            { $0.autoRefreshIntervalCustomized = nil }
        ),
        (
            "menuBarAccountId",
            { $0.menuBarAccountId != nil },
            { $0.menuBarAccountId = nil }
        ),
        // Issue #238: pre-quiet-mode daemons don't know the show-when key.
        (
            "menuBarShowWhen",
            { $0.menuBarShowWhen != nil },
            { $0.menuBarShowWhen = nil }
        ),
        // Issue #242: pre-chip-labels daemons don't know the labels key.
        (
            "deckHealthLabels",
            { $0.deckHealthLabels != nil },
            { $0.deckHealthLabels = nil }
        ),
        // Issue #488: pre-#488 daemons don't know the shared pool-total
        // format key. Stripping it keeps the same patch's menu-bar suffix
        // write, so a 1.0.2-era daemon still round-trips the chosen format
        // through the pin grammar both surfaces read as the fallback.
        (
            "poolTotalFormat",
            { $0.poolTotalFormat != nil },
            { $0.poolTotalFormat = nil }
        ),
        // Issue #343: pre-analytics daemons don't know the feature flag —
        // and have no dashboard route the flag could open.
        (
            "usageAnalyticsEnabled",
            { $0.usageAnalyticsEnabled != nil },
            { $0.usageAnalyticsEnabled = nil }
        ),
    ]

    private func push(_ patch: DaemonSettingsPatch) async {
        var current = patch
        // One initial attempt plus at most one retry per strippable key.
        for _ in 0...Self.strippableUnknownKeys.count {
            do {
                let merged = try await sync.pushSettings(current)
                settings = merged
                isLoaded = true
                lastError = nil
                onApply?(merged)
                return
            } catch {
                let message = Self.message(for: error)
                guard message.localizedCaseInsensitiveContains("unknown setting"),
                      let rejected = Self.strippableUnknownKeys.first(where: {
                          $0.isPresent(current)
                              && message.localizedCaseInsensitiveContains($0.name)
                      })
                else {
                    lastError = message
                    return
                }
                rejected.strip(&current)
                guard !current.isEmpty else {
                    // The rejected key was the whole patch: successful no-op.
                    lastError = nil
                    return
                }
            }
        }
    }

    private var pendingPatch = DaemonSettingsPatch()

    // MARK: - Field updates (each a no-op when unchanged, so live-model
    // echoes — e.g. the popover's own layout picker — never loop).

    public func setProviderManaged(_ provider: DeckProvider, enabled: Bool) async {
        guard provider == .claude || provider == .codex else { return }
        await update(provider == .claude
            ? DaemonSettingsPatch(claudeManaged: enabled)
            : DaemonSettingsPatch(codexManaged: enabled))
    }

    public func setAutoRefreshEnabled(_ enabled: Bool) async {
        guard enabled != settings.autoRefreshEnabled else { return }
        await update(DaemonSettingsPatch(autoRefreshEnabled: enabled))
    }

    public func setAutoRefreshInterval(seconds: Int) async {
        // Issue #90: an interval-picker selection is user intent, so it
        // carries the provenance flag — even a re-pick of the stored value
        // counts while the flag is still false (that selection is exactly
        // what lifts the active-session cap for a user whose deliberate
        // choice equals the default). Once the daemon confirms the flag,
        // unchanged echoes return to no-ops, preserving echo-loop safety.
        guard seconds != settings.autoRefreshIntervalSeconds
            || !settings.autoRefreshIntervalCustomized else { return }
        await update(DaemonSettingsPatch(
            autoRefreshIntervalSeconds: seconds,
            autoRefreshIntervalCustomized: true
        ))
    }

    public func setPauseWhileActive(_ pause: Bool) async {
        guard pause != settings.pauseWhileActive else { return }
        await update(DaemonSettingsPatch(pauseWhileActive: pause))
    }

    public func setLayout(_ layout: DeckLayout) async {
        guard layout.rawValue != settings.layout else { return }
        await update(DaemonSettingsPatch(layout: layout.rawValue))
    }

    public func setDefaultSort(_ order: DeckSortOrder) async {
        // Provider grouping (issue #30) is a popover-local view mode: the
        // daemon's settings schema accepts only next-reset/lowest-remaining,
        // so it never syncs (UserDefaults persists it across launches).
        guard order != .provider else { return }
        guard order.rawValue != settings.defaultSort else { return }
        await update(DaemonSettingsPatch(defaultSort: order.rawValue))
    }

    public func setNotificationThreshold(percent: Int) async {
        guard percent != settings.notificationThresholdPercent else { return }
        await update(DaemonSettingsPatch(notificationThresholdPercent: percent))
    }

    /// Menu bar percent source: an account id pins the menu bar percentage
    /// to that account; "" returns to lowest-across-all-accounts.
    public func setMenuBarAccount(id: String) async {
        guard id != settings.menuBarAccountId else { return }
        await update(DaemonSettingsPatch(menuBarAccountId: id))
    }

    /// Issue #488: the ONE sum ↔ share choice for a provider's pool total,
    /// written by every flip surface (deck header click, Settings picker,
    /// menu bar right-click). One patch updates the shared `poolTotalFormat`
    /// key and — while the menu bar is showing this pool's total — rewrites
    /// the pin's 1.0.2 `|fmt:` suffix to match, so a downgraded build and
    /// the two surfaces can never disagree on the chosen format.
    public func setPoolTotalFormat(
        provider: DeckProvider, format: MenuBarPinResolver.TotalFormat
    ) async {
        var patch = DaemonSettingsPatch()
        let stored = MenuBarPinResolver.updatingPoolFormats(
            settings.poolTotalFormat, provider: provider, format: format
        )
        if stored != settings.poolTotalFormat {
            patch.poolTotalFormat = stored
        }
        if MenuBarPinResolver.totalProvider(settings.menuBarAccountId) == provider {
            let pin = MenuBarPinResolver.totalValue(provider: provider, format: format)
            if pin != settings.menuBarAccountId {
                patch.menuBarAccountId = pin
            }
        }
        await update(patch)
    }

    /// Issue #238: WHEN the menu bar shows its indicator ("Show it" —
    /// `MenuBarShowWhen` grammar; "" = always). Display-only: notifications
    /// keep watching every account.
    public func setMenuBarShowWhen(_ stored: String) async {
        guard stored != settings.menuBarShowWhen else { return }
        await update(DaemonSettingsPatch(menuBarShowWhen: stored))
    }

    /// Issue #242: the deck chip labels value ("Show health verdict labels"
    /// — `DeckHealthLabels` grammar; "" = dot only). Display-only: the
    /// chip's tooltip, detail popover, and VoiceOver summary are unaffected.
    public func setDeckHealthLabels(_ stored: String) async {
        guard stored != settings.deckHealthLabels else { return }
        await update(DaemonSettingsPatch(deckHealthLabels: stored))
    }

    /// Issue #343/#388: the usage-analytics kill switch ("Enable the usage
    /// analytics dashboard"). 0.4.6 defaults on; while off the daemon serves
    /// no dashboard route and the popover shows no menu item.
    public func setUsageAnalyticsEnabled(_ enabled: Bool) async {
        guard enabled != settings.usageAnalyticsEnabled else { return }
        await update(DaemonSettingsPatch(usageAnalyticsEnabled: enabled))
    }

    static func message(for error: Error) -> String {
        if case DaemonClientError.daemonError(let message, _) = error {
            return message
        }
        return error.localizedDescription
    }
}
