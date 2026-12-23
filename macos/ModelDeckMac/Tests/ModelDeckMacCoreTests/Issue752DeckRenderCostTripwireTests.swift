import Foundation
import Testing
@testable import ModelDeckMacCore

// Issue #752 TRIPWIRE: the deck lagged on every click because one render
// rebuilt all cards about seven times, and each build constructed two
// ISO8601DateFormatters per timestamp. These tests fail if either comes back.
// Placeholder names/emails only.

private let now = Date(timeIntervalSince1970: 1_800_000_000) // a minute boundary

private func iso(_ offset: TimeInterval) -> String {
    ISO8601DateFormatter().string(from: now.addingTimeInterval(offset))
}

private func state(claudeRemaining: Double = 72, fiveHourResetsIn: TimeInterval = 57 * 60, pageResetsIn: TimeInterval = 90 * 60) -> DeckState {
    DeckState(
        accounts: [
            DeckAccount(id: "c1", provider: "claude", label: "Studio", identity: "c1@example.com", enabled: true, isDefault: true),
            DeckAccount(id: "c2", provider: "claude", label: "Client", identity: "c2@example.com", enabled: true, isDefault: false),
            DeckAccount(id: "x1", provider: "codex", label: "Studio", identity: "x1@example.com", enabled: true, isDefault: true),
        ],
        usage: [
            UsageSnapshot(accountId: "c1", scope: "5h", remainingPercent: claudeRemaining, resetsAt: iso(fiveHourResetsIn)),
            UsageSnapshot(accountId: "c1", scope: "week", remainingPercent: 63, resetsAt: iso(2 * 86_400)),
            UsageSnapshot(accountId: "c2", scope: "week", remainingPercent: 8, resetsAt: iso(3 * 86_400)),
            UsageSnapshot(accountId: "x1", scope: "week", remainingPercent: 99, resetsAt: iso(6 * 86_400)),
        ],
        pageCards: [
            DeckPageCard(id: "page:google:1", provider: "google", label: "Google AI", usage: [
                UsageSnapshot(accountId: "page:google:1", scope: "5h", remainingPercent: 80, resetsAt: iso(pageResetsIn)),
            ]),
        ]
    )
}

/// Everything `DeckPopoverView.body` and the app's state hook ask the model
/// for in one pass.
@MainActor
private func readLikeOneRender(_ model: DeckPopoverModel, _ state: DeckState, at time: Date = now) {
    _ = model.columns(for: state, now: time)
    _ = model.isDeckEmpty(state: state, now: time)
    _ = model.columns(for: state, now: time)
    _ = model.isDeckEmpty(state: state, now: time)
    _ = model.isDeckEmpty(state: state, now: time)
    _ = model.isHidingAnyRow(state: state, now: time)
    _ = model.isHidingAnyRow(state: state, now: time)
    _ = model.interleavedRows(for: state, now: time)
    _ = model.eyeToggleChangesNothingVisible(state: state, now: time)
    model.captureUsageChanges(state: state, now: time)
}

/// How many times the cards were built inside `body`, by any path. The usage
/// page's cards are built with the accounts', never on their own (#868, #873).
@MainActor
private func builds(_ body: () -> Void) -> Int {
    let counter = DeckBuilder.BuildCounter()
    DeckBuilder.$buildCounter.withValue(counter) { body() }
    #expect(counter.pageCards == counter.count, "page cards built apart from the rows")
    return counter.count
}

@Suite("Issue #752: one row build per render")
@MainActor
struct Issue752DeckRenderCostTripwireTests {
    @Test func oneRenderBuildsTheRowsOnce() {
        let model = DeckPopoverModel(defaults: ScratchDefaults.make("issue752"))
        model.hideShowEnabled = true
        #expect(builds { readLikeOneRender(model, state()) } == 1)
        // A click that changes no input (expand, hover) re-renders for free.
        model.toggleExpansion(of: "c1")
        #expect(builds { readLikeOneRender(model, state(), at: now.addingTimeInterval(20)) } == 0)
    }

    @Test func everyInputChangeRebuildsOnce() {
        let model = DeckPopoverModel(defaults: ScratchDefaults.make("issue752"))
        readLikeOneRender(model, state())
        let changes: [(String, () -> Void)] = [
            ("lead-with picker", { model.leadWindow = .fiveHour }),
            ("per-card Lead With", { model.setLeadWindowOverride(.generalWeekly, for: "c1") }),
            ("weekly focus", { model.focusGeneralWeeklyHeadline.toggle() }),
            ("thresholds", { model.thresholds = UsageThresholds(warningPercent: 40, criticalPercent: 20) }),
        ]
        for (name, change) in changes {
            change()
            #expect(builds { readLikeOneRender(model, state()) } == 1, "\(name) did not rebuild")
        }
        #expect(builds { readLikeOneRender(model, state(claudeRemaining: 40)) } == 1, "new data did not rebuild")
        // A new minute refreshes the "Resets in" text.
        #expect(builds { readLikeOneRender(model, state(claudeRemaining: 40), at: now.addingTimeInterval(60)) } == 1)
    }

    /// A reset passing mid-minute must flip the card on the next render, not
    /// a minute later (review finding on #752).
    @Test func aShownResetPassingMidMinuteRebuilds() {
        let model = DeckPopoverModel(defaults: ScratchDefaults.make("issue752"))
        let resetting = state(claudeRemaining: 3, fiveHourResetsIn: 35)
        readLikeOneRender(model, resetting, at: now.addingTimeInterval(5))
        let after = now.addingTimeInterval(40)
        #expect(builds { readLikeOneRender(model, resetting, at: after) } == 1)
        #expect(model.rows(for: resetting, now: after) == DeckBuilder.rows(
            state: resetting, thresholds: model.thresholds, now: after,
            leadWindow: model.leadWindow, leadWindowOverrides: model.leadWindowOverrides,
            preferGeneralWeeklyHeadline: model.focusGeneralWeeklyHeadline
        ))
    }

    @Test func aPageCardsResetPassingMidMinuteRebuilds() {
        let model = DeckPopoverModel(defaults: ScratchDefaults.make("issue752"))
        let resetting = state(pageResetsIn: 35)
        readLikeOneRender(model, resetting, at: now.addingTimeInterval(5))
        #expect(builds { readLikeOneRender(model, resetting, at: now.addingTimeInterval(40)) } == 1)
    }

    @Test func cachedRowsMatchAFreshBuild() {
        let model = DeckPopoverModel(defaults: ScratchDefaults.make("issue752"))
        model.leadWindow = .generalWeekly
        model.setLeadWindowOverride(.fiveHour, for: "c1")
        readLikeOneRender(model, state())
        #expect(model.rows(for: state(), now: now) == DeckBuilder.rows(
            state: state(), thresholds: model.thresholds, now: now,
            leadWindow: .generalWeekly, leadWindowOverrides: ["c1": .fiveHour],
            preferGeneralWeeklyHeadline: model.focusGeneralWeeklyHeadline
        ))
        #expect(model.columns(for: state(), now: now).last?.pageCards == DeckBuilder.pageCards(
            state: state(), thresholds: model.thresholds, now: now, leadWindow: .generalWeekly,
            preferGeneralWeeklyHeadline: model.focusGeneralWeeklyHeadline
        ))
    }

    /// New readers must go through `DeckPopoverModel.rows(for:now:)`. A view
    /// or model method that builds rows itself brings the lag back.
    @Test func onlyTheCacheBuildsRowsForTheDeck() throws {
        // The static isDeckEmpty is matched by its layout: argument in any
        // spelling (DeckPopoverModel., Self., bare); its declaration is skipped.
        let builder = try Regex(#"DeckBuilder\.(rows|columns|interleavedRows|pageCards)\(\s*state:|(func\s+)?\bisDeckEmpty\(\s*state:[^)]*?layout:"#)
            .wordBoundaryKind(.simple) // Unicode boundaries see "Self.isDeckEmpty" as one word
        let model = try source("ModelDeckMacCore/DeckPopoverModel.swift")
        let allowed = try [
            "func cards(for state: DeckState, now: Date) -> DeckCards {",
            "nonisolated public static func isDeckEmpty(",
        ].map { try #require(bodyRange(after: $0, in: model), "missing \($0)") }
        for file in try sourceFiles() {
            let text = try String(contentsOf: file, encoding: .utf8)
            let calls = text.matches(of: builder).filter { !text[$0.range].hasPrefix("func") }
            if file.lastPathComponent == "AddAccountModel.swift" {
                // The add flow's one build, outside any render.
                #expect(calls.count == 1, "AddAccountModel.swift gained a deck row build")
                continue
            }
            for call in calls {
                let inCache = file.lastPathComponent == "DeckPopoverModel.swift"
                    && allowed.contains { $0.contains(call.range.lowerBound) }
                #expect(inCache, "\(file.lastPathComponent) builds deck rows directly; read DeckPopoverModel.rows(for:now:) instead")
            }
        }
    }

    /// The build path's date formatters are built once. Exact counts, so a
    /// per-call constructor (directly or through a helper) changes the number.
    @Test func buildPathFormattersAreBuiltOnce() throws {
        let model = try source("ModelDeckMacCore/DeckPopoverModel.swift")
        let presentation = try source("ModelDeckMacCore/WindowPresentation.swift")
        let iso = try Regex(#"ISO8601DateFormatter\(\)"#)
        let plain = try Regex(#"\bDateFormatter\(\)"#).wordBoundaryKind(.simple)
        #expect(model.matches(of: iso).count == 2, "DeckDateParsing's two static formatters only")
        #expect(model.matches(of: plain).count == 1, "DeckBuilder.cachedFormatter only")
        // The same constructors moved into a function would run on every call.
        #expect(model.contains("private static let fractionalSeconds: ISO8601DateFormatter = {"))
        #expect(model.contains("private static let wholeSeconds = ISO8601DateFormatter()"))
        let calendar = Calendar(identifier: .gregorian)
        #expect(DeckBuilder.cachedFormatter("h:mm a", calendar: calendar) === DeckBuilder.cachedFormatter("h:mm a", calendar: calendar))
        #expect(presentation.matches(of: iso).isEmpty && presentation.matches(of: plain).isEmpty,
                "WindowPresentation uses DeckBuilder.cachedFormatter")
    }
}

private func sourcesRoot() -> URL {
    URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent()   // .../Tests/ModelDeckMacCoreTests
        .deletingLastPathComponent()   // .../Tests
        .deletingLastPathComponent()   // .../ModelDeckMac (package root)
        .appendingPathComponent("Sources")
}

private func source(_ path: String) throws -> String {
    try String(contentsOf: sourcesRoot().appendingPathComponent(path), encoding: .utf8)
}

private func sourceFiles() throws -> [URL] {
    let walker = FileManager.default.enumerator(at: sourcesRoot(), includingPropertiesForKeys: nil)
    let files = (walker?.compactMap { $0 as? URL } ?? []).filter { $0.pathExtension == "swift" }
    try #require(files.count >= 20, "source walk found only \(files.count) files")
    return files
}

/// The range from a declaration's first `{` after `signature` to its match.
private func bodyRange(after signature: String, in source: String) -> Range<String.Index>? {
    guard let found = source.range(of: signature),
          let open = source[found.lowerBound...].firstIndex(of: "{") else { return nil }
    var depth = 0
    var index = open
    while index < source.endIndex {
        switch source[index] {
        case "{": depth += 1
        case "}":
            depth -= 1
            if depth == 0 { return open..<index }
        default: break
        }
        index = source.index(after: index)
    }
    return nil
}
