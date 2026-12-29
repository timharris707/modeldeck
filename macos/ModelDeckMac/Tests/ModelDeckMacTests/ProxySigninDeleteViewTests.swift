import AppKit
import SwiftUI
import Testing
import ModelDeckMacCore
@testable import ModelDeckMac

/// Decision 0047: the old Claude sign-ins in Settings, on the real view. It
/// sits in an offscreen window that is never ordered front, and its buttons
/// are pressed the way VoiceOver presses them.
@MainActor
struct ProxySigninDeleteViewTests {
    private nonisolated static let work = ProxyClaudeSignin(file: "claude-work@example.com.json", email: "work@example.com")
    private static let delete = "Delete the old Claude sign-in for work@example.com"

    private final class Store: ManagedProxyOnboardingStoring, @unchecked Sendable {
        var choice: ManagedProxyOnboardingChoice?
        var adoptedSupervision: ExternalProxySupervision?
        var restorePending = false
        init(_ choice: ManagedProxyOnboardingChoice) { self.choice = choice }
    }

    private actor Signins: ProxyClaudeSigninServing {
        private(set) var deleted: [ProxyClaudeSignin] = []
        func proxyClaudeSignins() async throws -> [ProxyClaudeSignin] { deleted.isEmpty ? [work] : [] }
        func deleteProxyClaudeSignin(
            _ signin: ProxyClaudeSignin, choice: ManagedProxyOnboardingChoice
        ) async throws -> [ProxyClaudeSignin] {
            deleted.append(signin)
            return []
        }
    }

    private struct NothingRuns: ManagedProxyProcessControlling, ManagedProxyHealthProbing, ManagedProxyConfigWriting {
        func start(executable: URL, configFile: URL, workingDirectory: URL) throws -> ManagedProxyProcessToken {
            throw CancellationError()
        }
        func isRunning(_ token: ManagedProxyProcessToken) -> Bool { false }
        func stop(_ token: ManagedProxyProcessToken) async {}
        func probeProxy() async -> Bool { false }
        func ensureConfig(paths: ManagedProxyPaths, port: Int) throws -> URL { paths.configFile }
    }

    private func window(_ choice: ManagedProxyOnboardingChoice, _ signins: Signins, using: [String] = [], clientKeys: Int = 0) async -> NSWindow {
        let nothing = NothingRuns()
        let model = ManagedProxyOnboardingModel(dependencies: .init(
            store: Store(choice), signins: signins, uid: 501, stopManagedProxy: {}
        ))
        await model.loadClaudeSignins()
        let proxy = ManagedProxyModel(dependencies: .init(
            bundle: ManagedProxyBundle(binaryURL: URL(fileURLWithPath: "/fixture/cliproxyapi")),
            paths: ManagedProxyPaths(configDirectory: URL(fileURLWithPath: "/tmp/modeldeck-tests-never-written")),
            process: nothing, health: nothing, config: nothing
        ))
        let facts = DeckManagedProxy(
            needed: !using.isEmpty || clientKeys > 0, otherThanClaude: false,
            claudeStillUsing: using, claudeSignins: 1, clientKeys: clientKeys
        )
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 520, height: 520),
            styleMask: [.borderless], backing: .buffered, defer: false
        )
        window.contentView = NSHostingView(rootView: Form {
            ManagedProxySection(model: model, proxyModel: proxy, facts: facts, onSigninsChanged: {})
        }.formStyle(.grouped))
        // What VoiceOver sets; without it SwiftUI builds no spoken elements.
        NSApplication.shared.setValue(true, forKey: "accessibilityEnhancedUserInterface")
        await settle(window)
        return window
    }

    private func settle(_ window: NSWindow) async {
        for _ in 0..<5 {
            window.contentView?.layoutSubtreeIfNeeded()
            try? await Task.sleep(for: .milliseconds(20))
        }
    }

    private func buttons(_ element: NSObject?) -> [(label: String, element: NSObject)] {
        guard let element else { return [] }
        let children = (element.value(forKey: "accessibilityChildren") as? [NSObject] ?? []).flatMap { buttons($0) }
        guard element.value(forKey: "accessibilityRole") as? String == NSAccessibility.Role.button.rawValue,
              let label = element.value(forKey: "accessibilityLabel") as? String else { return children }
        return children + [(label, element)]
    }

    private func texts(_ element: NSObject?) -> [String] {
        guard let element else { return [] }
        return (element.value(forKey: "accessibilityChildren") as? [NSObject] ?? []).flatMap { texts($0) }
            + [element.value(forKey: "accessibilityValue") as? String].compactMap { $0 }
    }

    private func labels(_ window: NSWindow) -> [String] { buttons(window.contentView).map(\.label) }

    private func press(_ label: String, in window: NSWindow) async throws {
        let button = try #require(buttons(window.contentView).first { $0.label == label }?.element, "no button \(label)")
        let press = NSSelectorFromString("accessibilityPerformPress")
        typealias Press = @convention(c) (NSObject, Selector) -> Bool
        #expect(unsafeBitCast(button.method(for: press), to: Press.self)(button, press))
        await settle(window)
    }

    @Test("TRIPWIRE delete-asks-first: Delete only asks, Keep It deletes nothing, Delete Sign-in deletes that one")
    func deleteAsksFirst() async throws {
        let signins = Signins()
        let window = await window(.managedEnabled, signins)
        try await press(Self.delete, in: window)
        #expect(await signins.deleted.isEmpty)
        try await press(ManagedProxyOnboardingCopy.deleteCancelTitle, in: window)
        #expect(await signins.deleted.isEmpty)
        #expect(labels(window).contains(Self.delete))

        try await press(Self.delete, in: window)
        try await press(ManagedProxyOnboardingCopy.deleteConfirmTitle, in: window)
        #expect(await signins.deleted == [Self.work])
        #expect(!labels(window).contains(Self.delete))
    }

    @Test("the question warns that another computer may still use the proxy, only when a key for one is out")
    func warnsAboutOtherComputers() async throws {
        let warning = "Another computer or tool may still use this proxy. If it sends Claude through it, that stops working."
        for keys in [0, 1] {
            let window = await window(.managedEnabled, Signins(), clientKeys: keys)
            try await press(Self.delete, in: window)
            let question = try #require(texts(window.contentView).first { $0.contains("It is gone for good") })
            #expect(question.contains(warning) == (keys > 0))
        }
    }

    @Test("no Delete while a Claude subscription still uses the proxy, nor for a proxy ModelDeck did not set up")
    func noDeleteOffered() async {
        let inUse = labels(await window(.managedEnabled, Signins(), using: ["Work"]))
        #expect(inUse.contains(ManagedProxyOnboardingCopy.stopManagingTitle), "the section is there")
        #expect(!inUse.contains(Self.delete))
        for choice: ManagedProxyOnboardingChoice in [.adopted, .coexist, .managedDeclined] {
            #expect(!labels(await window(choice, Signins())).contains(Self.delete), "\(choice)")
        }
    }
}
