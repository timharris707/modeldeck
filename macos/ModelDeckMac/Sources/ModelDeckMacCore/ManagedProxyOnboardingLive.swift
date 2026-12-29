import Foundation

// Issue #422, decision 0047: production wiring for the managed proxy's saved
// choice. Constructed only by the app target.

/// UserDefaults-backed record of the choice an earlier version asked for,
/// plus the supervision adoption took over from (the restore steps' only
/// input about the user's own setup). The names are the ones that version
/// wrote.
public final class UserDefaultsManagedProxyOnboardingStore: ManagedProxyOnboardingStoring, @unchecked Sendable {
    private static let choiceKey = "managedProxyOnboardingChoice"
    private static let supervisionKey = "managedProxyAdoptedSupervision"
    private static let restorePendingKey = "managedProxyRestorePending"
    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    public var choice: ManagedProxyOnboardingChoice? {
        get {
            guard let raw = defaults.string(forKey: Self.choiceKey) else { return nil }
            return ManagedProxyOnboardingChoice(rawValue: raw)
        }
        set {
            if let newValue {
                defaults.set(newValue.rawValue, forKey: Self.choiceKey)
            } else {
                defaults.removeObject(forKey: Self.choiceKey)
            }
        }
    }

    public var adoptedSupervision: ExternalProxySupervision? {
        get {
            guard let data = defaults.data(forKey: Self.supervisionKey) else { return nil }
            return try? JSONDecoder().decode(ExternalProxySupervision.self, from: data)
        }
        set {
            guard let newValue, let data = try? JSONEncoder().encode(newValue) else {
                defaults.removeObject(forKey: Self.supervisionKey)
                return
            }
            defaults.set(data, forKey: Self.supervisionKey)
        }
    }

    public var restorePending: Bool {
        get { defaults.bool(forKey: Self.restorePendingKey) }
        set { defaults.set(newValue, forKey: Self.restorePendingKey) }
    }
}

extension ManagedProxyOnboardingModel.Dependencies {
    @MainActor
    public static func live(
        proxy: ManagedProxyModel,
        signins: any ProxyClaudeSigninServing,
        defaults: UserDefaults = .standard
    ) -> Self {
        .init(
            store: UserDefaultsManagedProxyOnboardingStore(defaults: defaults),
            signins: signins,
            stopManagedProxy: { [weak proxy] in await proxy?.stopManaging() }
        )
    }
}
