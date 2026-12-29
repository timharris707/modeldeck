import Foundation
import Testing
@testable import ModelDeckMacCore

// Decision 0047: ModelDeck's own proxy winds down. Nobody is asked to set one
// up, one that nothing needs is never started, and the Claude sign-ins it no
// longer needs can be deleted one at a time. Issue #422's saved choice, launch
// rule and restore steps live on and are held here too.
//
// The start rule itself is tested with the lifecycle's fakes, in
// ManagedProxyTests.swift.

// MARK: - Fakes

private final class FakeStore: ManagedProxyOnboardingStoring, @unchecked Sendable {
    var choice: ManagedProxyOnboardingChoice?
    var adoptedSupervision: ExternalProxySupervision?
    var restorePending = false

    init(_ choice: ManagedProxyOnboardingChoice?, supervision: ExternalProxySupervision? = nil) {
        self.choice = choice
        adoptedSupervision = supervision
    }
}

private actor FakeSignins: ProxyClaudeSigninServing {
    private(set) var held: [ProxyClaudeSignin]
    private(set) var deletes: [(ProxyClaudeSignin, ManagedProxyOnboardingChoice)] = []
    private var refusal: String?

    init(_ held: [ProxyClaudeSignin] = []) { self.held = held }

    func refuse(_ message: String?) { refusal = message }

    func proxyClaudeSignins() async throws -> [ProxyClaudeSignin] { held }

    func deleteProxyClaudeSignin(
        _ signin: ProxyClaudeSignin, choice: ManagedProxyOnboardingChoice
    ) async throws -> [ProxyClaudeSignin] {
        deletes.append((signin, choice))
        if let refusal { throw DaemonClientError.daemonError(message: refusal, status: 409) }
        held.removeAll { $0 == signin }
        return held
    }
}

private let work = ProxyClaudeSignin(file: "claude-work@example.com.json", email: "work@example.com")
private let personal = ProxyClaudeSignin(file: "claude-personal@example.com.json", email: "personal@example.com")
private let launchd = ExternalProxySupervision.launchAgent(label: "com.example.cliproxyapi", plistPath: "/p.plist")
private let allChoices: [ManagedProxyOnboardingChoice?] = [nil, .adopted, .coexist, .managedEnabled, .managedDeclined]

@MainActor
private func makeModel(
    _ store: FakeStore,
    signins: FakeSignins = FakeSignins(),
    onStop: @escaping @MainActor () -> Void = {}
) -> ManagedProxyOnboardingModel {
    ManagedProxyOnboardingModel(dependencies: .init(
        store: store, signins: signins, uid: 501, stopManagedProxy: { onStop() }
    ))
}

private let packageSources = URL(fileURLWithPath: #filePath)
    .deletingLastPathComponent()   // ModelDeckMacCoreTests
    .deletingLastPathComponent()   // Tests
    .deletingLastPathComponent()   // ModelDeckMac
    .appendingPathComponent("Sources")

// MARK: - Nobody is asked, nothing starts by itself

@Suite("Decision 0047 — no first-launch question")
struct NoFirstLaunchQuestionTests {
    @Test("nothing starts for anyone who has not said yes, at any launch")
    func neverSilentOn() {
        #expect(!managedProxyMayRunAtLaunch(recordedChoice: nil))
        #expect(!managedProxyMayRunAtLaunch(recordedChoice: .managedDeclined))
        #expect(!managedProxyMayRunAtLaunch(recordedChoice: .coexist))
        #expect(managedProxyMayRunAtLaunch(recordedChoice: .managedEnabled))
        #expect(managedProxyMayRunAtLaunch(recordedChoice: .adopted))
    }

    @Test("no saved choice shows nothing: no section, no glyph, no notice, no Start")
    func noChoiceShowsNothing() {
        let facts = DeckManagedProxy(needed: true, otherThanClaude: true)
        #expect(!ManagedProxyOnboardingCopy.settingsSectionShown(available: true, choice: nil, facts: facts, restoring: false))
        for phase: ManagedProxyModel.Phase in [.idle, .stopped, .externalInstanceDetected, .failed("placeholder")] {
            #expect(ProxyCoexistNotice.display(phase: phase, choice: nil) == .silent)
        }
        #expect(!builtInProxyEndingNoticeShown(choice: nil, role: .host, facts: facts))
        #expect(!managedProxyStartOffered(recordedChoice: nil, needed: true))
    }

    /// The question, the takeover of a running proxy and the switch that
    /// turned one on are gone: no code records a yes any more.
    @Test("TRIPWIRE no-new-managed-proxy: nothing in the app records a yes")
    func nothingSetsAProxyUp() throws {
        let files = try #require(FileManager.default.enumerator(at: packageSources, includingPropertiesForKeys: nil))
            .compactMap { $0 as? URL }.filter { $0.pathExtension == "swift" }
        #expect(files.count > 50, "the scan must not pass on nothing")
        for file in files {
            let source = try String(contentsOf: file, encoding: .utf8)
            for yes in [#"choice\s*=\s*\.(managedEnabled|adopted)\b"#, #"choice\s*=[^=\n]*[?:]\s*\.(managedEnabled|adopted)\b"#] {
                #expect(source.range(of: yes, options: .regularExpression) == nil,
                        "TRIPWIRE no-new-managed-proxy: \(file.lastPathComponent) sets a managed proxy up")
            }
        }
    }
}

// MARK: - The facts

@Suite("Decision 0047 — /api/state.managedProxy decodes tolerantly")
struct ManagedProxyFactsDecodingTests {
    private func state(_ managedProxy: String?) throws -> DeckState {
        let extra = managedProxy.map { #", "managedProxy": \#($0)"# } ?? ""
        let json = #"{"accounts": [{"id": "a1", "provider": "claude", "label": "Work", "enabled": true, "isDefault": true}], "usage": []\#(extra)}"#
        return try JSONDecoder().decode(DeckState.self, from: Data(json.utf8))
    }

    @Test("the daemon's facts decode")
    func decodes() throws {
        let decoded = try state(#"{"baseUrl": "http://127.0.0.1:1", "needed": false, "otherThanClaude": false, "claudeStillUsing": [], "claudeUnreadable": [], "claudeSignins": 2, "clientKeys": 0}"#)
        #expect(decoded.managedProxy == DeckManagedProxy(needed: false, otherThanClaude: false, claudeSignins: 2))
        #expect(!decoded.managedProxyNeeded)
        let busy = try state(#"{"needed": true, "otherThanClaude": null, "claudeStillUsing": ["Work"], "claudeUnreadable": ["Side"], "claudeSignins": 0, "clientKeys": 3}"#)
        #expect(busy.managedProxy == DeckManagedProxy(
            needed: true, claudeStillUsing: ["Work"], claudeUnreadable: ["Side"], clientKeys: 3
        ))
    }

    /// The proxy must not go down on a guess: only a plain `false` counts.
    @Test("an older daemon, a remote pool and a malformed answer all read as needed")
    func unclearIsNeeded() throws {
        for answer in [nil, "{}", "null", #""no""#, #"{"needed": null}"#, #"{"needed": "false"}"#, #"{"needed": 0}"#] {
            let decoded = try state(answer)
            #expect(decoded.managedProxyNeeded, "\(answer ?? "no block")")
            #expect(decoded.accounts.map(\.id) == ["a1"], "\(answer ?? "no block") must not cost the rest of the state")
        }
    }
}

// MARK: - Settings text

@Suite("Decision 0047 — Settings says what is true")
struct ManagedProxySettingsTextTests {
    private func text(
        _ choice: ManagedProxyOnboardingChoice?,
        _ phase: ManagedProxyModel.Phase = .running,
        _ facts: DeckManagedProxy? = DeckManagedProxy(needed: true, otherThanClaude: true),
        role: ProxyRole = .host
    ) -> String {
        ManagedProxyOnboardingCopy.settingsLines(choice: choice, role: role, phase: phase, facts: facts).joined(separator: "\n")
    }

    @Test("running or not comes from the lifecycle, for both ways it came to be managed")
    func runningOrNot() {
        for choice: ManagedProxyOnboardingChoice in [.adopted, .managedEnabled] {
            #expect(text(choice, .running).hasPrefix("ModelDeck's proxy is running on this Mac.\n"))
            #expect(text(choice, .failed("placeholder")).hasPrefix("ModelDeck's proxy is not running.\n"))
            #expect(text(choice, .notNeeded).hasPrefix("ModelDeck's proxy is not running, and ModelDeck no longer starts it.\n"))
            #expect(text(choice, .externalInstanceDetected).contains("ModelDeck has not started it since the app last opened"))
            let done = DeckManagedProxy(needed: false, otherThanClaude: false)
            #expect(text(choice, .running, done).contains("Once it stops, ModelDeck won't start it again."))
        }
    }

    @Test("Claude subscriptions are counted and named; an unreadable one is not called unused")
    func claudeUse() {
        func facts(_ using: [String], unreadable: [String] = []) -> DeckManagedProxy {
            DeckManagedProxy(needed: true, otherThanClaude: false, claudeStillUsing: using, claudeUnreadable: unreadable)
        }
        #expect(text(.managedEnabled, .running, facts([])).contains("No Claude subscription here uses it."))
        #expect(text(.managedEnabled, .running, facts(["Work"])).contains("1 Claude subscription still goes through a proxy on this Mac: Work."))
        #expect(text(.managedEnabled, .running, facts(["Personal", "Work"])).contains("2 Claude subscriptions still go through a proxy on this Mac: Personal and Work."))
        let unreadable = text(.managedEnabled, .running, facts([], unreadable: ["Side"]))
        #expect(unreadable.contains("couldn't read the Claude settings of Side"))
        #expect(!unreadable.contains("No Claude subscription"))
        // An older background service says nothing about it.
        let older = text(.managedEnabled, .running, DeckManagedProxy())
        #expect(older.contains("couldn't tell whether a Claude subscription uses it") && !older.contains("No Claude subscription"))
        #expect(text(.coexist, .externalInstanceDetected, facts(["Work"])).contains("1 Claude subscription still goes through"))
    }

    @Test("what else is in it: yes, no and 'couldn't tell' are three different sentences")
    func whatElse() {
        #expect(text(.adopted, .running, DeckManagedProxy(otherThanClaude: true)).contains("holds sign-ins or API keys other than Claude's"))
        #expect(text(.adopted, .running, DeckManagedProxy(otherThanClaude: false)).contains("Nothing other than Claude is in the proxy."))
        #expect(text(.adopted, .running, DeckManagedProxy()).contains("couldn't tell what else"))
        #expect(text(.adopted, .running, DeckManagedProxy(clientKeys: 1)).contains("1 key for it is still registered"))
        #expect(text(.adopted, .running, DeckManagedProxy(clientKeys: 2)).contains("2 keys for it are still registered"))
    }

    @Test("the next version removes it; the way to keep a proxy is told to whoever may need one")
    func ending() {
        let ending = "The next version of ModelDeck removes this proxy."
        let way = "choose Stop Managing, then run your own CLIProxyAPI"
        #expect(text(.managedEnabled, .running, DeckManagedProxy(otherThanClaude: true)).contains("\(ending) To keep sending Codex"))
        #expect(text(.managedEnabled, .running, DeckManagedProxy()).contains(way))
        #expect(text(.managedEnabled, .running, DeckManagedProxy(otherThanClaude: false, clientKeys: 1)).contains(way))
        let done = text(.managedEnabled, .running, DeckManagedProxy(needed: false, otherThanClaude: false))
        #expect(done.hasSuffix(ending))
        #expect(!done.contains(way))
    }

    @Test("before the daemon has answered, only the lifecycle's own fact is said")
    func noFactsYet() {
        #expect(text(.managedEnabled, .running, nil) == "ModelDeck's proxy is running on this Mac.")
    }

    @Test("a proxy of the person's own is left alone, and the text says so")
    func coexist() {
        #expect(text(.coexist) == ManagedProxyOnboardingCopy.coexistReason)
        #expect(ManagedProxyOnboardingCopy.coexistReason.contains("never starts, stops or restarts it"))
        #expect(ManagedProxyOnboardingCopy.coexistReason.contains("\(ManagedProxyDefaults.port)"))
    }

    @Test("the section shows only where there is something to say")
    func sectionShown() {
        func shown(_ choice: ManagedProxyOnboardingChoice?, signins: Int = 0, restoring: Bool = false, available: Bool = true) -> Bool {
            ManagedProxyOnboardingCopy.settingsSectionShown(
                available: available, choice: choice, facts: DeckManagedProxy(claudeSignins: signins), restoring: restoring
            )
        }
        #expect(shown(.adopted) && shown(.managedEnabled) && shown(.coexist))
        #expect(!shown(.managedDeclined) && !shown(nil))
        // Names only, and the restore steps right after Stop Managing.
        #expect(shown(.managedDeclined, signins: 1) && shown(.managedDeclined, restoring: true))
        #expect(!shown(.managedEnabled, available: false))
    }

    @Test("Stop Managing says what stops working, what can't be undone, and what it leaves running")
    func stopQuestion() {
        func question(
            _ choice: ManagedProxyOnboardingChoice = .managedEnabled,
            _ phase: ManagedProxyModel.Phase = .running,
            _ facts: DeckManagedProxy? = DeckManagedProxy()
        ) -> String {
            ManagedProxyOnboardingCopy.stopManagingQuestion(choice: choice, phase: phase, facts: facts)
        }
        for text in [question(), question(.adopted, .notNeeded, nil)] {
            #expect(text.contains("Codex sent through it stops working"))
            #expect(text.contains("you can't turn it back on here"))
            #expect(!text.contains("Claude for") && !text.contains("restart") && !text.contains("sign-ins below"))
        }
        #expect(question(.adopted, .running, DeckManagedProxy(claudeStillUsing: ["Personal", "Work"])).contains("Claude for Personal and Work still goes through a proxy on this Mac, so it may stop too."))
        #expect(question(.adopted, .externalInstanceDetected).contains("keeps running until you restart this Mac"))
        // Only the choice that can delete them loses that by stopping.
        #expect(question(.managedEnabled, .running, DeckManagedProxy(claudeSignins: 1)).contains("can't be deleted from here afterwards"))
        #expect(!question(.adopted, .running, DeckManagedProxy(claudeSignins: 1)).contains("can't be deleted"))
    }

    @Test("no em dash and no 'account' in anything a person reads here")
    func plainWords() {
        let facts = [
            nil, DeckManagedProxy(), DeckManagedProxy(needed: false, otherThanClaude: false, clientKeys: 2),
            DeckManagedProxy(needed: true, otherThanClaude: true, claudeStillUsing: ["Work"], claudeUnreadable: ["Side"], claudeSignins: 2, clientKeys: 1),
        ]
        let phases: [ManagedProxyModel.Phase] = [
            .idle, .unavailable, .starting, .running, .stopped, .restarting(attempt: 1), .externalInstanceDetected,
            .failed("placeholder"), .notNeeded,
        ]
        var texts = [
            ManagedProxyOnboardingCopy.builtInProxyEnding, ManagedProxyOnboardingCopy.signinsInUse, ManagedProxyOnboardingCopy.signinsTitle,
            ManagedProxyOnboardingCopy.deleteQuestionTitle, ManagedProxyOnboardingCopy.deleteQuestion(work, clientKeys: 1),
            ManagedProxyOnboardingCopy.signinsLeftAlone([work, personal]), ProxyCoexistNotice.headline,
        ]
        for choice in allChoices {
            for facts in facts {
                for phase in phases {
                    texts.append(text(choice, phase, facts))
                    texts.append(ManagedProxyOnboardingCopy.stopManagingQuestion(choice: choice, phase: phase, facts: facts))
                }
            }
        }
        for supervision: ExternalProxySupervision? in [nil, .unknown, launchd, .plainProcess(pid: 1, command: "cliproxyapi")] {
            let steps = managedProxyRestoreInstructions(for: supervision, uid: 501)
            texts += [steps.headline, steps.note ?? ""]
        }
        for text in texts {
            #expect(!text.contains("—") && !text.lowercased().contains("account"), "\(text)")
        }
    }
}

// MARK: - The one-time notice

@Suite("Decision 0047 — the deck says once that the built-in proxy ends")
struct BuiltInProxyEndingNoticeTests {
    @Test("only for a proxy ModelDeck runs, on the pool host, that holds or may hold something other than Claude")
    func whoSeesIt() {
        let holds = DeckManagedProxy(needed: true, otherThanClaude: true)
        for choice in allChoices {
            let runsOurs = choice == .adopted || choice == .managedEnabled
            #expect(builtInProxyEndingNoticeShown(choice: choice, role: .host, facts: holds) == runsOurs)
        }
        #expect(!builtInProxyEndingNoticeShown(choice: .managedEnabled, role: .remote, facts: holds))
        // A proxy that keeps its sign-ins elsewhere: the daemon can't tell.
        #expect(builtInProxyEndingNoticeShown(choice: .adopted, role: .host, facts: DeckManagedProxy(needed: true)))
        // No answer yet, an older daemon, and a proxy with only Claude in it.
        for facts in [nil, DeckManagedProxy(), DeckManagedProxy(needed: true, otherThanClaude: false, claudeStillUsing: ["Work"])] {
            #expect(!builtInProxyEndingNoticeShown(choice: .managedEnabled, role: .host, facts: facts))
        }
    }
}

// MARK: - Old Claude sign-ins

@MainActor
@Suite("Decision 0047 — deleting an old Claude sign-in from the proxy")
struct ProxyClaudeSigninModelTests {
    @Test("the delete names one file and sends the saved choice; what is left comes back")
    func deletesOne() async {
        let signins = FakeSignins([personal, work])
        let model = makeModel(FakeStore(.managedEnabled), signins: signins)
        await model.loadClaudeSignins()
        #expect(model.claudeSignins == [personal, work])
        #expect(model.canDeleteSignins)
        await model.deleteClaudeSignin(work)
        #expect(model.claudeSignins == [personal])
        let deletes = await signins.deletes
        #expect(deletes.count == 1)
        #expect(deletes.first?.0 == work && deletes.first?.1 == .managedEnabled)
        #expect(model.signinError == nil)
    }

    @Test("TRIPWIRE delete-only-from-our-own-proxy: no other choice sends a delete")
    func otherChoicesNeverDelete() async {
        for choice in allChoices where choice != .managedEnabled {
            let signins = FakeSignins([work])
            let model = makeModel(FakeStore(choice), signins: signins)
            await model.loadClaudeSignins()
            #expect(!model.canDeleteSignins)
            await model.deleteClaudeSignin(work)
            #expect(await signins.deletes.isEmpty, "\(String(describing: choice))")
            #expect(model.claudeSignins == [work], "names are still listed")
        }
    }

    @Test("a refusal is shown in the daemon's words and the list stays")
    func refusalIsShown() async {
        let signins = FakeSignins([work])
        let model = makeModel(FakeStore(.managedEnabled), signins: signins)
        await model.loadClaudeSignins()
        await signins.refuse("placeholder refusal")
        await model.deleteClaudeSignin(work)
        #expect(model.signinError?.contains("placeholder refusal") == true)
        #expect(model.claudeSignins == [work])
        await signins.refuse(nil)
        await model.loadClaudeSignins()
        #expect(model.signinError == nil)
    }

    @Test("the question names the email and the file, and promises nothing it can't know")
    func question() {
        let text = ManagedProxyOnboardingCopy.deleteQuestion(work, clientKeys: 0)
        #expect(text.contains("work@example.com") && text.contains(work.file))
        #expect(text.contains("ModelDeck keeps no other copy"))
        #expect(text.contains("does not know whether the sign-in also ends at Anthropic"))
        #expect(!text.contains("Another computer"))
        // An unnamed one is told by its file.
        let unnamed = ProxyClaudeSignin(file: "claude-old.json", email: nil)
        #expect(ManagedProxyOnboardingCopy.deleteQuestion(unnamed, clientKeys: 0).contains("claude-old.json"))
        #expect(!ManagedProxyOnboardingCopy.deleteQuestion(unnamed, clientKeys: 0).contains("sign-in for"))
        #expect(ManagedProxyOnboardingCopy.signinsLeftAlone([unnamed, work]).contains("claude-old.json and work@example.com"))
    }
}

// MARK: - Restore steps and storage (issue #422)

@MainActor
@Suite("Issue #422 — 'stop managing' prints the concrete restore steps")
struct ManagedProxyRestoreTests {
    @Test("a launchd job comes back with bootstrap + kickstart in the user's own domain")
    func launchAgentRestoreSteps() {
        let steps = managedProxyRestoreInstructions(
            for: .launchAgent(label: "com.example.cliproxyapi",
                              plistPath: "/Users/x/Library/LaunchAgents/com.example.cliproxyapi.plist"),
            uid: 501
        )
        #expect(steps.steps == [
            "launchctl bootstrap gui/501 /Users/x/Library/LaunchAgents/com.example.cliproxyapi.plist",
            "launchctl kickstart -k gui/501/com.example.cliproxyapi",
        ])
        #expect(steps.clipboardText.contains("\n"))
        #expect(steps.note?.contains("~/.config/cliproxyapi") == true)
    }

    @Test("a hand-started proxy comes back with the command that was running")
    func plainProcessRestoreSteps() {
        let steps = managedProxyRestoreInstructions(
            for: .plainProcess(pid: 900, command: "cliproxyapi -config /Users/x/placeholder.yaml"),
            uid: 501
        )
        #expect(steps.steps == ["cliproxyapi -config /Users/x/placeholder.yaml"])
        #expect(steps.note?.contains("~/.config/cliproxyapi") == true)
    }

    @Test("nothing adopted means nothing to restore, said plainly, with the way to run one yourself")
    func nothingToRestore() {
        for supervision: ExternalProxySupervision? in [ExternalProxySupervision.unknown, nil] {
            let steps = managedProxyRestoreInstructions(for: supervision, uid: 501)
            #expect(steps.steps.isEmpty)
            #expect(steps.note?.contains("nothing to restore") == true)
            #expect(steps.note?.contains("run your own CLIProxyAPI") == true)
            #expect(steps.clipboardText.isEmpty)
        }
    }

    @Test("stop managing detaches and prints the adopted job's restore steps")
    func adoptedJob() async {
        var stops = 0
        let store = FakeStore(.adopted, supervision: launchd)
        let model = makeModel(store, onStop: { stops += 1 })
        #expect(model.restoreInstructions == nil)
        await model.stopManagingProxy()

        #expect(stops == 1)
        #expect(store.choice == .coexist)
        #expect(model.restoreInstructions?.steps == [
            "launchctl bootstrap gui/501 /p.plist",
            "launchctl kickstart -k gui/501/com.example.cliproxyapi",
        ])
    }

    // PR #433 review: .coexist claims the user runs their own proxy. An
    // install that adopted nothing would be lying about what's on the port.
    @Test("stop managing on a proxy ModelDeck set up itself records declined, not coexist")
    func nothingAdoptedRecordsDeclined() async {
        let store = FakeStore(.managedEnabled)
        let model = makeModel(store)
        await model.stopManagingProxy()
        #expect(store.choice == .managedDeclined)
        #expect(model.restoreInstructions?.steps.isEmpty == true)
    }

    /// The steps can ask for a restart of the Mac, so they must be there
    /// after one.
    @Test("Stop Managing goes away once ModelDeck's own proxy has stopped for good, but not for an adopted one")
    func stopOffered() {
        #expect(!managedProxyStopOffered(choice: .managedEnabled, phase: .notNeeded))
        #expect(managedProxyStopOffered(choice: .adopted, phase: .notNeeded))
        for phase in [ManagedProxyModel.Phase.running, .stopped, .externalInstanceDetected] {
            #expect(managedProxyStopOffered(choice: .managedEnabled, phase: phase))
            for choice in [ManagedProxyOnboardingChoice.coexist, .managedDeclined, nil] {
                #expect(!managedProxyStopOffered(choice: choice, phase: phase))
            }
        }
    }

    @Test("the restore steps stay across a relaunch until they are dismissed")
    func restoreStepsStay() async {
        let store = FakeStore(.adopted, supervision: launchd)
        await makeModel(store).stopManagingProxy()
        let relaunched = makeModel(store)
        #expect(relaunched.restoreInstructions?.steps.isEmpty == false)
        relaunched.dismissRestoreInstructions()
        #expect(relaunched.restoreInstructions == nil)
        #expect(makeModel(store).restoreInstructions == nil)
    }

    @Test("choice, adopted supervision and pending steps round-trip through UserDefaults")
    func storeRoundTrip() {
        let defaults = ScratchDefaults.make("onboarding")
        let store = UserDefaultsManagedProxyOnboardingStore(defaults: defaults)
        #expect(store.choice == nil && store.adoptedSupervision == nil && !store.restorePending)
        store.choice = .adopted
        store.adoptedSupervision = launchd
        store.restorePending = true

        let reopened = UserDefaultsManagedProxyOnboardingStore(defaults: defaults)
        #expect(reopened.choice == .adopted && reopened.adoptedSupervision == launchd && reopened.restorePending)
        // The names earlier versions wrote.
        #expect(defaults.string(forKey: "managedProxyOnboardingChoice") == "adopted")
        #expect(defaults.data(forKey: "managedProxyAdoptedSupervision") != nil)

        reopened.choice = nil
        reopened.adoptedSupervision = nil
        #expect(store.choice == nil && store.adoptedSupervision == nil)
    }
}
