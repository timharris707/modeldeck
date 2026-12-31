import Foundation

/// The deck message for someone whose ModelDeck ran a proxy: it is gone, and
/// what to do about Codex. Shown until dismissed.
public enum BuiltInProxyRemovedNotice {
    public static let title = "ModelDeck no longer includes a proxy"
    public static let body = "If you never sent Codex or another tool through it, there's nothing to do. "
        + "If you did, that stops working once you restart this Mac. Until then the old copy keeps running "
        + "and using its saved sign-ins."
    public static let linkTitle = "What to do"
    public static let linkURL = URL(string: "https://github.com/timharris707/modeldeck/blob/main/docs/after-the-proxy.md")!

    /// Whether an earlier version saved a yes to running a proxy, or stopped
    /// one and still had restore steps to show. Read only: a rollback needs
    /// both values.
    static func applies(defaults: UserDefaults) -> Bool {
        ["managedEnabled", "adopted"].contains(defaults.string(forKey: "managedProxyOnboardingChoice"))
            || defaults.bool(forKey: "managedProxyRestorePending")
    }
}
