import Foundation
import Testing
@testable import ModelDeckMacCore

// Issue #522 — honest decoding of the wiring state a daemon reports for one
// profile's own Keychain item. Every identity here is a placeholder.

/// TRIPWIRE (never-compromise #4): a migration that stopped between its two
/// files must never render as finished. `complete` is a claim; `settingsWired`
/// and `shellEnvWired` are the evidence, and the evidence wins. If this test
/// is ever relaxed, the UI can tell a user their profile is on its own key
/// while their terminals are still fetching the shared one.
@Suite("TRIPWIRE #522 partial-migration-is-never-complete")
struct Issue522PartialStateTripwireTests {
    @Test("settings written but the shell env not is reported as unfinished, with the truth stated")
    func partialMigrationIsHonest() {
        let partial = ClientKeyHelperWiring(
            accountId: "placeholder-a",
            mode: "per-profile",
            service: "cli-proxy-api-client.placeholder-a",
            stage: "settings",
            settingsWired: true,
            shellEnvWired: false,
            legacySharedKeyStillAdmitted: true,
            complete: false
        )
        #expect(!partial.isFullyWired)
        let description = try? #require(partial.partialStateDescription)
        #expect(description?.contains("still needs to be refreshed") == true)
    }

    @Test("a complete flag cannot outrun the evidence behind it")
    func completeFlagIsNotTrustedAlone() {
        let lying = ClientKeyHelperWiring(
            accountId: "placeholder-a",
            mode: "per-profile",
            service: "cli-proxy-api-client.placeholder-a",
            stage: "complete",
            settingsWired: false,
            shellEnvWired: true,
            complete: true
        )
        #expect(!lying.isFullyWired)
        #expect(lying.partialStateDescription == "This profile is not wired to its own key yet.")
    }

    @Test("an inactive profile's absent shell-env evidence is not read as a failure")
    func inactiveProfileHasNoShellEnvVerdict() {
        let inactive = ClientKeyHelperWiring(
            accountId: "placeholder-a",
            mode: "per-profile",
            service: "cli-proxy-api-client.placeholder-a",
            stage: "complete",
            settingsWired: true,
            shellEnvWired: nil,
            complete: true
        )
        #expect(inactive.isFullyWired)
        #expect(inactive.partialStateDescription == nil)
    }

    @Test("a pre-#522 daemon's empty answer decodes as the legacy shared item")
    func olderDaemonDecodesAsLegacy() throws {
        let wiring = try JSONDecoder().decode(ClientKeyHelperWiring.self, from: Data("{}".utf8))
        #expect(wiring.mode == "legacy")
        #expect(wiring.service == KeychainClientKeyStore.legacySharedService)
        #expect(wiring.stage == nil)
        #expect(wiring.shellEnvWired == nil)
        #expect(!wiring.complete)
        // A garbage-typed payload degrades the same way rather than throwing.
        let hostile = try JSONDecoder().decode(
            ClientKeyHelperWiring.self,
            from: Data(#"{"mode":7,"complete":"yes","shellEnvWired":[1]}"#.utf8)
        )
        #expect(hostile.mode == "legacy")
        #expect(!hostile.complete)
        #expect(hostile.shellEnvWired == nil)
    }
}
