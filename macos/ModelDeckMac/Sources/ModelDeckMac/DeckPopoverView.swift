import SwiftUI
import ModelDeckMacCore

/// Phase 4 popover — the two-column deck (design/mac-app-spec.md, mockups
/// §02). Claude column left, Codex right, brand-mark headers, collapsing
/// account rows, ONE menu-bar-source checkmark deck-wide (issue #131), sort
/// control, footer with a live "Updated N min ago" and manual Refresh. The
/// single-column alternate layout renders from the same view model.
struct DeckPopoverView: View {
    @ObservedObject var statusModel: MenuBarStatusModel
    @ObservedObject var deckModel: DeckPopoverModel
    /// Issue #176: "Renew now" state for expired-idle Claude cards — the
    /// popover observes the shared model (same instance as Settings →
    /// Accounts) and hands each card plain presentation values.
    @ObservedObject var renewModel: AccountRenewModel
    /// Issue #213: the duplicate "Re-log in…" flow renders inline on the
    /// deck card, so the popover observes the SAME sign-in model instance
    /// as Settings → Accounts — one flow, two honest surfaces, and the
    /// roster's own controls can never restart what the deck launched.
    @ObservedObject var signInModel: AccountSignInModel
    /// Issue #515: the #396 credential repair, so the routed-failure banner
    /// can offer the fix it names. The SAME shared instance Settings holds —
    /// a repair launched from the deck is the repair Settings shows running,
    /// and neither surface can start a second one (the #213 precedent).
    @ObservedObject var proxyReloginModel: ProxyReloginModel
    /// Issue #33 final placement: the gear menu carries the PRIMARY
    /// "Check for App Updates…" affordance, wired to the same shared model
    /// as the Settings mirror — one check state, two entry points.
    @ObservedObject var appUpdateModel: AppUpdateModel
    /// Issue #121: in-app install state — "Update Now" in the result dialog
    /// drives this; progress/failure render in the dialog re-summon and the
    /// Settings row (both read the same shared model).
    @ObservedObject var appUpdateInstallModel: AppUpdateInstallModel
    /// Issue #241: the staged-update restart prompt. Prompting renders the
    /// dismissible "restart to finish updating" banner under the header;
    /// dismissed renders the passive header badge whose popover (via the
    /// #113 one-at-a-time slot) re-offers the Restart. Both drive the
    /// existing #163 explicit install path — never a forced restart.
    @ObservedObject var stagedPromptModel: AppUpdateStagedPromptModel
    /// Issue #96: bundled background-service lifecycle. The popover hosts
    /// the calm one-screen first-run consent and its follow-on states.
    @ObservedObject var setupModel: DaemonSetupModel
    /// Issue #421: the bundle-embedded CLIProxyAPI's lifecycle. Health shows
    /// here as a live banner; healthy and dev-build states render nothing.
    @ObservedObject var proxyModel: ManagedProxyModel
    /// Issue #422: the saved managed-proxy choice.
    @ObservedObject var onboardingModel: ManagedProxyOnboardingModel
    /// Shared with the Settings pane; the SMAppService status read happens
    /// once in the model's load(), never in this struct's initializer (an
    /// XPC round-trip per App-body evaluation — the #68 re-render tax).
    @ObservedObject var launchAtLoginModel: LaunchAtLoginModel
    /// Issue #295: true when this deck renders inside the FLOATING window
    /// rather than the menu-bar popover. Floating mode skips the #230
    /// window capture (the registry is the popover-dismissal choke point,
    /// and Settings fronting must never close a deck the user parked) and
    /// hides the detach control (the window's close button is the way
    /// back).
    var isFloating: Bool = false
    /// Issue #295: the footer's detach action; nil hides the control.
    var onDetach: (() -> Void)?
    /// Issue #423: opens (or fronts) ModelDeck's own dashboard window. The
    /// item itself stays gated on the #343 flag; only its destination moved
    /// from the browser to the app window.
    var onOpenDashboardWindow: (() -> Void)?
    /// Issue #45: Settings opens via the environment action wrapped in
    /// activation + fronting (see SettingsWindowFronting) instead of a bare
    /// SettingsLink, which with the accessory activation policy opened the
    /// window behind the frontmost app or failed to raise an existing one.
    @Environment(\.openSettings) private var openSettings
    @Environment(\.openURL) private var openURL

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            header
            // ── Header info space ─────────────────────────────────────────
            // Issue #302 (Tim): "anything that gets put into that space, I
            // would like it to be dismissible. We don't need the extra noise
            // again." Standing informational lines rendered here MUST carry
            // the shared `DismissibleHeaderNotice` affordance and persist
            // their dismissal (DeckPopoverModel.DeckHeaderNotice, per-kind).
            // The only exceptions are live self-clearing state (daemon
            // unreachable, install progress, launch-at-login errors) and
            // flows that own the surface (the setup card).
            menuBarSourceLine
            stagedUpdateBanner
            connectionBanner
            claudeMovedBanner
            proxyBanner
            builtInProxyEndingNotice
            memberBlackoutBanner
            modelDropBanner
            gitHubStarLine
            installProgressLine
            DeckCardScroller { content }
            Divider()
            footer
        }
        .padding(14)
        // Issue #30 widths: at the standard roster (7 accounts, longest
        // label ~"Side Project") nothing may truncate in either layout —
        // meter rows carry "Weekly · all models" left and
        // "Resets Wed 5:59 PM" right on every card (zone-free per #137).
        // Decision 0035 made the column count variable, so this width is
        // derived from it rather than pinned at the two-column constant.
        .frame(width: deckWidth)
        // Tim, 2026-09-27: the deck's full height, capped at its screen (the
        // card area scrolls past that), and the window sized to it, menu-bar
        // and floating alike.
        .modifier(DeckHeightLimit())
        // Issue #719: SwiftUI grows this window with content but never
        // shrinks it, so hiding cards left the deck centered in a too-tall
        // window. Measure the padded root only in the menu-bar deck.
        .modifier(DeckWindowFitting(isEnabled: !isFloating))
        // Issue #270 (Tim, 2026-08-06: "a little too transparent"): the deck
        // had NO background of its own — it inherited SwiftUI's default
        // MenuBarExtra window material and nothing else. This composites a
        // window-background fill behind the content, in front of that
        // material, so less desktop reads through. `.clear` reproduces the
        // pre-#270 look exactly; the default is half.
        //
        // Applied AFTER .frame so it covers the padding too, and BEFORE the
        // capture view below so it never sits over the content. The window
        // clips it to its own rounded shape, so no corner treatment here.
        .background(
            Color(nsColor: .windowBackgroundColor)
                .opacity(deckModel.glass.fillOpacity)
                .ignoresSafeArea()
        )
        // Issue #230 (reopened): capture the popover's own NSWindow into
        // DeckWindowRegistry the moment SwiftUI hosts the deck, so the
        // dismissal choke point closes THE window instead of guessing
        // private class names (the guess broke on macOS 26). Background:
        // zero-size, hit-test-inert, renders nothing.
        // Issue #295: NEVER in floating mode — whatever is registered gets
        // closed by Settings fronting, and that must not reach the deck
        // window the user chose to keep open.
        .background { if !isFloating { DeckWindowCaptureView() } }
        .background(DeckOpenObserver {
            // Tim directive 2026-08-02: one diff per open, against the
            // snapshot stored at the PREVIOUS open — changed cards glow, and
            // any display-safe number transition runs in DeckAccountRowView.
            deckModel.captureUsageChanges(state: statusModel.deckState)
            deckModel.noteDeckOpenedForStarPrompt()
            // Issue #852: re-read the daemon's cached state on every open.
            Task { await statusModel.deckOpened() }
        })
        .task {
            launchAtLoginModel.load()
            await statusModel.refresh()
        }
    }

    // MARK: - Header

    /// Issue #30 item 10: the product name sits top-left as a quiet
    /// wordmark — system semibold with a touch of tracking, no color
    /// (Anthropic usage-panel restraint). Issue #33 amendment (2026-07-20):
    /// the site/favicon's three-bar brand mark sits immediately left of the
    /// wordmark for app ⇄ site ⇄ favicon consistency. The sort control
    /// shrinks to compact icon segments (clock = next reset, percent =
    /// lowest remaining, grid = by provider; tooltips + accessibility labels
    /// carry the names) and sits beside the settings gear, top-right.
    /// Issue #178: clicking the active segment flips that mode's direction
    /// (see `sortControl`).
    /// Update chrome stays out of the header — the version is a muted footer
    /// detail and update checks live in Settings (issue #33).
    private var header: some View {
        HStack(spacing: 8) {
            HStack(spacing: 6) {
                ModelDeckBrandMark()
                Text("ModelDeck")
                    .font(.system(size: 13, weight: .semibold))
                    .tracking(0.4)
            }
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)

            // Issue #784: beside the wordmark, never inside its combined
            // element — a parent that combines or labels its children
            // swallows theirs (#65/#113/#272). The role the lifecycle acts
            // on, so a remembered remote role shows before the first read.
            // Issue #788: the hub comes with each state read; the label's
            // own timeline keeps its age moving between reads.
            RemotePoolHeaderLabel(header: ProxyRoleCopy.remotePoolHeader(
                role: proxyModel.proxyRole,
                hub: statusModel.deckState?.proxy?.hub
            ))

            Spacer()

            // Issue #241 amendment to the "update chrome stays out of the
            // header" line below: the PASSIVE staged-update badge is the one
            // exception — a dismissed restart prompt must leave something
            // visible (staged-invisible is the #241 bug), and the header
            // corner is the deck's only always-rendered chrome.
            updateReadyBadge

            // Issue #445: the external-proxy state's ONLY deck surface —
            // a glyph inside chrome that already renders, never a row.
            externalProxyGlyph

            weeklyFocusControl

            sortControl

            Menu {
                Button("Settings…") {
                    openSettings()
                    SettingsWindowFronting.activateAndFront()
                }
                // Issue #343: rendered ONLY while the usage-analytics flag
                // is on (the model publishes a URL only then) — flag off
                // must leave nothing user-visible. Issue #423 retargeted the
                // destination: the same daemon-served page now opens in
                // ModelDeck's own window (one window; re-invoking fronts it)
                // instead of the browser. The explicit accessibility label
                // names that side effect for VoiceOver.
                if deckModel.usageAnalyticsDashboardURL != nil,
                   let onOpenDashboardWindow {
                    Button(UsageAnalytics.menuItemTitle) {
                        onOpenDashboardWindow()
                    }
                    .accessibilityLabel(UsageAnalytics.menuItemAccessibilityLabel)
                }
                Divider()
                Toggle("Launch at Login", isOn: Binding(
                    get: { launchAtLoginModel.isEnabled },
                    set: { launchAtLoginModel.setEnabled($0) }
                ))
                Picker("Layout", selection: $deckModel.layout) {
                    Text(DeckLayout.twoColumn.menuLabel).tag(DeckLayout.twoColumn)
                    Text(DeckLayout.singleColumn.menuLabel).tag(DeckLayout.singleColumn)
                }
                // Issue #270: how much desktop reads through the deck.
                // Discrete steps, not a slider — a continuous control is
                // unusable inside a menu.
                Picker("Background", selection: $deckModel.glass) {
                    ForEach(DeckGlass.allCases, id: \.self) { glass in
                        Text(glass.title).tag(glass)
                    }
                }
                Divider()
                // Issue #33 final placement (Tim, 2026-07-20): the canonical
                // macOS spot for the app's own update check. Runs the shared
                // AppUpdateModel and presents a standard result dialog.
                // Never a CLI-update control — those live in Settings.
                Button("Check for App Updates…") {
                    Task {
                        // Issue #163: the result presents in the floating
                        // update panel (activation handled inside), which
                        // transitions IN PLACE to the progress surface on
                        // Update Now and outlives this popover — a SwiftUI
                        // .alert here closed on the click and left no
                        // feedback at all (Tim's live 0.3.5 report).
                        // Issue #170: explicitCheck() never returns nil —
                        // an explicit check ALWAYS presents its outcome
                        // (up to date / update available / couldn't check);
                        // the old `if let resultDialog` silently dropped
                        // the click when a check was already in flight.
                        let dialog = await appUpdateModel.explicitCheck()
                        AppUpdateDialogPanel.present(
                            dialog: dialog,
                            installModel: appUpdateInstallModel
                        )
                    }
                }
                .disabled(appUpdateModel.isChecking)
                Divider()
                Button("Quit ModelDeck") { NSApp.terminate(nil) }
            } label: {
                Image(systemName: "gearshape")
            }
            .menuStyle(.borderlessButton)
            .fixedSize()
        }
    }

    /// Issue #249 (Tim's 2026-08-04 field report): the menu bar read "36%"
    /// while the cards, toggled to the model-window headline, showed 81%
    /// for the same account — the number looked like a tracking bug. This
    /// muted caption is the answer to "what is that number?": it names the
    /// account and WINDOW feeding the menu bar percent, and its tooltip
    /// states the mode's selection rule. Rendered only while the menu bar
    /// is actually showing a percent — a hidden number needs no explaining,
    /// and the icon-only / health modes keep their clean chrome.
    /// Issue #302 (Tim, 2026-08-08): dismissible like everything else in
    /// this space — dismissed means gone, permanently (per-kind, persisted
    /// in `DeckPopoverModel`). No information is lost: the same account /
    /// window story lives on in the source row's checkmark tooltip (#131,
    /// #249).
    @ViewBuilder
    private var menuBarSourceLine: some View {
        if let line = statusModel.menuBarNumberSourceLine,
           !deckModel.isHeaderNoticeDismissed(.menuBarSource) {
            DismissibleHeaderNotice(
                dismissHelp: "Dismiss — the source row's checkmark tooltip keeps this explanation",
                dismissAccessibilityLabel: "Dismiss menu bar source caption",
                onDismiss: { deckModel.dismissHeaderNotice(.menuBarSource) }
            ) {
                Text(line.text)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .help(line.tooltip)
            }
        }
    }

    /// Issue #254 (Tim, 2026-08-05): the window-focus toggle. ON makes every
    /// Claude card headline "Weekly · all models"; OFF restores whatever the
    /// card showed before (the model window when the Settings preference is
    /// on — so for that setup the button reads as the plain Fable ↔ Weekly
    /// switch it was asked for). Same visual language as the #30/#178 sort
    /// segments — one 16pt icon segment, selected background when active,
    /// tooltip and accessibility carrying the words — so the header gains a
    /// control, not a new idiom. Claude-only by construction (see
    /// `DeckAccountRow.worstWindow`); the glyph is a calendar because the
    /// thing it selects is the weekly window.
    private var weeklyFocusControl: some View {
        let isOn = deckModel.focusGeneralWeeklyHeadline
        return Button {
            deckModel.toggleGeneralWeeklyFocus()
        } label: {
            Image(systemName: "calendar")
                .font(.system(size: 10, weight: .medium))
                .frame(height: 16)
                .padding(.horizontal, 6)
                .contentShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                .background(
                    RoundedRectangle(cornerRadius: 5, style: .continuous)
                        .fill(isOn ? Color(nsColor: .controlBackgroundColor) : .clear)
                        .shadow(color: .black.opacity(isOn ? 0.15 : 0), radius: 0.75, y: 0.5)
                )
        }
        .buttonStyle(.plain)
        .foregroundStyle(isOn ? Color.primary : Color.secondary)
        .padding(1)
        .background(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(Color(nsColor: .quaternarySystemFill))
        )
        .fixedSize()
        .help(isOn
            ? "Claude cards are showing the weekly (all models) window. Click to go back."
            : "Show the weekly (all models) window on Claude cards instead of their usual lead window.")
        .accessibilityLabel("Weekly window on Claude cards")
        .accessibilityValue(isOn ? "on" : "off")
        .accessibilityAddTraits(isOn ? [.isButton, .isSelected] : .isButton)
    }

    /// Issue #178 (Tim): the compact icon-segment sort control, hand-rolled
    /// because a segmented `Picker` cannot report a click on the segment
    /// that is already selected — and that click is now the direction
    /// toggle. Same visual language as the #30 control (small icon
    /// segments, tooltips + accessibility labels carry the names); the
    /// active segment additionally shows a tiny chevron (up = ascending,
    /// down = descending) — subtle, no header growth. First click on an
    /// inactive segment activates it with its remembered direction
    /// (unchanged behavior); a second click flips.
    private var sortControl: some View {
        HStack(spacing: 1) {
            ForEach(DeckSortOrder.allCases, id: \.self) { order in
                sortSegment(order)
            }
        }
        .padding(1)
        .background(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(Color(nsColor: .quaternarySystemFill))
        )
        .fixedSize()
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Sort")
        .help("Sort subscriptions: next reset, lowest remaining, or grouped by provider. Click the active mode again to flip its direction.")
    }

    private func sortSegment(_ order: DeckSortOrder) -> some View {
        let isActive = deckModel.sortOrder == order
        let direction = deckModel.sortDirection(for: order)
        return Button {
            deckModel.selectSort(order)
        } label: {
            HStack(spacing: 2) {
                Image(systemName: order.iconName)
                    .font(.system(size: 10, weight: .medium))
                if isActive {
                    Image(systemName: direction == .ascending ? "chevron.up" : "chevron.down")
                        .font(.system(size: 6, weight: .bold))
                        .foregroundStyle(.secondary)
                }
            }
            .frame(height: 16)
            .padding(.horizontal, isActive ? 5 : 6)
            .contentShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
            .background(
                RoundedRectangle(cornerRadius: 5, style: .continuous)
                    .fill(isActive ? Color(nsColor: .controlBackgroundColor) : .clear)
                    .shadow(color: .black.opacity(isActive ? 0.15 : 0), radius: 0.75, y: 0.5)
            )
        }
        .buttonStyle(.plain)
        .help(isActive
            ? "\(order.displayName) — \(order.directionDescription(direction)). Click again to flip."
            : order.displayName)
        .accessibilityLabel(order.displayName)
        .accessibilityValue(isActive ? order.directionDescription(direction) : "")
        .accessibilityHint(isActive
            ? "Reverses the sort direction"
            : "Sorts subscriptions by \(order.displayName.lowercased())")
        .accessibilityAddTraits(isActive ? .isSelected : [])
    }

    // MARK: - Staged-update restart prompt (issue #241)

    /// The proactive banner: a background update finished staging, offer
    /// the restart. Dismissible (→ the passive header badge), fires from
    /// the prompt model at most once per staged version, and Restart hands
    /// off to the existing #163 explicit quit→install→relaunch path.
    @ViewBuilder
    private var stagedUpdateBanner: some View {
        if case .prompting(let version) = stagedPromptModel.state {
            // Issue #302: the bare 9pt "xmark" didn't read as a dismiss
            // control ("I wouldn't even know that it's a dismiss X") — the
            // banner now carries the shared header dismiss affordance.
            // Dismissal semantics are UNCHANGED from #241: banner → passive
            // badge (staged-invisible is the #241 bug), which is that
            // decision's own locked design, not a #302 residual-chrome case.
            DismissibleHeaderNotice(
                dismissHelp: "Dismiss — a small badge stays in the header until you restart",
                dismissAccessibilityLabel: "Dismiss update prompt",
                onDismiss: { stagedPromptModel.dismissPrompt() }
            ) {
                Image(systemName: "arrow.triangle.2.circlepath")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.secondary)
                Text(AppUpdateStagedPromptModel.bannerText(version: version))
                    .font(.caption)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 8)
                Button("Restart") {
                    stagedPromptModel.restartNow()
                }
                .controlSize(.small)
                .help("Quit, install v\(version), and reopen ModelDeck — the same one-click path as Update Now")
                .accessibilityLabel("Restart ModelDeck to finish updating")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(Color(nsColor: .quaternarySystemFill))
            )
        }
    }

    /// The passive badge after a dismissal (#241): a quiet header glyph;
    /// clicking opens the explanation popover (via the #113 slot) that
    /// re-offers the one-click Restart.
    @ViewBuilder
    private var updateReadyBadge: some View {
        if case .badged(let version) = stagedPromptModel.state {
            let id = DeckWarningID(topic: .updateReady)
            Button {
                deckModel.toggleWarning(id)
            } label: {
                Image(systemName: "arrow.triangle.2.circlepath.circle.fill")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(.tint)
            }
            .buttonStyle(.plain)
            .help("ModelDeck \(version) is ready — click for the restart offer")
            .accessibilityLabel("Update ready: ModelDeck \(version)")
            .popover(isPresented: deckModel.warningBinding(id), arrowEdge: .bottom) {
                SignInExplanationView(
                    explanation: AppUpdateStagedPromptModel.badgeExplanation(version: version),
                    actionTitle: "Restart ModelDeck",
                    actionHelp: "Quit, install v\(version), and reopen ModelDeck — the same one-click path as Update Now",
                    actionAccessibilityLabel: "Restart ModelDeck to finish updating",
                    onSignInAgain: {
                        deckModel.setWarningPresented(id, false)
                        stagedPromptModel.restartNow()
                    }
                )
            }
        }
    }

    /// Issue #121: once "Update Now" starts (the dialog closes on press),
    /// the install's progress/failure lives HERE so it never disappears —
    /// the same honest status line the Settings row renders.
    /// Issue #241: while the staged restart prompt (banner or badge) owns
    /// the pending-relaunch story, the caption would say the same thing
    /// twice — it yields for exactly that phase and no other.
    @ViewBuilder
    private var installProgressLine: some View {
        if stagedPromptOwnsStatus {
            EmptyView()
        } else if let status = AppUpdateInstallModel.statusText(for: appUpdateInstallModel.phase) {
            HStack(spacing: 6) {
                if appUpdateInstallModel.isBusy {
                    ProgressView().controlSize(.small)
                }
                Text(status)
                    .font(.caption)
                    .foregroundStyle(installStatusIsFailure ? .red : .secondary)
                    .fixedSize(horizontal: false, vertical: true)
                // Issue #303: unreachable while the #241 prompt/badge owns
                // the staged phase (the branch above yields), but the
                // staged-status-never-without-an-action contract holds even
                // if that ownership ever slips.
                if let restart = AppUpdateInstallModel.restartActionTitle(
                    for: appUpdateInstallModel.phase
                ) {
                    Button(restart) { appUpdateInstallModel.updateNow() }
                        .controlSize(.small)
                        .help(AppUpdateInstallModel.restartActionHelp)
                        .accessibilityLabel("Restart ModelDeck to finish updating")
                }
            }
        }
    }

    private var installStatusIsFailure: Bool {
        if case .failed = appUpdateInstallModel.phase { return true }
        return false
    }

    /// Issue #241: true exactly when the phase is pending-relaunch AND the
    /// prompt model is presenting it (banner or badge) — the one case the
    /// #121 caption would duplicate.
    private var stagedPromptOwnsStatus: Bool {
        if case .installedPendingRelaunch = appUpdateInstallModel.phase {
            return stagedPromptModel.state != .hidden
        }
        return false
    }

    /// Issue #445: the external-proxy coexistence state, as a quiet header
    /// glyph. Sized like the header's other icon controls so it reads as
    /// chrome, not as an alert; the tooltip carries the retired row's whole
    /// sentence and points at Settings, which keeps the full story.
    /// `ProxyCoexistNotice` (pure) decides whether it appears at all.
    @ViewBuilder
    private var externalProxyGlyph: some View {
        if case .headerGlyph(let tooltip) = ProxyCoexistNotice.display(
            phase: proxyModel.phase,
            choice: onboardingModel.choice
        ) {
            Image(systemName: ProxyCoexistNotice.glyphSystemImage)
                .font(.system(size: 10, weight: .medium))
                .frame(height: 16)
                .foregroundStyle(.tertiary)
                .help(tooltip)
                .accessibilityLabel(ProxyCoexistNotice.glyphAccessibilityLabel)
                .accessibilityHint(tooltip)
        }
    }

    /// Issue #421: the managed proxy's health. Live self-clearing state, so
    /// it belongs in the header info space WITHOUT a dismiss affordance
    /// (same exemption as "Daemon unreachable") — and like that line, a
    /// healthy proxy says nothing at all. A dev build without the embedded
    /// binary is silent too: it has nothing to offer and nothing to fix.
    @ViewBuilder
    private var proxyBanner: some View {
        switch proxyModel.phase {
        // Issue #784: a remote-role Mac's story is the header's "Remote pool"
        // label; it costs no row here. Decision 0047: a proxy nothing needs
        // is not news.
        case .idle, .unavailable, .starting, .running, .remotePool, .notNeeded:
            EmptyView()
        case .externalInstanceDetected:
            // Issue #445 (Tim's ruling): this state may not cost a deck row.
            // It moved to `externalProxyGlyph` in the header's existing
            // control cluster and to Settings → General → Managed proxy —
            // no row here, deliberately, and no icon that would make one.
            EmptyView()
        case .restarting(let attempt):
            Label("Restarting the proxy… (attempt \(attempt))", systemImage: "arrow.clockwise")
                .font(.caption)
                .foregroundStyle(.secondary)
        // Both actionable rows exist only where ModelDeck owns the proxy.
        // Under `coexist` the `.stopped` phase is the launch-time stop, and
        // a Start link there launches the bundled binary onto the user's own
        // port (2026-09-01 incident; see managedProxyStartOffered).
        case .stopped:
            if proxyStartOffered {
                HStack(spacing: 6) {
                    Label("Proxy stopped", systemImage: "pause.circle")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Button("Start") { Task { await proxyModel.startManaging() } }
                        .buttonStyle(.link)
                        .font(.caption)
                }
            }
        case .failed(let message):
            if proxyStartOffered {
                HStack(spacing: 6) {
                    Label("Proxy stopped working", systemImage: "exclamationmark.triangle")
                        .font(.caption)
                        .foregroundStyle(.orange)
                        .help(message)
                    Button("Try Again") { Task { await proxyModel.retry() } }
                        .buttonStyle(.link)
                        .font(.caption)
                }
            }
        }
    }

    private var proxyStartOffered: Bool {
        managedProxyStartOffered(recordedChoice: onboardingModel.choice, needed: proxyModel.proxyNeeded)
    }

    /// Decision 0047: said once, to someone whose built-in proxy holds, or may
    /// hold, more than Claude, before the next version removes it.
    @ViewBuilder
    private var builtInProxyEndingNotice: some View {
        if builtInProxyEndingPending {
            DismissibleHeaderNotice(
                dismissHelp: "Dismiss. This won't show again.",
                dismissAccessibilityLabel: "Dismiss built-in proxy notice",
                onDismiss: { deckModel.dismissHeaderNotice(.builtInProxyEnding) }
            ) {
                Text(ManagedProxyOnboardingCopy.builtInProxyEnding)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
            }
        }
    }

    private var builtInProxyEndingPending: Bool {
        !deckModel.isHeaderNoticeDismissed(.builtInProxyEnding) && builtInProxyEndingNoticeShown(
            choice: onboardingModel.choice,
            role: proxyModel.proxyRole,
            facts: statusModel.deckState?.managedProxy
        )
    }

    /// Issue #395: live, self-clearing evidence from the existing routed-
    /// request stream. It stays in the deck's always-visible header space and
    /// is deliberately not dismissible: a member serving only failures must
    /// not become silent again.
    ///
    /// Issue #515 (Tim: "the app needs to be helpful, not just give me a red
    /// warning label"): the banner names a remedy, so it CARRIES that remedy.
    /// It renders the #396 repair from the very presentation the Settings row
    /// renders — same model instance, same derivation — so neither surface can
    /// offer a fix the other hides. A daemon that offers no repair still shows
    /// no control (the #149/#174 discipline); an unavailable one says why.
    @ViewBuilder
    private var memberBlackoutBanner: some View {
        if let alerts = statusModel.deckState?.memberBlackout?.alerts {
            ForEach(alerts) { alert in
                let account = statusModel.deckState?.accounts.first { $0.id == alert.accountId }
                MemberBlackoutBannerRow(
                    alert: alert,
                    account: account,
                    relogin: account.flatMap {
                        proxyReloginModel.presentation(for: $0, routedFailures: alert)
                    },
                    onFixSignIn: { account in proxyReloginModel.begin(account: account) },
                    // Issue #542: the stopped sentence names its subscription,
                    // so the cancel takes the account. Nil account means the
                    // banner is mid-refresh skew and renders no Stop at all.
                    onStop: { if let account { proxyReloginModel.cancel(account: account) } }
                )
            }
        }
    }

    /// Issue #377: a session that fell off its model mid-flight. Like the
    /// #395 blackout above this sits in the always-visible header space and is
    /// deliberately NOT dismissible — a silent drop is the whole bug, and the
    /// notice clears itself the moment the session is back on the model.
    /// Three short lines, in the order the question is actually asked: what
    /// happened, why and when it comes back, and what to do about it.
    @ViewBuilder
    private var modelDropBanner: some View {
        if let drops = statusModel.deckState?.modelDrop?.drops {
            // CodeRabbit (PR #472): the header stack does not scroll, so the
            // rendered count is bounded (ModelDropAlert.maxRenderedBanners) and
            // the remainder counted — many concurrent lanes on one
            // subscription is Tim's normal, not an edge case.
            ForEach(ModelDropAlert.rendered(drops)) { drop in
                let message = "\(drop.headline). \(drop.explanation) \(drop.remedy)"
                VStack(alignment: .leading, spacing: 1) {
                    Label(drop.headline, systemImage: "arrow.down.right.circle.fill")
                        .font(.caption)
                        .foregroundStyle(drop.available ? .orange : .red)
                    Text(drop.explanation)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    Text(drop.remedy)
                        .font(.caption2)
                        .foregroundStyle(drop.available ? .primary : .secondary)
                }
                .fixedSize(horizontal: false, vertical: true)
                .help(message)
                .accessibilityElement(children: .combine)
                .accessibilityLabel("Model drop. \(message)")
            }
            if let overflow = ModelDropAlert.overflowLine(drops) {
                Text(overflow)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .accessibilityLabel("Model drop. \(overflow)")
            }
        }
    }

    /// Tim, 2026-11-01: the rare, once-ever GitHub star line. It waits
    /// while anything with real news holds the header (an update, setup,
    /// a connection problem, an account alert), then appears in the same
    /// dismissible style as every other header notice. Star or dismiss
    /// ends it for good.
    @ViewBuilder
    private var gitHubStarLine: some View {
        if deckModel.showsGitHubStarPrompt, headerHasNoNews {
            DismissibleHeaderNotice(
                dismissHelp: "Dismiss — this won't show again",
                dismissAccessibilityLabel: "Dismiss GitHub star request",
                onDismiss: { deckModel.finishGitHubStarPrompt() }
            ) {
                Text("Finding ModelDeck useful? A GitHub star helps other people find it.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                Button("★ Star") {
                    openURL(GitHubStarPrompt.repositoryURL)
                    deckModel.finishGitHubStarPrompt()
                }
                .buttonStyle(.link)
                .font(.caption)
                .help("Opens ModelDeck on GitHub")
            }
        }
    }

    /// No other header line with real news is showing.
    private var headerHasNoNews: Bool {
        if case .prompting = stagedPromptModel.state { return false }
        if setupModel.phase.needsPopoverCard || builtInProxyEndingPending { return false }
        if case .unreachable = statusModel.connection { return false }
        if case .busy = statusModel.connection { return false }
        if launchAtLoginModel.lastError != nil || setupModel.didReregisterForUpdate { return false }
        if deckModel.codexProfilesMigrationLine != nil || deckModel.codexProfilesMovedNoticeVisible { return false }
        if AppUpdateInstallModel.statusText(for: appUpdateInstallModel.phase) != nil { return false }
        if !(statusModel.deckState?.memberBlackout?.alerts ?? []).isEmpty { return false }
        if !(statusModel.deckState?.modelDrop?.drops ?? []).isEmpty { return false }
        if deckModel.claudeMovedNotice(for: statusModel.deckState) != nil { return false }
        return true
    }

    @ViewBuilder
    private var claudeMovedBanner: some View {
        if let notice = deckModel.claudeMovedNotice(for: statusModel.deckState) {
            DismissibleHeaderNotice(
                dismissHelp: "Dismiss. This comes back only if another subscription moves.",
                dismissAccessibilityLabel: "Dismiss Claude connection message",
                onDismiss: { deckModel.dismiss(notice) }
            ) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(notice.title)
                        .font(.caption.weight(.semibold))
                    Text(notice.body)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 8)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(Color(nsColor: .quaternarySystemFill))
            )
        }
    }

    @ViewBuilder
    private var connectionBanner: some View {
        // Issue #96: when the setup card is up it owns the story — the
        // orange unreachable label would just repeat it louder.
        if setupModel.phase.needsPopoverCard {
            DaemonSetupCard(model: setupModel)
        } else if case .unreachable(let message) = statusModel.connection {
            Label("Daemon unreachable", systemImage: "exclamationmark.triangle")
                .font(.caption)
                .foregroundStyle(.orange)
                .help(message)
        } else if case .busy = statusModel.connection {
            // Issue #660: alive but slow is not down — one gray line, no
            // triangle, no repair path; the cards keep their last data.
            TimelineView(.periodic(from: .now, by: 30)) { context in
                // Issue #675: nothing here when no read has ever landed —
                // the placeholder where the cards would be is already
                // saying the service is busy. One message, not two.
                if let text = statusModel.busyStatusText(now: context.date) {
                    Text(text)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .help("The daemon is answering but its usage read is taking longer than a minute. The deck keeps refreshing on its normal schedule.")
                        .accessibilityLabel(text)
                }
            }
        }
        // Issue #677: the Codex profile move the daemon keeps deferring
        // because something holds the old folder open. One quiet gray line
        // below the busy line, naming what it is waiting on, with the one
        // action that can clear it. No triangle and no repair copy: nothing
        // is broken, and the old "close Codex sessions and retry at next
        // start" was not something a user with ChatGPT open could do.
        // Only while the daemon is answering and the setup card is not
        // already telling the story (#96): retained migration state would
        // otherwise keep the move button clickable against a daemon that cannot
        // take the request (CodeRabbit, PR #682).
        if let migrationLine = deckModel.codexProfilesMigrationLine,
           statusModel.connection.daemonAnswered,
           !setupModel.phase.needsPopoverCard {
            HStack(spacing: 6) {
                Text(migrationLine)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .accessibilityLabel(migrationLine)
                if deckModel.canMoveCodexProfiles {
                    Button(deckModel.codexProfilesMoveTitle) {
                        Task { await deckModel.moveCodexProfilesNow() }
                    }
                    .buttonStyle(.link)
                    .font(.caption)
                    .disabled(deckModel.isMovingCodexProfiles)
                }
            }
        }
        if deckModel.codexProfilesMovedNoticeVisible {
            // Issue #677: the move finally ran, said once. Launch-scoped and
            // never persisted, the same shape as the #269 notice below.
            DismissibleHeaderNotice(
                dismissHelp: "Dismiss",
                dismissAccessibilityLabel: "Dismiss Codex profiles moved notice",
                onDismiss: { deckModel.dismissCodexProfilesMovedNotice() }
            ) {
                Text(CodexProfilesMigrationCopy.movedNotice)
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
        }
        if setupModel.didReregisterForUpdate {
            // Drift re-register happened this launch — note it subtly.
            // Issue #269 (Tim, 2026-08-06): informational, not actionable, so
            // it must be acknowledgeable — it used to sit at the top of the
            // deck for the whole session after being read once.
            // Issue #302: same shared dismiss affordance as the rest of the
            // header info space (the 8pt tertiary "xmark" was the least
            // legible of the three). Dismissal stays launch-scoped — the
            // notice itself only exists for the launch that re-registered
            // (see `dismissReregisterNotice`), so there is nothing to
            // persist.
            DismissibleHeaderNotice(
                dismissHelp: "Dismiss",
                dismissAccessibilityLabel: "Dismiss background service notice",
                onDismiss: { setupModel.dismissReregisterNotice() }
            ) {
                Text("Background service updated to match this app version.")
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
        }
        if let launchAtLoginError = launchAtLoginModel.lastError {
            Text(launchAtLoginError)
                .font(.caption)
                .foregroundStyle(.red)
        }
    }

    // MARK: - Content

    /// Issue #226: launches the SAME add-account flow Settings uses — route
    /// the deck model's pending request to the Accounts pane (which presents
    /// the existing #8 `AddAccountSheet`), then open + front Settings. The
    /// #118 `beginSignInAgain` anatomy exactly; presenting the sheet inside
    /// the MenuBarExtra window instead would die the moment the popover
    /// auto-closes for the flow's own Terminal sign-in step.
    private func beginAddAccount() {
        deckModel.requestAddAccount()
        openSettings()
        SettingsWindowFronting.activateAndFront()
    }

    /// The deck's own width. In column mode it tracks how many columns are
    /// actually rendered (decision 0035's Grok column appears only when Grok
    /// accounts exist), so adding a provider widens the deck instead of
    /// squeezing every card past the #30 no-truncation budget. Before the
    /// first state arrives there is nothing but a placeholder to size, so the
    /// historical two-column width stands.
    private var deckWidth: CGFloat {
        guard deckModel.layout == .twoColumn else { return DeckLayoutMetrics.singleColumnWidth }
        guard let state = statusModel.deckState else {
            return DeckLayoutMetrics.columnLayoutWidth(columnCount: 2)
        }
        return DeckLayoutMetrics.columnLayoutWidth(columnCount: deckModel.columns(for: state).count)
    }

    @ViewBuilder
    private var content: some View {
        if let state = statusModel.deckState, deckModel.isDeckEmpty(state: state) {
            // Issue #226: the fresh-install dead end (Tim's 2026-08-04 field
            // report) becomes the surface's ONE prominent next step. A single
            // provider-neutral CTA — the add flow's first screen already asks
            // Claude vs Codex — replaces two "No subscriptions" columns that
            // offered nothing actionable.
            emptyDeckCTA
        } else if let state = statusModel.deckState {
            // Issue #131: the ONE account whose window currently feeds the
            // menu bar percentage — the deck's single checkmark. Resolved
            // here (pin → fallback, MenuBarSourceResolver) so both layouts
            // mark from the same value and can never disagree. The tooltip
            // is likewise single-valued: only the source row renders it.
            let sourceID = statusModel.menuBarSourceAccountId
            // Issue #249: when the menu bar is showing this account's
            // percent, the tooltip also names the WINDOW feeding it.
            let numberSource = statusModel.menuBarPercentSource
            let sourceTooltip = sourceID.map { id in
                MenuBarSourceResolver.checkmarkTooltip(
                    pinnedSetting: statusModel.pinnedAccountId,
                    resolvedPinnedAccountID: statusModel.resolvedPinnedAccountId,
                    accountID: id,
                    windowTitle: numberSource.flatMap {
                        $0.accountId == id
                            ? MenuBarSourceResolver.windowDescriptor(for: $0.scope)
                            : nil
                    }
                )
            } ?? ""
            switch deckModel.layout {
            case .twoColumn:
                HStack(alignment: .top, spacing: 12) {
                    ForEach(deckModel.columns(for: state)) { column in
                        DeckColumnView(
                            column: column,
                            deckModel: deckModel,
                            healthPresentation: column.provider.hasAvailabilityHealth
                                ? healthPresentation(for: column.provider, state: state)
                                : nil,
                            menuBarSourceAccountID: sourceID,
                            menuBarSourceTooltip: sourceTooltip,
                            proxyNotNeeded: proxyModel.phase == .notNeeded,
                            staleness: { statusModel.cardStaleness(for: $0) },
                            signInRecovery: { statusModel.signInRecovery(for: $0) },
                            renewPresentation: { renewModel.presentation(for: $0.account) },
                            onRenewNow: { row in
                                Task { await renewModel.renew(account: row.account) }
                            },
                            onDismissRenewOutcome: { row in
                                // Issue #199: explicit dismiss re-arms the
                                // affordance — never a silent timeout.
                                renewModel.dismissOutcome(accountID: row.account.id)
                            },
                            signInPhase: { signInModel.phase(for: $0.id) },
                            signInError: { signInModel.error(for: $0.id) },
                            onVerifySignIn: { row in
                                Task { await signInModel.confirmSignedIn(account: row.account) }
                            },
                            onRelaunchSignIn: { signInModel.relaunch(accountID: $0.id) },
                            onCancelSignIn: { signInModel.cancel(accountID: $0.id) },
                            onDismissSignInError: { signInModel.dismissError(accountID: $0.id) },
                            // Issue #542: the card reads the SAME repair
                            // presentation the pool banner and the Settings
                            // row read — one derivation, three surfaces.
                            proxyRelogin: { proxyReloginModel.presentation(
                                for: $0.account,
                                routedFailures: ProxyRelogin.routedFailures(for: $0.account, in: state)
                            ) },
                            onFixProxySignIn: { proxyReloginModel.begin(account: $0.account) }
                        )
                        .frame(maxWidth: .infinity, alignment: .topLeading)
                    }
                }
            case .singleColumn:
                VStack(spacing: 6) {
                    ForEach(deckModel.interleavedRows(for: state)) { row in
                        DeckAccountRowView(
                            row: row.with(proxyNotNeeded: proxyModel.phase == .notNeeded),
                            deckModel: deckModel,
                            showsProviderMark: true,
                            showsIdentity: deckModel.showAccountEmails,
                            isMenuBarSource: row.id == sourceID,
                            menuBarSourceTooltip: sourceTooltip,
                            isExpanded: deckModel.isExpanded(row.id),
                            staleness: statusModel.cardStaleness(for: row),
                            signInRecovery: statusModel.signInRecovery(for: row),
                            renew: renewModel.presentation(for: row.account),
                            onRenewNow: {
                                Task { await renewModel.renew(account: row.account) }
                            },
                            onDismissRenewOutcome: {
                                renewModel.dismissOutcome(accountID: row.account.id)
                            },
                            signInPhase: signInModel.phase(for: row.id),
                            signInError: signInModel.error(for: row.id),
                            onVerifySignIn: {
                                Task { await signInModel.confirmSignedIn(account: row.account) }
                            },
                            onRelaunchSignIn: { signInModel.relaunch(accountID: row.id) },
                            onCancelSignIn: { signInModel.cancel(accountID: row.id) },
                            onDismissSignInError: { signInModel.dismissError(accountID: row.id) },
                            // Issue #542: same presentation the two-column
                            // layout passes — both layouts, one derivation.
                            proxyRelogin: proxyReloginModel.presentation(
                                for: row.account,
                                routedFailures: ProxyRelogin.routedFailures(for: row.account, in: state)
                            ),
                            onFixProxySignIn: { proxyReloginModel.begin(account: row.account) }
                        ) {
                            withAnimation(.easeOut(duration: 0.15)) {
                                deckModel.toggleExpansion(of: row.id)
                            }
                        }
                        // Issue #319 peek: with the eye off, rows the mode
                        // WOULD hide render dimmed (same rule as the
                        // two-column layout).
                        .opacity(deckModel.isRowDimmedForPeek(row)
                            ? DeckPopoverModel.peekDimmedOpacity : 1)
                    }
                    // Issue #868: page cards this Mac has no account for.
                    ForEach(deckModel.columns(for: state).flatMap(\.pageCards)) { card in
                        DeckPageCardRowView(card: card, showsProviderMark: true, showsIdentity: deckModel.showAccountEmails)
                    }
                }
            }
        } else {
            // Issue #675: the model owns this copy — it decides between
            // the connecting line (nothing has answered yet), the
            // busy-after-update sentence, and the no-data line. The
            // tripwire keeps those strings out of this file, so a future
            // edit here cannot reintroduce a placeholder that reads the
            // same whether the daemon is slow or dead.
            placeholder(statusModel.firstLoadPlaceholderText(
                afterUpdate: setupModel.didReregisterForUpdate
            ))
        }
    }

    /// Issue #226: the empty-deck call to action — quiet copy in the deck's
    /// muted voice plus one small prominent button (the same Direction-A
    /// restraint as SignInExplanationView's single primary action; never an
    /// oversized hero button in a menu-bar popover).
    private var emptyDeckCTA: some View {
        VStack(spacing: 6) {
            Text("No subscriptions yet")
                .font(.system(size: 12, weight: .semibold))
            Text("Connect a Claude or Codex subscription to see its usage here.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            Button("Add Subscription…") { beginAddAccount() }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .padding(.top, 4)
                .help("Create an isolated profile and sign in via the provider's own flow")
                .accessibilityLabel("Add subscription")
                .accessibilityHint("Opens Settings and starts the add-subscription flow")
        }
        .frame(maxWidth: .infinity, minHeight: 96)
    }

    /// Issue #226: the populated deck carries the quiet footer affordance
    /// instead — never both at once, so each state offers exactly ONE
    /// "Add Subscription" entry point (Tim's clarification on #226). Gated on a
    /// live connection too (CodeRabbit on PR #232): a failed refresh RETAINS
    /// the last deckState while flipping connection to `.unreachable`, and
    /// the flow's first step needs the daemon — same reason Settings
    /// disables its button — so retained stale state must not keep the
    /// affordance up while the daemon is down.
    private var showsFooterAddAccount: Bool {
        guard statusModel.connection.daemonAnswered,
              let state = statusModel.deckState else { return false }
        return !deckModel.isDeckEmpty(state: state)
    }

    /// Issue #319: the footer eye is the master switch's quick toggle — one
    /// state, two surfaces (this and Settings → Hide/Show Accounts). It
    /// renders on any populated deck: unlike #315's zero-weight-only
    /// filter, By-account works on every machine, and the always-reachable
    /// footer is half of the "everything hidden must never strand the
    /// user" guarantee (Settings is the other half).
    private var showsHideShowToggle: Bool {
        guard let state = statusModel.deckState else { return false }
        return !deckModel.isDeckEmpty(state: state)
    }

    /// Whether the system is hiding at least one row RIGHT NOW — drives the
    /// eye glyph (unchanged semantics: eye = everything visible, eye.slash
    /// = rows hidden), so the armed-but-empty default still shows the
    /// plain eye.
    private var isHidingRows: Bool {
        guard let state = statusModel.deckState else { return false }
        return deckModel.isHidingAnyRow(state: state)
    }

    /// Issue #235: one Availability Health evaluation per provider column,
    /// derived fresh from the same state render the columns use. Pure and
    /// cheap (a few dozen 168-step sims), so per-render recomputation is
    /// fine; tests exercise the engine with an injected clock.
    private func healthPresentation(
        for provider: DeckProvider,
        state: DeckState
    ) -> AvailabilityHealthPresentation {
        let now = Date()
        return AvailabilityHealthPresentation.make(
            report: AvailabilityHealthEngine.report(
                for: provider, state: state, now: now,
                // Issue #244: the short-window burn rate makes an active
                // burst a first-class scenario; nil (cold window) keeps
                // the pre-#244 evaluation exactly.
                burstPointsPerDay: statusModel.burstRate(for: provider),
                // Issue #258 (Tim): the chip answers the question the deck
                // is SHOWING — with the #254 toggle on, or (#746) any lead
                // window but the model window, the cards headline the
                // all-models weekly, so the verdict evaluates that pool
                // instead of Fable's. Claude-only inside the engine.
                generalWeekly: deckModel.healthUsesGeneralWeekly
            ),
            now: now
        )
    }

    private func placeholder(_ text: String) -> some View {
        Text(text)
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, minHeight: 60)
    }

    // MARK: - Footer

    /// The running app's version (bundle authority — see `AppVersion`); nil
    /// on unstamped dev builds, which then render no version at all.
    private let appVersionText = AppVersion.footerText(for: AppVersion.current())

    private var footer: some View {
        HStack {
            // Issue #42: the freshness line derives from provider
            // observations (observedAt), not this app's last GET of the
            // daemon cache — and turns a muted warning gold once the age
            // exceeds ~2x the auto-refresh interval or the daemon flags
            // rows stale. Issue #89: keyed on the OLDEST account's newest
            // snapshot ("Oldest data N min ago"), so one failing account
            // can't hide behind its siblings' fresh data. TimelineView
            // keeps it live while the popover stays open.
            TimelineView(.periodic(from: .now, by: 30)) { context in
                let status = statusModel.footerStatus(now: context.date)
                HStack(spacing: 6) {
                    // Issue #72: while the manual provider poll runs, say so —
                    // the age line would otherwise look unresponsive for the
                    // seconds the poll takes.
                    // Issue #113 addendum (Tim, live): after a Refresh
                    // updated some cards, the unchanged oldest-data line
                    // read as a refresh bug. Clicking it now explains the
                    // oldest-account basis and names the account(s)
                    // dragging the number, with their ages.
                    Button {
                        deckModel.toggleWarning(DeckWarningID(topic: .footerFreshness))
                    } label: {
                        Text(statusModel.isRefreshing
                            ? "Refreshing…"
                            : (status?.text ?? "Not updated yet"))
                            .font(.caption)
                            // Issue #168 (review): the explained summary
                            // grows with account counts — the footer's
                            // one-line footprint is a Tim contract.
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .foregroundStyle(status?.isStale == true && !statusModel.isRefreshing
                                ? AnyShapeStyle(severityColor(.warning))
                                : AnyShapeStyle(.secondary))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    // Issue #168: the tooltip rides on the model's
                    // FooterStatus so the neutral explained-staleness
                    // summary ("Live subscriptions current · 3 idle") explains
                    // itself instead of claiming to be an age readout.
                    .help(status?.tooltip
                        ?? MenuBarStatusModel.FooterStatus.freshTooltip)
                    .popover(
                        isPresented: deckModel.warningBinding(DeckWarningID(topic: .footerFreshness)),
                        arrowEdge: .bottom
                    ) {
                        WarningExplanationView(
                            explanation: statusModel.footerFreshnessExplanation(now: context.date)
                        )
                    }
                    // Issue #90: calm honesty indicator — shown only while
                    // the daemon's effective refresh cadence is slower than
                    // the configured setting (active-session cap on the
                    // never-customized default interval). The tooltip
                    // explains the cap and that an explicit interval lifts
                    // it; footer family, Direction-A restraint.
                    // Issue #113: clickable — the cap explanation must be
                    // reachable without a working tooltip.
                    if let notice = statusModel.refreshCadenceNotice {
                        Button {
                            deckModel.toggleWarning(DeckWarningID(topic: .refreshCadence))
                        } label: {
                            HStack(spacing: 3) {
                                Image(systemName: "tortoise")
                                    .font(.system(size: 9))
                                Text(notice.text)
                                    .font(.caption)
                            }
                            .foregroundStyle(.secondary)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .help(notice.tooltip)
                        .accessibilityElement(children: .combine)
                        .accessibilityLabel("\(notice.text). \(notice.tooltip)")
                        .popover(
                            isPresented: deckModel.warningBinding(DeckWarningID(topic: .refreshCadence)),
                            arrowEdge: .bottom
                        ) {
                            WarningExplanationView(explanation: .cadence(notice))
                        }
                    }
                    // Issue #33: the app's own version, muted and small,
                    // beside the freshness line (restraint bar applies).
                    if let appVersionText {
                        Text(appVersionText)
                            .font(.caption)
                            .foregroundStyle(.tertiary)
                            .help("ModelDeck app version")
                    }
                }
            }
            Spacer()
            // Issue #295 (Tim): pop the deck out into a floating desktop
            // window. Hidden in the floating deck itself — the window's
            // close button (or the placeholder's Reattach) is the way back.
            if !isFloating, let onDetach {
                // Issue #315 fix: the detach control shipped (#295) with the
                // default bordered button chrome — against the #283 rule
                // every other footer icon follows. Same bare-glyph component
                // as + and refresh; help and accessibility copy unchanged.
                DeckFooterIconButton(
                    systemImage: "macwindow.on.rectangle",
                    name: FloatingDeckModel.detachName,
                    help: FloatingDeckModel.detachHelp,
                    accessibilityLabel: FloatingDeckModel.detachAccessibilityLabel,
                    action: onDetach
                )
            }
            // Issue #315, generalized by #319: the Hide/Show master switch's
            // quick toggle — the SAME flag Settings → Hide/Show Accounts
            // controls (one state, two surfaces). Purely visual — routing,
            // health, refresh, renewal, and the menu bar never consult it
            // (pinned by tests). Bare glyph per #283 with unchanged
            // semantics: eye = everything visible (including the armed-but-
            // empty default), eye.slash = rows currently hidden; the
            // unchanged column count ("7 subscriptions" over fewer rows) is the
            // quiet hint while filtering.
            if showsHideShowToggle {
                DeckFooterIconButton(
                    systemImage: isHidingRows ? "eye.slash" : "eye",
                    name: deckModel.hideShowEnabled
                        ? "Show all subscriptions"
                        : "Resume hiding subscriptions",
                    help: deckModel.hideShowEnabled
                        ? "Hide/Show Subscriptions is on (\(deckModel.hideMode.displayName)). "
                            + "Click to show every subscription; your hide settings are kept. "
                            + "Display only — hidden subscriptions still count for routing, health, and the menu bar."
                        : "Hide/Show Subscriptions is off — every subscription is shown. "
                            + "Click to resume hiding (\(deckModel.hideMode.displayName)). "
                            + "Configure in Settings → General.",
                    accessibilityLabel: deckModel.hideShowEnabled
                        ? "Turn off subscription hiding"
                        : "Turn on subscription hiding",
                    accessibilityHint: "Visual filter only; hidden subscriptions keep working",
                    // Issue #321 decision 5: a single subtle bounce whenever
                    // hiding transitions none→some (the glyph flips
                    // plain→slash at the same moment). Generation-keyed in
                    // the model; every occurrence, no persisted flag.
                    pulseValue: deckModel.eyePulseGeneration,
                    // Issue #321: route the click through the model's eye
                    // path so a click that changes nothing visible presents
                    // the mode-honest callout. Same master-switch flip as
                    // before either way.
                    action: { deckModel.toggleHideShowSystemFromEye(state: statusModel.deckState) }
                )
                // Issue #321 decisions 1–3: the anchored transient callout —
                // a small popover on the eye in the deck's quiet register,
                // NOT a floating window. Auto-fades after ~4 s; any outside
                // interaction dismisses it instantly (transient popover);
                // no dismiss button. The footer is shared by both column
                // layouts and the floating deck, so every surface gets it.
                .popover(
                    isPresented: Binding(
                        get: { deckModel.eyeCalloutText != nil },
                        set: { deckModel.setEyeCalloutPresented($0) }
                    ),
                    arrowEdge: .bottom
                ) {
                    EyeNoOpCalloutView(
                        text: deckModel.eyeCalloutText ?? "",
                        generation: deckModel.eyeCalloutGeneration,
                        // Generation-guarded: an expired timer from an older
                        // presentation can race the render pass that cancels
                        // it (CodeRabbit on PR #322) — the model ignores a
                        // timeout whose generation is no longer presented.
                        onTimeout: { deckModel.dismissEyeCallout(ifGeneration: $0) }
                    )
                }
                // Issue #321: feed every rendered hiding state to the pulse
                // tracker — the first report is a baseline (no pulse for a
                // deck that opens with rows already hidden), later false→true
                // transitions bump the generation the glyph animates on.
                .onAppear { deckModel.noteHidingAnyRow(isHidingRows) }
                .onChange(of: isHidingRows) { _, newValue in
                    deckModel.noteHidingAnyRow(newValue)
                }
            }
            if showsFooterAddAccount {
                // Issue #226: growing the pool never requires the Settings
                // detour. One modest surface-level affordance in the footer —
                // where the deck's other surface action (Refresh) already
                // lives — never per-column buttons (the add flow's next
                // screen asks Claude vs Codex itself).
                // Issue #283 (Tim: "less is more"): bare glyph, no fill, no
                // border, no text. The NAME survives in the tooltip and the
                // accessibility label, so nothing is actually lost.
                DeckFooterIconButton(
                    systemImage: "plus",
                    name: "Add subscription…",
                    help: "Create an isolated profile and sign in via the provider's own flow",
                    accessibilityLabel: "Add subscription",
                    accessibilityHint: "Opens Settings and starts the add-subscription flow",
                    action: beginAddAccount
                )
            }
            // Issue #283: same bare treatment, with the in-flight spinner
            // kept exactly as it was — a refresh you can't see is worse than
            // a button you can't read.
            DeckFooterIconButton(
                systemImage: "arrow.clockwise",
                name: "Refresh now",
                help: "Ask the daemon to poll the providers for fresh usage now",
                accessibilityLabel: "Refresh now",
                isBusy: statusModel.isRefreshing,
                action: {
                    // Issue #72: manual Refresh = forced provider poll + state
                    // re-read, so the "Data from…" counter actually restarts
                    // (the plain cached read never advanced observedAt).
                    Task { await statusModel.refreshFromProviders() }
                }
            )
        }
    }
}

/// Issue #515: one routed-failure alert, WITH the remedy it names.
///
/// The evidence line is unchanged from #395. Under it sits the #396 repair in
/// exactly the states that model reports: an armed FIX behind the same
/// confirmation Settings uses (nothing leaves the app before the user agrees),
/// a running sign-in with its Stop, a settled outcome, or — when the proxy
/// cannot start one — the daemon's own reason, said in place rather than left
/// as a dead control (the PR #435 rule).
///
/// Accessibility: every control here is a real SwiftUI Button, so it takes
/// keyboard focus and Space/Return like any other; nothing is hover-only. The
/// evidence line keeps its own VoiceOver sentence and each control carries a
/// label naming the account, so neither is read as a bare "Fix".
struct MemberBlackoutBannerRow: View {
    let alert: MemberBlackoutAlert
    /// The deck's account for this alert; nil when state and alert disagree
    /// (mid-refresh), which renders the evidence line alone.
    let account: DeckAccount?
    /// The SAME presentation the Settings row renders — see #515.
    let relogin: ProxyReloginRowPresentation?
    let onFixSignIn: (DeckAccount) -> Void
    let onStop: () -> Void

    @State private var isConfirming = false

    var body: some View {
        let httpStatus = alert.statusCode.map { " (HTTP \($0))" } ?? ""
        // Issue #539 (RULED by Tim): the daemon has seen this member signed in
        // again since the last failure. Same one line, no new row — it just
        // stops shouting, drops the remedy it no longer needs, and says what
        // it is actually waiting for.
        let repaired = alert.isRepairedPending
        // Issue #572: an overload-class streak shares the #539 quiet shape —
        // same evidence line, gray, waiting icon, no promoted repair. The
        // daemon's remedy sentence (no action needed) rides the tooltip.
        // Issue #634: a resting (rate-limited) member takes the same shape.
        let restingText = account.flatMap { account in
            account.proxyCredential?.lowercased() == "resting"
                ? ProxyRelogin.credentialText(for: account) : nil
        }
        let quiet = restingText != nil || repaired || alert.isTransient
        // Issue #537 (Tim): one line, no remedy sentence — the inline action
        // IS the remedy. The full story stays in the tooltip and the
        // accessibility label, where it costs no deck space.
        let visible = restingText.map { "\(alert.label): \($0)" }
            ?? (repaired ? alert.repairedStatusLine : "\(alert.statusLine)\(httpStatus)")
        let message = restingText != nil ? visible : (repaired
            ? "\(alert.repairedStatusLine). \(alert.repairedDetail)"
            : "\(visible). \(alert.remedy)")
        let icon = quiet ? "clock.arrow.circlepath" : "exclamationmark.octagon.fill"
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Label(visible, systemImage: icon)
                .font(.caption)
                .foregroundStyle(quiet ? Color.secondary : Color.red)
                // CodeRabbit (PR #538): statusLine embeds the account label,
                // which is unbounded — without a limit a long label wraps the
                // banner back into the multi-line shape #537 removed. The
                // tooltip and VoiceOver sentence carry the untruncated text.
                .lineLimit(1)
                .truncationMode(.tail)
                .fixedSize(horizontal: false, vertical: true)
                .layoutPriority(1)
                .help(message)
                .accessibilityLabel("Pool alert. \(message)")
            Spacer(minLength: 0)
            // Issues #539/#572/#634: in the quiet states there is nothing to
            // fix, so no action is offered — but a sign-in actually running
            // still shows its progress and its Stop.
            if !quiet || relogin?.display.isRunning == true {
                repairControl
            }
        }
    }

    @ViewBuilder
    private var repairControl: some View {
        if let account, let relogin {
            switch relogin.display {
            case .action(let prominent):
                // CodeRabbit (PR #516): gate on `prominent`, exactly as the
                // Settings row does. A BENCHED member can carry a routed-
                // failure streak — the streak promotes nothing there, because
                // signing in again would not un-bench it — and an ungated
                // button here would show a fix Settings hides: criterion 3's
                // disagreement, reintroduced by the surface meant to end it.
                if prominent {
                    // Promoted on wire evidence: the streak IS the reason, and
                    // the #515 derivation already folded it in, so this button
                    // appears exactly when the Settings row's does.
                    //
                    // The confirmation is a deck POPOVER, not a modal dialog:
                    // the deck lives inside a menu-bar window that a modal
                    // presentation fights with, and the explanation-popover
                    // anatomy (#118/#152) is the surface's own idiom for "read
                    // this, then one button". The disclosure sentence is
                    // Settings' verbatim `ProxyRelogin.confirmation` — one
                    // copy, one seam, so no path reaches the daemon without
                    // the same words first.
                    // Issue #537 (Tim): link-weight, inline — a bordered
                    // button here cost a whole deck row.
                    Button(ProxyRelogin.actionTitle) { isConfirming = true }
                        .buttonStyle(.link)
                        .font(.caption)
                        .controlSize(.small)
                        .help(ProxyRelogin.confirmation(label: account.label))
                        .accessibilityLabel("Fix the proxy sign-in for \(account.label)")
                        .popover(isPresented: $isConfirming, arrowEdge: .bottom) {
                            ProxyReloginConfirmView(label: account.label) {
                                isConfirming = false
                                onFixSignIn(account)
                            }
                        }
                } else if let credentialText = relogin.credentialText {
                    // Not promoted, but not silent either: the row's own
                    // sentence for this state ("Benched in the proxy pool")
                    // says why the remedy the banner names is not offered
                    // here — the same words Settings shows.
                    Text(credentialText)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityLabel("Proxy sign-in. \(credentialText)")
                }
            case .running(let text, let canCancel):
                HStack(spacing: 6) {
                    ProgressView().controlSize(.small)
                    Text(text)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    if canCancel {
                        Button("Stop", action: onStop)
                            .controlSize(.small)
                            .help(ProxyRelogin.cancelTooltip)
                            .accessibilityLabel(
                                "Stop the proxy sign-in for \(account.label)"
                            )
                    }
                }
            case .note(let text), .error(let text):
                Text(text)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityLabel("Proxy sign-in. \(text)")
            case .unavailable(let reason):
                // No button, but never a silent absence: the banner names the
                // remedy, so it must also say why the app cannot run it.
                Text(reason)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityLabel("Proxy sign-in unavailable. \(reason)")
            case .quiet:
                EmptyView()
            }
        }
    }
}

/// Issue #515: the deck's confirmation before a proxy sign-in opens — the
/// WarningExplanationView anatomy (title, calm body, ONE prominent action)
/// carrying Settings' own disclosure sentence. Dismissing it (Escape, or a
/// click outside) is the "no": nothing has been asked of the daemon yet.
struct ProxyReloginConfirmView: View {
    let label: String
    let onConfirm: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Fix the proxy sign-in for \(label)?")
                .font(.system(size: 12, weight: .semibold))
            Text(ProxyRelogin.confirmation(label: label))
                .font(.system(size: 11))
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            Button("Open Sign-in", action: onConfirm)
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .accessibilityLabel("Open the proxy sign-in for \(label)")
                .padding(.top, 4)
        }
        .padding(12)
        .frame(width: 280, alignment: .leading)
    }
}

/// Issue #283: the deck footer's bare-glyph action. No fill, no border, no
/// text — secondary at rest, primary on hover — with the button's NAME kept
/// in the tooltip and the accessibility label so a bare icon costs a
/// VoiceOver user nothing.
struct DeckFooterIconButton: View {
    let systemImage: String
    /// The name the glyph no longer says out loud; leads the tooltip.
    let name: String
    let help: String
    let accessibilityLabel: String
    var accessibilityHint: String?
    /// Renders the in-flight spinner in the glyph's place and disables the
    /// button (the pre-#283 Refresh affordance, preserved).
    var isBusy: Bool = false
    /// Issue #321: generation value the glyph bounces on — each change
    /// plays ONE subtle symbol bounce (the eye's none→some pulse). The
    /// default never changes, so every other footer icon is untouched.
    var pulseValue: Int = 0
    let action: () -> Void

    @State private var isHovered = false

    var body: some View {
        if let accessibilityHint {
            button.accessibilityHint(accessibilityHint)
        } else {
            button
        }
    }

    private var button: some View {
        Button(action: action) {
            Group {
                if isBusy {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: systemImage)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(isHovered ? AnyShapeStyle(.primary) : AnyShapeStyle(.secondary))
                        // Issue #321: one subtle bounce per pulse-value
                        // change — inert for every button that keeps the
                        // constant default.
                        .symbolEffect(.bounce, options: .nonRepeating, value: pulseValue)
                }
            }
            // Issue #271's lesson, stated: size FIRST, then take a plain
            // content shape. `Rectangle().size(…)` anchors the shape at the
            // view's origin, so the hit target drifts off the glyph — that
            // was the #271 bug and it must not be re-introduced here.
            .frame(width: 22, height: 22)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isBusy)
        .onHover { isHovered = $0 }
        .help("\(name) — \(help)")
        .accessibilityLabel(accessibilityLabel)
    }
}

/// Issue #321: the eye's no-op callout — one small caption line in the
/// deck's quiet register, no chrome beyond the popover itself, no dismiss
/// button. It auto-fades after ~4 seconds (generation-keyed so a second
/// no-op click restarts the clock) and, being a transient popover, any
/// outside interaction dismisses it instantly. The text is announced to
/// VoiceOver on presentation: a sighted user gets the anchored explanation,
/// a VoiceOver user hears the same sentence.
struct EyeNoOpCalloutView: View {
    let text: String
    /// The model's presentation generation — restarts the auto-dismiss
    /// timer (and re-announces) when a new no-op click lands while the
    /// callout is already up.
    let generation: Int
    /// Called with the generation this timer was armed for; the model
    /// dismisses only if that generation is still the presented one.
    let onTimeout: (Int) -> Void

    var body: some View {
        Text(text)
            .font(.caption)
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.leading)
            .frame(maxWidth: 220, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .accessibilityLabel(text)
            .task(id: generation) { [generation] in
                AccessibilityNotification.Announcement(text).post()
                try? await Task.sleep(nanoseconds: 4_000_000_000)
                // A cancelled sleep (popover already dismissed, or a newer
                // generation restarted the task) must not dismiss the
                // successor presentation…
                guard !Task.isCancelled else { return }
                // …and neither may a continuation that resumed in the gap
                // between a new presentation and the render pass that
                // cancels this task (cancellation only propagates on view
                // update — CodeRabbit on PR #322). The captured generation
                // lets the model drop a stale timeout on the floor.
                onTimeout(generation)
            }
    }
}

// MARK: - Column

struct DeckColumnView: View {
    let column: DeckColumn
    @ObservedObject var deckModel: DeckPopoverModel
    /// Issue #235: the provider's Availability Health chip content — the
    /// tier-aware 7-day runway verdict beside the column title. Nil renders
    /// no chip (previews/tests default).
    var healthPresentation: AvailabilityHealthPresentation? = nil
    /// Issue #131: the account whose window feeds the menu bar — at most one
    /// row across the WHOLE deck matches, so the two columns can never show
    /// two checkmarks.
    var menuBarSourceAccountID: String? = nil
    /// Issue #131: the source checkmark's tooltip (only the source row
    /// renders it).
    var menuBarSourceTooltip: String = ""
    /// Decision 0047: whether the cards leave out "not in the proxy pool".
    var proxyNotNeeded: Bool = false
    /// Issue #89: per-card staleness derivation, supplied by the popover so
    /// the column stays free of the status model (interval + clock live
    /// there). Defaults to no markers for previews/tests.
    var staleness: (DeckAccountRow) -> DeckFreshness.CardStaleness? = { _ in nil }
    /// Issue #264: per-row clocked sign-in notice, same seam as
    /// `staleness`. The default keeps the row's clock-free derivation for
    /// previews/tests.
    var signInRecovery: (DeckAccountRow) -> DeckFreshness.SignInRecovery? = { $0.signInRecovery }
    /// Issue #176: per-row renew state + action, supplied by the popover so
    /// the column stays free of the renew model (same seam shape as
    /// `staleness`). Defaults render nothing for previews/tests.
    var renewPresentation: (DeckAccountRow) -> AccountRenewPresentation? = { _ in nil }
    var onRenewNow: (DeckAccountRow) -> Void = { _ in }
    /// Issue #199: per-row dismiss for the inline renew outcome line.
    var onDismissRenewOutcome: (DeckAccountRow) -> Void = { _ in }
    /// Issue #213: per-row sign-in flow state + actions, supplied by the
    /// popover so the column stays free of the sign-in model (same seam
    /// shape as `renewPresentation`). Defaults render nothing for
    /// previews/tests.
    var signInPhase: (DeckAccountRow) -> AccountSignInModel.Phase? = { _ in nil }
    var signInError: (DeckAccountRow) -> String? = { _ in nil }
    var onVerifySignIn: (DeckAccountRow) -> Void = { _ in }
    var onRelaunchSignIn: (DeckAccountRow) -> Void = { _ in }
    var onCancelSignIn: (DeckAccountRow) -> Void = { _ in }
    var onDismissSignInError: (DeckAccountRow) -> Void = { _ in }
    /// Issue #542: per-row proxy-credential state + the repair action, same
    /// seam shape as `renewPresentation`. Defaults render nothing for
    /// previews/tests.
    var proxyRelogin: (DeckAccountRow) -> ProxyReloginRowPresentation? = { _ in nil }
    var onFixProxySignIn: (DeckAccountRow) -> Void = { _ in }

    /// Issue #458: the header's aggregate "% left", or nil when nothing in
    /// this column can be summed honestly. Staleness rides the SAME per-row
    /// seam the cards use, so a card the deck already marks "Data from 16 hr
    /// ago" can never quietly prop up the header's number.
    private var columnUsageHeadline: DeckColumnUsageHeadline.Display? {
        DeckColumnUsageHeadline.display(for: column, isStale: { staleness($0) != nil })
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 7) {
                ProviderMarkView(provider: column.provider, size: 20)
                Text(column.title)
                    .font(.system(size: 13, weight: .semibold))
                if let healthPresentation {
                    // Issue #235: the Availability Health chip — a colored
                    // dot + verdict word in the deck's quiet caption voice.
                    // Click opens the detail popover (gauge, readout,
                    // facts); never a banner.
                    AvailabilityHealthChip(
                        presentation: healthPresentation,
                        deckModel: deckModel,
                        warningID: DeckWarningID(
                            topic: .availabilityHealth,
                            elementID: column.provider.rawValue
                        )
                    )
                }
                Spacer()
                // Issue #458: "7 subscriptions · 341% left". The aggregate
                // is LAST so it lands on the header's trailing edge, in line
                // with the member rows' "% left" column (Tim's amendment),
                // and the separator is the deck row's own "name · tier"
                // bubble — same glyph, same tier-scale secondary treatment.
                // `DeckColumnUsageHeadline` (pure) decides whether there is
                // an honest number to show at all; the tooltip carries the
                // denominator whenever the sum is partial.
                HStack(spacing: 0) {
                    Text(column.subscriptionCountText)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .monospacedDigit()
                    if let usage = columnUsageHeadline {
                        // Issue #488 (Tim's field report): the aggregate
                        // renders in the pool's chosen format — the SAME
                        // per-provider sum ↔ share choice the menu bar's
                        // total mode reads — and clicking it flips both.
                        let format = deckModel.poolTotalFormat(for: column.provider)
                        Text(" · ")
                            .font(DeckType.tier)
                            .foregroundStyle(.secondary)
                        Text(usage.text(format))
                            // The row's "% left" treatment, minus the
                            // severity color: a sum crosses no threshold
                            // (341% is not "healthy"), so coloring it would
                            // invent a verdict the number cannot support.
                            .font(DeckType.value)
                            .foregroundStyle(.secondary)
                            .monospacedDigit()
                            .contentShape(Rectangle())
                            .onTapGesture {
                                deckModel.flipPoolTotalFormat(for: column.provider)
                            }
                            .help(usage.tooltip(format) + (format == .share
                                ? " Click to show the sum instead."
                                : " Click to show the share of capacity instead."))
                            .accessibilityLabel(usage.accessibilityLabel(format))
                            .accessibilityAddTraits(.isButton)
                            .accessibilityHint("Switches between the summed % left and its share of the pool's capacity.")
                            // A tap gesture alone isn't activatable by
                            // VoiceOver (CodeRabbit, this PR) — mirror it
                            // as the element's accessibility action.
                            .accessibilityAction {
                                deckModel.flipPoolTotalFormat(for: column.provider)
                            }
                    }
                }
            }
            .padding(.bottom, 2)

            if let emptyText = column.emptyText {
                Text(emptyText)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, minHeight: 40)
            } else {
                ForEach(column.rows) { row in
                    DeckAccountRowView(
                        row: row.with(proxyNotNeeded: proxyNotNeeded),
                        deckModel: deckModel,
                        showsProviderMark: false,
                        showsIdentity: deckModel.showAccountEmails,
                        isMenuBarSource: row.id == menuBarSourceAccountID,
                        menuBarSourceTooltip: menuBarSourceTooltip,
                        isExpanded: deckModel.isExpanded(row.id),
                        staleness: staleness(row),
                        signInRecovery: signInRecovery(row),
                        renew: renewPresentation(row),
                        onRenewNow: { onRenewNow(row) },
                        onDismissRenewOutcome: { onDismissRenewOutcome(row) },
                        signInPhase: signInPhase(row),
                        signInError: signInError(row),
                        onVerifySignIn: { onVerifySignIn(row) },
                        onRelaunchSignIn: { onRelaunchSignIn(row) },
                        onCancelSignIn: { onCancelSignIn(row) },
                        onDismissSignInError: { onDismissSignInError(row) },
                        proxyRelogin: proxyRelogin(row),
                        onFixProxySignIn: { onFixProxySignIn(row) }
                    ) {
                        withAnimation(.easeOut(duration: 0.15)) {
                            deckModel.toggleExpansion(of: row.id)
                        }
                    }
                    // Issue #319 peek (design record item 7): with the
                    // master switch OFF every row renders, but the ones
                    // the current mode WOULD hide render dimmed — the
                    // peek shows both populations honestly. No opacity
                    // change while the switch is on (hidden rows are
                    // simply absent).
                    .opacity(deckModel.isRowDimmedForPeek(row)
                        ? DeckPopoverModel.peekDimmedOpacity : 1)
                }
            }
            // Issue #868: page cards this Mac has no account for.
            ForEach(column.pageCards) { card in
                DeckPageCardRowView(card: card, showsProviderMark: false, showsIdentity: deckModel.showAccountEmails)
            }
        }
    }
}

/// Issue #868: a read-only card for a usage-page account this Mac has no
/// account for (a Team seat, another machine's folder). Laid out like an
/// account card: provider mark, name and tier, one lead line with its
/// percent, and every line once clicked. No buttons.
struct DeckPageCardRowView: View {
    let card: DeckPageCardRow
    let showsProviderMark: Bool
    let showsIdentity: Bool
    @State private var isExpanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 6) {
                    if showsProviderMark, let provider = card.provider {
                        ProviderMarkView(provider: provider, size: 13)
                    }
                    titleText
                        .lineLimit(1)
                    Spacer(minLength: 8)
                    if !isExpanded, let lead = card.lead, let value = lead.valueText {
                        Text(value)
                            .font(DeckType.value)
                            .foregroundStyle(valueColor(for: lead))
                            .monospacedDigit()
                    }
                }
                if showsIdentity, let email = card.email {
                    Text(email)
                        .font(DeckType.tier)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                if !isExpanded, let lead = card.lead {
                    windowCaption(lead, showsValue: false)
                    UsageBarView(window: lead)
                }
            }
            if isExpanded {
                VStack(alignment: .leading, spacing: 12) {
                    ForEach(card.windows) { window in
                        VStack(alignment: .leading, spacing: 5) {
                            windowCaption(window, showsValue: true)
                            UsageBarView(window: window)
                        }
                    }
                }
            }
            Text(card.sourceText)
                .font(DeckType.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            if let problem = card.problem {
                Text(problem)
                    .font(DeckType.caption)
                    .foregroundStyle(.orange)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(9)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(Color.black.opacity(0.13))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(Color.primary.opacity(0.07))
        )
        .contentShape(Rectangle())
        .onTapGesture { isExpanded.toggle() }
        // One VoiceOver element like an account card, read as its text in
        // order; its default action opens and closes it (#869 review).
        .accessibilityElement(children: .combine)
        .accessibilityHint(isExpanded ? "Collapse usage windows" : "Expand usage windows")
        .accessibilityAction { isExpanded.toggle() }
    }

    /// "insight-team · Team" or "LoanMeld · Pro", the tier muted like an
    /// account card's plan.
    private var titleText: Text {
        let name = Text(card.label).font(DeckType.name)
        guard let tier = card.tier else { return name }
        return name + Text(" · \(tier)").font(DeckType.tier).foregroundStyle(.secondary)
    }

    private func windowCaption(_ window: DeckWindow, showsValue: Bool) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(window.title)
                .font(DeckType.caption)
                .foregroundStyle(showsValue ? .primary : .secondary)
                .lineLimit(1)
            Spacer(minLength: 8)
            if let reset = window.displayedResetText {
                Text(reset)
                    .font(DeckType.caption)
                    .foregroundStyle(.secondary)
                    .help(window.resetTooltip)
            }
            if showsValue {
                Text(window.valueText ?? "—")
                    .font(DeckType.value)
                    .foregroundStyle(valueColor(for: window))
                    .monospacedDigit()
            }
        }
    }
}

// MARK: - Type scale

/// Issue #30's canonical card type scale, shared identically by both
/// layouts: restrained sizes modeled on Anthropic's own usage panel.
/// The account name leads at 12 semibold; everything else — inline plan
/// tier, meter captions, reset info — is a muted 10.5; the "% left" value
/// is an 11-semibold accent, right-aligned and color-coded but no longer
/// dominant.
///
/// Issue #134 (Tim directive 2026-07-22, supersedes the #30 scale's
/// "meter labels 11 medium" entry): expanded per-window labels use the
/// SAME caption font and non-bold weight as the collapsed row's label —
/// the dedicated heavier `meterLabel` style is gone.
enum DeckType {
    /// Account name.
    static let name = Font.system(size: 12, weight: .semibold)
    /// Inline plan tier ("· Max (20x)") and identity line.
    static let tier = Font.system(size: 10.5)
    /// Meter captions: limit labels (collapsed AND expanded, issue #134)
    /// and reset info.
    static let caption = Font.system(size: 10.5)
    /// "% left" values, collapsed headline and expanded rows alike.
    static let value = Font.system(size: 11, weight: .semibold)
}

// MARK: - Account row

/// One deck card. Activation moved to Settings → Accounts (spec amendment
/// 2026-07-19, Tim's call) — the popover carries zero activation controls.
/// Issue #131 (Tim directive 2026-07-22): the card checkmark no longer marks
/// CLI-active state — it marks the ONE account across the whole deck whose
/// window currently feeds the menu bar percentage (resolved pin or
/// lowest-across fallback). CLI-active state stays visible in Settings →
/// Accounts (activation radio + marker) and the "Follow Active …" labels.
struct DeckAccountRowView: View {
    let row: DeckAccountRow
    /// Issue #113: the shared popover model also holds which warning
    /// affordance's explanation is presented (one at a time, click to
    /// toggle) — kept in the model so presentation state stays testable.
    @ObservedObject var deckModel: DeckPopoverModel
    let showsProviderMark: Bool
    /// Issue #73: identity (email) under the label renders only when the
    /// Settings → General "Show subscription emails" toggle is on (default off).
    /// Uniform for both providers — no identity, no line.
    var showsIdentity: Bool = false
    /// Issue #131: whether THIS account's window feeds the menu bar — the
    /// deck's single checkmark. At most one row in the whole deck is true.
    var isMenuBarSource: Bool = false
    /// Issue #131: the checkmark's mode-honest tooltip (pinned /
    /// follow-active / lowest-across / fallback), computed once at the
    /// popover level from the same resolution that chose the source row.
    var menuBarSourceTooltip: String = ""
    let isExpanded: Bool
    /// Issue #89: non-nil when this card's newest snapshot is older than
    /// ~2x the effective refresh interval — the card then carries a visible
    /// warning-tinted age line so fossil data can never pass as fresh.
    var staleness: DeckFreshness.CardStaleness? = nil
    /// Issue #264: the clocked sign-in notice (the `.liveIdle` tone needs
    /// the popover's clock + interval, which live in the status model — the
    /// same seam as `staleness`). Nil falls back to the row's clock-free
    /// derivation so previews/tests render unchanged.
    var signInRecovery: DeckFreshness.SignInRecovery? = nil
    /// Issue #176: this account's renew rendering state (nil = no renew
    /// affordance: healthy, signed out, Codex, or a pre-#176 daemon), and
    /// the action that runs the daemon's guarded renew op. Plain values so
    /// the card stays free of the renew model (the popover observes it).
    var renew: AccountRenewPresentation? = nil
    var onRenewNow: (() -> Void)? = nil
    /// Issue #199: clears the inline outcome line (the click site's answer)
    /// and re-arms the renew affordance — the row's explicit dismiss, same
    /// contract as the Settings row's xmark.
    var onDismissRenewOutcome: (() -> Void)? = nil
    /// Issue #213: this account's sign-in-flow state (`AccountSignInModel`,
    /// the SAME per-account slots the Settings roster renders), so the
    /// duplicate "Re-log in…" flow answers on the card that launched it.
    /// Plain values + callbacks, same seam shape as `renew` — the card
    /// stays free of the sign-in model (the popover observes it).
    var signInPhase: AccountSignInModel.Phase? = nil
    var signInError: String? = nil
    var onVerifySignIn: (() -> Void)? = nil
    var onRelaunchSignIn: (() -> Void)? = nil
    var onCancelSignIn: (() -> Void)? = nil
    /// Issue #213: dismisses an error shown with no active phase (a flow
    /// that failed to start); mid-flow errors clear via the flow's own
    /// actions instead.
    var onDismissSignInError: (() -> Void)? = nil
    /// Issue #542: this member's proxy-credential state — the SAME
    /// `proxyReloginModel.presentation(for:routedFailures:)` the pool banner
    /// and the Settings row read, so the card cannot reach a calmer verdict
    /// than they do. Plain values + a callback, the `renew`/`signInPhase`
    /// seam: the card stays free of the repair model (the popover observes
    /// it). Nil — no proxy on this machine, or nothing to say — renders
    /// nothing at all.
    var proxyRelogin: ProxyReloginRowPresentation? = nil
    var onFixProxySignIn: (() -> Void)? = nil
    let onToggle: () -> Void
    /// Issue #118: the "Sign in again…" action opens the Settings window
    /// (Accounts pane, via the model's routed selection) — the environment
    /// action lives here because only views can reach it.
    @Environment(\.openSettings) private var openSettings

    // Tim directive 2026-08-02 ("what changed since I last looked"): when
    // the popover-open diff says this card's headline moved, the card glows
    // softly for a moment. A same-rounded raw change may roll, but a changed
    // displayed integer snaps to the committed value so it can never disagree
    // with By remaining visibility. VoiceOver always reads the live values.
    @State private var glowOpacity: Double = 0
    /// Non-nil only during the decorative animation window: the candidate
    /// value the headline may render. It is seeded at the committed raw value
    /// whenever the displayed integer changed and cleared afterwards.
    @State private var rollingRemaining: Double?
    /// The last capture generation this card animated for. Generation-keyed
    /// (not a one-shot flag) because MenuBarExtra window content can stay
    /// alive across opens — surviving @State must not silence later opens.
    @State private var animatedGeneration = 0

    private var usageChange: DeckUsageChange? {
        deckModel.usageChange(for: row.id)
    }

    private func animateChangeIfNeeded() {
        let generation = deckModel.usageCaptureGeneration
        guard animatedGeneration != generation else { return }
        animatedGeneration = generation
        guard let change = usageChange else {
            // A newer no-change capture invalidates the prior generation's
            // delayed cleanup callbacks, so clear their transient state here.
            glowOpacity = 0
            rollingRemaining = nil
            return
        }
        glowOpacity = 1
        // A rounded-value change can also change By remaining visibility.
        // Seed at the committed value in that case so a newly visible 5%
        // card never spends a frame reading the stale 4% the filter rejected.
        // Same-rounded raw drift may keep the old seed: both values render
        // the same integer, preserving the display/filter invariant.
        rollingRemaining = change.headlineAnimationStartRemaining
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.45) {
            guard animatedGeneration == generation else { return }
            withAnimation(.easeOut(duration: 1.1)) {
                rollingRemaining = change.currentRemaining
            }
            withAnimation(.easeOut(duration: 2.6).delay(0.4)) {
                glowOpacity = 0
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.8) {
            guard animatedGeneration == generation else { return }
            rollingRemaining = nil
        }
    }

    /// The collapsed headline's text may use animation state only while it
    /// belongs to the displayed scope and rounds to the currently committed
    /// percentage. A scope switch, spend headline, or stale delayed state
    /// renders the live truth immediately.
    private func headlineText(worst: DeckWindow, live: String) -> String {
        usageChange?.headlineText(
            animationRemaining: rollingRemaining,
            displayedWindow: worst,
            liveText: live
        ) ?? live
    }

    /// Issue #118 — the one-click path from the sign-in-needed notice into
    /// the roster's existing re-login flow: dismiss the explanation, route
    /// Settings to the Accounts pane, fire the model's sign-in request
    /// (which the app hands to `AccountSignInModel.beginSignIn`, the same
    /// path as the roster's own "Sign in again" chip), and front the
    /// Settings window so the in-progress flow is visible.
    private func beginSignInAgain() {
        deckModel.requestSignInAgain(for: row)
        openSettings()
        SettingsWindowFronting.activateAndFront()
    }

    /// Issue #152 — the duplicate-login warning's one-click path: dismiss
    /// the explanation and fire the model's re-login request, which the app
    /// resolves against fresh state and hands to the SAME
    /// `AccountSignInModel.beginSignIn` flow as the roster chip.
    ///
    /// Issue #213 (Tim's field report 2026-08-02): NO Settings hop anymore.
    /// The old `openSettings()` + fronting raced Terminal's own `activate`
    /// and lost to the status-level deck window, so the click read as a
    /// no-op — and the roster's identical "Re-log in" button then invited a
    /// restart. The flow now renders inline on this card (`signInFlow`
    /// below), and Terminal — the thing the user must interact with — is
    /// the only window the launch brings forward.
    private func beginDuplicateRelogin() {
        deckModel.requestDuplicateRelogin(for: row)
    }

    /// Issue #542 — the card's credential indicator renders ONLY on a
    /// verdict of broken, by either measure the shared derivation accepts
    /// (the proxy's recorded `error`, or a routed-failure streak). The gate
    /// lives in Core so the tripwire tests the thing the card runs.
    private var brokenProxyCredential: ProxyReloginRowPresentation? {
        ProxyRelogin.cardIndicator(proxyRelogin)
    }

    private var proxyCredentialWarningID: DeckWarningID {
        DeckWarningID(topic: .proxyCredential, elementID: row.id)
    }

    /// Whether the repair is actually armed for this member — the popover
    /// offers its button on exactly this condition, so a repair the daemon
    /// says it cannot run never renders a dead control.
    private var proxyRepairIsArmed: Bool {
        guard case .action(let prominent)? = brokenProxyCredential?.display else { return false }
        return prominent && onFixProxySignIn != nil
    }

    /// Dismiss the explanation, then start the repair — the #196/#176
    /// ordering: a presented-warning slot left set on a vanished anchor
    /// re-presents the popover the moment the anchor returns.
    private func fixProxySignIn() {
        deckModel.setWarningPresented(proxyCredentialWarningID, false)
        onFixProxySignIn?()
    }

    /// Issue #771: how this card offers its "This week" graph (the window it
    /// draws and the number that opens it); nil offers no graph at all.
    private var graphOffer: WeeklyUsageGraph.Offer? {
        deckModel.weeklyGraphOffer(for: row, isExpanded: isExpanded)
    }

    private var graphID: DeckWarningID {
        DeckWarningID(topic: .weeklyGraph, elementID: row.id)
    }

    /// Opens or closes the graph.
    private var toggleGraph: () -> Void {
        { deckModel.toggleWarning(graphID) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button(action: onToggle) {
                collapsedLine
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            // Issue #55 (CodeRabbit): VoiceOver must hear the pending state,
            // not just silence, for a DB-active-but-blocked row. Issue #73:
            // opted-in emails are spoken too. Issue #65 (CodeRabbit): the
            // explicit parent label suppresses the child markers' labels, so
            // the duplicate-token warning is folded in here as well. The
            // derivation lives in Core (DeckAccountRow) where it is tested.
            .accessibilityLabel(row.accessibilityLabel(
                showsIdentity: showsIdentity,
                isMenuBarSource: isMenuBarSource
            ))
            .accessibilityHint(isExpanded ? "Collapse usage windows" : "Expand usage windows")
            // Issue #113 (CodeRabbit): the row button's explicit label
            // suppresses the marker's own accessibility element, so the
            // click-to-explain behavior is offered here as a named action
            // whenever the marker renders.
            .accessibilityActions {
                if row.account.hasDuplicateToken {
                    Button("Show duplicate login explanation") {
                        deckModel.toggleWarning(
                            DeckWarningID(topic: .duplicateToken, elementID: row.id)
                        )
                    }
                    // Issue #152: VoiceOver can skip the popover hop — the
                    // named action runs the same one-click re-login path the
                    // popover's "Re-log in…" button offers.
                    Button("Re-log in this profile") {
                        beginDuplicateRelogin()
                    }
                }
                // Issue #542: same contract for the credential indicator —
                // the row button's explicit label suppresses the marker's
                // own element, so the explanation and the repair are named
                // actions here.
                if brokenProxyCredential != nil {
                    Button("Show proxy sign-in explanation") {
                        deckModel.toggleWarning(proxyCredentialWarningID)
                    }
                    if proxyRepairIsArmed {
                        Button("Fix sign-in") { fixProxySignIn() }
                    }
                }
                // Issue #771: same contract for the graph trigger on the
                // card's "% left".
                if graphOffer != nil {
                    Button("Show this week's usage graph") {
                        deckModel.toggleWarning(graphID)
                    }
                }
            }

            if isExpanded {
                expandedWindows
            }

            // Issue #213: the sign-in flow answers ON the card that
            // launched it — progress, the awaiting step (Verify /
            // Re-log in / cancel, the same anatomy as the Settings
            // roster's slot), and any error, all from the shared
            // per-account `AccountSignInModel` state. The roster and this
            // card render the same flow; neither can restart it behind the
            // other's back (`beginSignIn` is re-entrancy-guarded).
            signInFlow

            // Issue #98: the Keychain recovery notice — macOS refused the
            // daemon's read of this account's existing credentials (the
            // dismissed-prompt state). Actionable, honest, and it OUTRANKS
            // the bare stale line (row.staleness already yields nil while
            // this is up): the tooltip says exactly what happened and what
            // to click. Same visual family as the #89 stale line.
            // Issue #113: clickable — the tooltip never appeared inside the
            // MenuBarExtra window, so the coaching opens as an anchored
            // popover on click (same strings).
            if let recovery = row.keychainRecovery {
                let warningID = DeckWarningID(topic: .keychainAccess, elementID: row.id)
                Button {
                    deckModel.toggleWarning(warningID)
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "key.slash")
                            .font(.system(size: 9, weight: .semibold))
                        Text(recovery.text)
                            .font(.system(size: 10))
                    }
                    .foregroundStyle(severityColor(.warning))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help(recovery.tooltip)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(recovery.accessibilityLabel)
                .popover(isPresented: deckModel.warningBinding(warningID), arrowEdge: .bottom) {
                    WarningExplanationView(explanation: .keychain(recovery))
                }
            }

            // Issue #114: the sign-in recovery notice — the daemon reported
            // `signin-required` (stored sign-in missing or expired; for
            // Claude, the fate of every non-active account under CLI
            // ≥ 2.1.216). Same visual family as the #98 notice above, and it
            // likewise OUTRANKS the bare stale line (row.staleness yields
            // nil while this is up): "Sign in needed" is the cause, the age
            // is only the symptom. Mutually exclusive with the Keychain
            // notice — authState is single-valued.
            // Issue #113/#118: clickable — the click opens the anchored
            // explanation, whose primary "Sign in again…" button drops the
            // user into the roster's EXISTING #99-correct sign-in flow for
            // exactly this account (Settings → Accounts opens alongside).
            // Issue #149 (Tim directive): the idle-decay tone renders in the
            // SAME slot with the SAME click path — only glyph, color, and
            // wording calm down (neutral secondary, never amber). Zero
            // functionality lost in either tone.
            if renew?.display == .progress {
                // Issue #176: while the daemon runs this account's renewal
                // the notice slot itself carries the progress — the SAME
                // single-line footprint (Tim's constraint on PR #150: the
                // notice may never grow the card), calm secondary tone.
                HStack(spacing: 4) {
                    ProgressView()
                        .controlSize(.mini)
                    Text("Renewing sign-in…")
                        .font(.system(size: 10))
                        .lineLimit(1)
                }
                .foregroundStyle(Color.secondary)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Renewing sign-in for \(row.account.label)")
            } else if case .outcome(let text, let kind)? = renew?.display {
                // Issue #199 (Tim's field report, first hour on 0.3.11): the
                // decided outcome renders HERE, in the very slot the progress
                // line just occupied — never only in the explanation's "Last
                // renewal attempt" small print, where a busy refusal read as
                // a dead button. Same one-line footprint (the PR #150
                // no-growth contract), daemon detail verbatim, and it holds
                // the slot until dismissed (the #196 Settings outcome-line
                // pattern) so the button can't silently re-arm into an
                // apparent no-op. Busy is prominent-and-calm: primary tone,
                // hourglass — a promise to renew, not an alarm.
                HStack(spacing: 4) {
                    Image(systemName: AccountRenew.glyph(for: kind))
                        .font(.system(size: 9, weight: .semibold))
                    Text(text)
                        .font(.system(size: 10))
                        .lineLimit(1)
                    if let onDismissRenewOutcome {
                        Button(action: onDismissRenewOutcome) {
                            Image(systemName: "xmark")
                                .font(.system(size: 8))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Dismiss renewal result for \(row.account.label)")
                    }
                }
                .foregroundStyle(kind == .busy ? Color.primary : Color.secondary)
                .help(text)
            } else if let notice = row.remotePoolNotice(now: Date()) {
                Text(notice.text)
                    .font(.system(size: 10))
                    .lineLimit(1)
                    .foregroundStyle(notice.isWarning ? severityColor(.warning) : Color.secondary)
                    .help(notice.text)
                    .accessibilityLabel(notice.text)
            } else if let recovery = signInRecovery ?? row.signInRecovery {
                let warningID = DeckWarningID(topic: .signInRequired, elementID: row.id)
                Button {
                    deckModel.toggleWarning(warningID)
                } label: {
                    HStack(spacing: 4) {
                        // Issue #264: the live tone trades the sleeping moon
                        // for a radio glyph — the account is in use and its
                        // numbers are current; only the stored sign-in is
                        // still renewing in the background.
                        Image(systemName: recovery.tone == .signedOut
                            ? "person.crop.circle.badge.exclamationmark"
                            : recovery.tone == .liveIdle
                                ? "dot.radiowaves.left.and.right"
                                : "moon.zzz")
                            .font(.system(size: 9, weight: .semibold))
                        Text(recovery.text)
                            .font(.system(size: 10))
                            // Orchestrator verify on PR #150 (Tim's
                            // constraint 1): the notice may NEVER grow the
                            // card — one line, both tones, truncation beats
                            // growth if wording ever drifts. The full copy
                            // stays reachable in the click-through
                            // explanation and the tooltip.
                            .lineLimit(1)
                    }
                    .foregroundStyle(recovery.tone == .signedOut
                        ? severityColor(.warning)
                        : Color.secondary)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help(recovery.tooltip)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(recovery.accessibilityLabel)
                // VoiceOver can skip the popover hop: the named action runs
                // the same one-click path the popover's button offers.
                .accessibilityAction(named: "Sign in again") {
                    beginSignInAgain()
                }
                // Issue #176: VoiceOver can renew without the popover hop
                // too — same action the explanation's button runs, INCLUDING
                // the dismissal (CodeRabbit, PR #196): the notice swaps to
                // the progress line mid-renewal, and a presented-warning slot
                // left set on a vanished anchor re-presents the popover the
                // moment the notice returns.
                .accessibilityActions {
                    if renew?.action == .renewNow, let onRenewNow {
                        Button("Renew sign-in now") {
                            deckModel.setWarningPresented(warningID, false)
                            onRenewNow()
                        }
                    }
                }
                .popover(isPresented: deckModel.warningBinding(warningID), arrowEdge: .bottom) {
                    // Issue #176: the idle explanation carries the renew
                    // story — the "Renew now" secondary action (with the
                    // honest tiny-invocation / 5-hour-window disclosure in
                    // the body and tooltip) when the daemon says it can, or
                    // the calm authOverride sentence in the body when it
                    // honestly can't. The #118 sign-in path stays primary.
                    SignInExplanationView(
                        explanation: .signIn(recovery, renew: renew),
                        secondaryTitle: renew?.action == .renewNow ? "Renew now" : nil,
                        secondaryHelp: "Renews this subscription's sign-in in the background. "
                            + AccountRenew.disclosure,
                        secondaryAccessibilityLabel: "Renew sign-in for \(row.account.label)",
                        onSecondary: renew?.action == .renewNow && onRenewNow != nil
                            ? {
                                deckModel.setWarningPresented(warningID, false)
                                onRenewNow?()
                            }
                            : nil
                    ) {
                        beginSignInAgain()
                    }
                }
            }

            // Issue #89: the stale line renders in BOTH collapsed and
            // expanded states, outside the card button so it keeps its own
            // accessibility element. Tooltip carries the data age plus the
            // account's last refresh error (when the daemon reported one).
            // Issue #113: clickable for the same reason — the age + last
            // refresh error must be reachable, not tooltip-theoretical.
            // Issue #185 (Tim, live): the explanation must offer the FIX,
            // not just the diagnosis — same anatomy as the #118 sign-in
            // popover, with "Refresh now" running the footer button's
            // forced provider poll (#72). The body copy is cause-classified
            // (helper-missing renders coaching, never a dead spawn path).
            if let staleness {
                let warningID = DeckWarningID(topic: .staleData, elementID: row.id)
                Button {
                    deckModel.toggleWarning(warningID)
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "clock.badge.exclamationmark")
                            .font(.system(size: 9, weight: .semibold))
                        Text(staleness.text)
                            .font(.system(size: 10))
                    }
                    .foregroundStyle(severityColor(.warning))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help(staleness.tooltip)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(staleness.accessibilityLabel)
                // VoiceOver can skip the popover hop: the named action runs
                // the same one-click refresh the popover's button offers.
                .accessibilityAction(named: "Refresh now") {
                    deckModel.requestStaleRefresh()
                }
                .popover(isPresented: deckModel.warningBinding(warningID), arrowEdge: .bottom) {
                    SignInExplanationView(
                        explanation: .stale(staleness),
                        actionTitle: "Refresh now",
                        actionHelp: "Ask the daemon to poll the providers for fresh usage now",
                        actionAccessibilityLabel: "Refresh usage data now"
                    ) {
                        deckModel.requestStaleRefresh()
                    }
                }
            }
        }
        .padding(9)
        // Issue #30: cards sit clearly darker than the panel so each account
        // reads as a distinct card — a black scrim (darkens in BOTH light
        // and dark appearance, unlike the near-invisible system fills) plus
        // a hairline edge.
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(Color.black.opacity(0.13))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(Color.primary.opacity(0.07))
        )
        // The change glow: a soft accent halo (hairline + shadow, no fill)
        // that fades out over ~3 s — noticeable when you look, invisible
        // when you don't. Accent, never a severity color: "this moved" is
        // information, not an alarm. Decorative only (glowOpacity is 0 for
        // unchanged cards and the overlay hit-tests nothing).
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(Color.accentColor.opacity(0.5 * glowOpacity), lineWidth: 1)
                .allowsHitTesting(false)
        )
        // Issue #771: the card whose graph is open is outlined, as in the
        // mockup Tim picked.
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(Color.accentColor, lineWidth: 1)
                .opacity(deckModel.isWarningPresented(graphID) ? 1 : 0)
                .allowsHitTesting(false)
        )
        .shadow(color: Color.accentColor.opacity(0.32 * glowOpacity), radius: 7)
        // Issue #771 (Tim's pick from the 2026-10-22 mockups): the graph opens
        // in a popover BESIDE the card, so the deck never changes size.
        .popover(isPresented: deckModel.warningBinding(graphID), arrowEdge: .trailing) {
            if let window = graphOffer?.window {
                WeeklyGraphPopoverView(
                    accountID: row.account.id,
                    accountLabel: row.account.label,
                    window: window,
                    model: deckModel.weeklyGraph
                )
            }
        }
        .onAppear(perform: animateChangeIfNeeded)
        // The open-diff publishes AFTER children appear (parent onAppear
        // ordering), so the trigger listens for the capture generation too;
        // the per-generation guard keeps it one-shot per open.
        .onChange(of: deckModel.usageCaptureGeneration) { animateChangeIfNeeded() }
        // Menu bar pin (account percentage picker follow-up, Tim's call):
        // right-click a card to pin its percentage to the menu bar — or
        // follow the provider's ACTIVE account so the menu bar tracks every
        // activation switch — without opening Settings. Same daemon-backed
        // setting as the Settings → General picker.
        .contextMenu {
            Button(deckModel.isMenuBarPinned(row.account.id)
                ? "Unpin from Menu Bar"
                : "Pin to Menu Bar") {
                deckModel.toggleMenuBarPin(accountID: row.account.id)
            }
            // Issue #292 (Tim's field report): a pinned account always
            // showed its lowest window — no way to watch the Fable weekly.
            // While pinned, the pin can choose a window class; "Lowest
            // window" is the unchanged default, and a chosen window the
            // account stops reporting falls back to lowest with honest
            // copy in the popover source line.
            if deckModel.isMenuBarPinned(row.account.id) {
                Picker("Menu Bar Window", selection: Binding(
                    get: {
                        deckModel.menuBarPinWindow(for: row.account.id)?.rawValue ?? ""
                    },
                    set: { key in
                        deckModel.pinMenuBar(
                            accountID: row.account.id,
                            window: MenuBarPinResolver.PinWindow(rawValue: key)
                        )
                    }
                )) {
                    ForEach(pinWindowMenuOptions, id: \.key) { option in
                        Text(option.title).tag(option.key)
                    }
                }
            }
            // Issue #746 (Tim, 2026-10-08): which window THIS card leads
            // with — the same shape as the #292 menu-bar window picker,
            // offering only windows the card reports. "Deck setting" follows
            // Settings → General. Claude only, like the deck setting.
            if row.provider == .claude {
                Picker("Lead With", selection: Binding(
                    get: { deckModel.leadWindowOverride(for: row.account.id)?.rawValue ?? "" },
                    set: { key in
                        deckModel.setLeadWindowOverride(DeckLeadWindow(rawValue: key), for: row.account.id)
                    }
                )) {
                    ForEach(leadWindowMenuOptions, id: \.key) { option in
                        Text(option.title).tag(option.key)
                    }
                }
            }
            if let provider = DeckProvider.from(row.account.provider) {
                Toggle(
                    "Follow Active \(provider.displayName) Subscription",
                    isOn: Binding(
                        get: { deckModel.isMenuBarFollowingActive(provider: provider) },
                        set: { _ in deckModel.toggleMenuBarFollowActive(provider: provider) }
                    )
                )
            }
            // Issue #319: the manual Hide/Show line (third line). Enabled in
            // By-account and By-remaining modes; DISABLED — visible and grayed,
            // never hidden — in By-zero-weightings, whose hiding is
            // automatic. Keyed to the stable account id. Manual wins both
            // ways: the label follows the MODE's verdict for this row
            // (master switch aside), so while peeking with the eye off a
            // window-hidden row reads "Show on Deck" — and that Show
            // persists as a pin that keeps the account visible even when it
            // fails an enabled By remaining criterion.
            Button(deckModel.manualToggleOffersShow(row)
                ? "Show on Deck"
                : "Hide from Deck") {
                deckModel.toggleManualVisibility(row)
            }
            .disabled(!deckModel.contextMenuHideShowEnabled)
        }
    }

    /// Issue #292: the pin's window rows — "Lowest window" plus only the
    /// window classes this account actually reports (CodeRabbit, PR #293:
    /// offering a class the account never has invites a dead choice), each
    /// named with the card's own window title ("Weekly · Fable"). A stored
    /// choice whose class isn't reported right now earns a ghost row so
    /// the picker always contains its current selection.
    private var pinWindowMenuOptions: [(key: String, title: String)] {
        var options: [(key: String, title: String)] = [(key: "", title: "Lowest window")]
        for choice in MenuBarPinResolver.PinWindow.allCases {
            if let window = row.windows.first(where: { choice.matches(scope: $0.scope) }) {
                options.append((key: choice.rawValue, title: window.title))
            }
        }
        if let current = deckModel.menuBarPinWindow(for: row.account.id),
           !options.contains(where: { $0.key == current.rawValue }) {
            options.append((key: current.rawValue, title: "\(current.genericTitle) (not reported)"))
        }
        return options
    }

    /// Issue #746: the card's lead-window rows — "Deck setting" (naming the
    /// deck's current choice), "Lowest window", then only the window classes
    /// this card reports, each named with the card's own window title
    /// ("Weekly · Fable"). A stored choice whose class isn't reported right
    /// now earns a ghost row so the picker always contains its selection.
    private var leadWindowMenuOptions: [(key: String, title: String)] {
        var options = [(key: "", title: "Deck setting · \(deckModel.leadWindow.title)")]
        for choice in DeckLeadWindow.allCases {
            guard let window = choice.pinWindow else {
                options.append((key: choice.rawValue, title: choice.title))
                continue
            }
            if let reported = row.windows.first(where: { window.matches(scope: $0.scope) }) {
                options.append((key: choice.rawValue, title: reported.title))
            }
        }
        if let current = deckModel.leadWindowOverride(for: row.account.id),
           !options.contains(where: { $0.key == current.rawValue }) {
            options.append((key: current.rawValue, title: "\(current.title) (not reported)"))
        }
        return options
    }

    /// Issue #213: the card's inline sign-in flow surface — the same phase
    /// grammar as the Settings roster's `signInControls`, sized to the card
    /// (10 pt text, mini controls). The awaiting step keeps all three
    /// affordances — Verify (daemon read-back), Re-log in (reopens Terminal
    /// with the SAME stored command, never a flow restart), cancel —
    /// because Terminal can be closed or its automation prompt denied. The
    /// error line renders in warning tint; a flow that never started
    /// (phase nil) carries its own dismiss xmark.
    @ViewBuilder
    private var signInFlow: some View {
        switch signInPhase {
        case .launching, .activating, .verifying:
            HStack(spacing: 4) {
                ProgressView().controlSize(.mini)
                Text(signInProgressText)
                    .font(.system(size: 10))
                    .lineLimit(1)
            }
            .foregroundStyle(Color.secondary)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(signInProgressText) \(row.account.label)")
        case .awaitingSignIn:
            HStack(spacing: 5) {
                Text("Waiting for login in Terminal…")
                    .font(.system(size: 10))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                Button("Verify") { onVerifySignIn?() }
                    .controlSize(.mini)
                    .help("Check with the provider that this profile is now signed in")
                Button("Re-log in") { onRelaunchSignIn?() }
                    .controlSize(.mini)
                    .help("Open Terminal with the provider's login command again — use this if no Terminal window appeared or you closed it")
                Button {
                    onCancelSignIn?()
                } label: {
                    Image(systemName: "xmark")
                }
                .controlSize(.mini)
                .accessibilityLabel("Cancel sign-in for \(row.account.label)")
            }
        case nil:
            EmptyView()
        }
        if let signInError {
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Image(systemName: "exclamationmark.triangle")
                    .font(.system(size: 9, weight: .semibold))
                Text(signInError)
                    .font(.system(size: 10))
                    .fixedSize(horizontal: false, vertical: true)
                if signInPhase == nil, let onDismissSignInError {
                    Button(action: onDismissSignInError) {
                        Image(systemName: "xmark")
                            .font(.system(size: 8))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Dismiss sign-in error for \(row.account.label)")
                }
            }
            .foregroundStyle(severityColor(.warning))
            .help(signInError)
        }
    }

    /// Issue #213: same wording as the Settings roster's progress line.
    private var signInProgressText: String {
        switch signInPhase {
        case .verifying: return "Verifying…"
        case .activating: return "Activating this subscription for sign-in…"
        default: return "Opening Terminal…"
        }
    }

    /// Collapsed card (issue #30 anatomy, both layouts): title row — inline
    /// provider mark, name with the muted plan tier inline ("Studio ·
    /// Max (20x)"), the menu-bar-source checkmark when this account feeds
    /// the menu bar (issue #131), right-aligned % left — then a meter
    /// caption row with the limit label LEFT and reset info (zone-free per
    /// issue #137) RIGHT, then the thin bar. The provider mark stays inline in the
    /// title row — never a leading gutter — so every element shares one left
    /// edge (issue #28).
    private var collapsedLine: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
                if showsProviderMark, let provider = row.provider {
                    ProviderMarkView(provider: provider, size: 13)
                }
                titleText
                    .lineLimit(1)
                if isMenuBarSource {
                    // Issue #131: the deck's ONE checkmark — this account's
                    // window feeds the menu bar percentage (resolved pin,
                    // follow-active, or lowest-across). Never an
                    // activation/CLI-active marker; that state lives in
                    // Settings → Accounts.
                    MenuBarSourceCheckmark(tooltip: menuBarSourceTooltip)
                }
                if row.account.hasDuplicateToken {
                    // Issue #65: two profiles appear to hold the same login.
                    // Issue #113: clicking the marker opens the explanation
                    // (a tap gesture on the marker's own hit area — never a
                    // nested Button; see DuplicateTokenMarkerView).
                    // Issue #152: the explanation names THIS profile and
                    // carries the "Re-log in…" one-click action — the deck
                    // row itself stays one line (the action lives inside
                    // the popover, never on the collapsed row).
                    DuplicateTokenMarkerView(
                        isExplaining: deckModel.warningBinding(
                            DeckWarningID(topic: .duplicateToken, elementID: row.id)
                        ),
                        explanation: .duplicateToken(
                            reloginLabel: row.account.label,
                            provider: row.provider
                        ),
                        onRelogin: { beginDuplicateRelogin() }
                    )
                }
                if let weight = row.proxyWeightPresentation {
                    // Proxy routing weight: deliberately the quietest element
                    // on the row — tier-scale, secondary, grouped with the
                    // title cluster so it never competes with the headline
                    // percent. Absent field (no proxy) renders nothing.
                    // Issue #272 (rekeyed by #287): the value follows the
                    // window the row displays — a Fable-benched account
                    // shows 0 whenever anything but its general weekly is
                    // on screen (including the Weekly-focus fallback path);
                    // its live weight routes only other models.
                    ProxyWeightBadge(presentation: weight)
                }
                if let broken = brokenProxyCredential {
                    // Issue #542: the card's own word on a dead proxy
                    // sign-in, sitting right beside the ⑂ weight it
                    // explains — Tim's 2026-09-17 question was "why does
                    // this card have no weight and why is nothing asking me
                    // to sign in?". Deck space is sacred (#537), so this
                    // adds a glyph and never a row; the whole story lives
                    // in the popover it opens.
                    ProxyCredentialMarkerView(
                        account: row.account,
                        presentation: broken,
                        isExplaining: deckModel.warningBinding(proxyCredentialWarningID),
                        onFix: fixProxySignIn
                    )
                }
                Spacer(minLength: 8)
                // Issue #33 amendment: the headline percent only exists
                // while collapsed — expanded rows carry their own numbers.
                // Issue #139: on a spend-headlined card (spend-only account)
                // the value is the payload-stated dollars, like the row.
                if let worst = row.headlineWindow(isExpanded: isExpanded),
                   let remainingText = worst.valueText {
                    Text(headlineText(worst: worst, live: remainingText))
                        .font(DeckType.value)
                        .foregroundStyle(valueColor(for: worst))
                        .monospacedDigit()
                        // Numeric transition for display-safe animation
                        // state; rounded-value changes snap and leave it inert.
                        .contentTransition(.numericText(
                            countsDown: (usageChange?.currentRemaining ?? 0) < (usageChange?.previousRemaining ?? 0)
                        ))
                        // Issue #771: this number opens the card's "This week"
                        // graph; a click anywhere else still expands the card.
                        .modifier(WeeklyGraphTrigger(offer: graphOffer, slot: .headline, open: toggleGraph))
                }
            }
            if showsIdentity, let identity = row.account.identity, !identity.isEmpty {
                Text(identity)
                    .font(DeckType.tier)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            if !isExpanded {
                if let worst = row.worstWindow {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(worst.title)
                            .font(DeckType.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                        Spacer(minLength: 8)
                        // Issue #67: the reset phrase never ellipsizes — the
                        // window label truncates first; the phrase wraps if
                        // it must. Tooltip carries the absolute timestamp.
                        resetTextView(for: worst)
                    }
                }
                UsageBarView(window: row.worstWindow)
                // Issue #101: "100% left" minutes after heavy use is
                // factually right but cognitively wrong — the rollover
                // annotation supplies the missing context.
                if let rollover = row.worstWindow?.rolloverText {
                    Text(rollover)
                        .font(DeckType.caption)
                        .foregroundStyle(.secondary)
                }
            }
            // Issue #665 (Tim): the #503 "Est. dry" caption is gone — it
            // took a line on every card and never changed a decision.
        }
    }

    /// Issue #67: shared reset-text treatment for collapsed and expanded
    /// rows. Layout priority keeps the phrase whole (the sibling label
    /// truncates first); wrapping is allowed as the last resort — never an
    /// ellipsis that hides the reset time. Every reset text carries a hover
    /// tooltip with the full absolute timestamp as backstop.
    /// Issue #145 (generalizing #143): ANY window without a real reset —
    /// rate-limit or spend — suppresses the former "no reset data"
    /// placeholder (`displayedResetText` is nil) and the slot renders
    /// nothing at all. The #101 unanchored copy and real timestamps render
    /// as always; the tooltip keeps the fuller explanation either way.
    @ViewBuilder
    private func resetTextView(for window: DeckWindow) -> some View {
        if let reset = window.displayedResetText {
            Text(reset)
                .font(DeckType.caption)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.trailing)
                .fixedSize(horizontal: false, vertical: true)
                .layoutPriority(1)
                // Issue #101: unanchored windows explain the fresh-window
                // state here instead of surfacing the placeholder timestamp;
                // anchored windows keep the issue #67 absolute-timestamp
                // backstop.
                .help(window.resetTooltip)
        }
    }

    /// "Studio · Max (20x)" — the plan tier inline beside the name, muted
    /// and smaller (issue #30, item 5); just the name when the tier is
    /// unknown. Concatenated Text so the pair truncates as one run.
    private var titleText: Text {
        let name = Text(row.account.label).font(DeckType.name)
        guard let tier = row.account.planLabel else { return name }
        return name
            + Text(" · \(tier)")
                .font(DeckType.tier)
                .foregroundStyle(.secondary)
    }

    /// Expanded state — row anatomy modeled on Claude Code's own usage
    /// panel (issue #28), on issue #30's shared type scale: limit label left
    /// in primary color, reset info (zone-free per issue #137; the tooltip
    /// keeps the zone) and the semibold
    /// percent right-aligned on the same line, a thin full-width bar below,
    /// and generous vertical rhythm between rows. The number keeps the
    /// locked "% left" semantics. Spend rows render muted with no severity
    /// color. Issue #134 (Tim directive 2026-07-22): the window label uses
    /// EXACTLY the collapsed row's caption font and non-bold weight — the
    /// former 11-medium `meterLabel` read as bold next to the collapsed
    /// presentation. Typography only; label color and layout unchanged.
    private var expandedWindows: some View {
        VStack(alignment: .leading, spacing: 12) {
            if row.windows.isEmpty {
                Text("No usage windows reported")
                    .font(DeckType.caption)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(row.windows) { window in
                    VStack(alignment: .leading, spacing: 5) {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(window.title)
                                .font(DeckType.caption)
                                .foregroundStyle(window.isSpend ? Color.secondary : Color.primary)
                                .lineLimit(1)
                            Spacer(minLength: 8)
                            // Issue #67: the complete reset phrase (weekday
                            // and time; zone lives in the tooltip per #137)
                            // is the one thing expansion exists to show — it
                            // must never ellipsize. The label truncates
                            // first; the phrase may wrap.
                            resetTextView(for: window)
                            // Issue #139: spend rows show "$X.XX of $Y.YY"
                            // when the payload stated amounts + currency;
                            // the bare percent otherwise (unchanged).
                            Text(window.valueText ?? "—")
                                .font(DeckType.value)
                                .foregroundStyle(valueColor(for: window))
                                .monospacedDigit()
                                // Issue #771: expanded, the headline number is
                                // gone, so the weekly's own number opens it.
                                .modifier(WeeklyGraphTrigger(
                                    offer: graphOffer,
                                    slot: .row(scope: window.id),
                                    open: toggleGraph
                                ))
                                .layoutPriority(2)
                        }
                        UsageBarView(window: window)
                        // Issue #101: rollover context for a window that
                        // just rolled — "Week reset just now / at 10:19 AM".
                        if let rollover = window.rolloverText {
                            Text(rollover)
                                .font(DeckType.caption)
                                .foregroundStyle(.secondary)
                        }
                        if window.stale {
                            Text("stale")
                                .font(.system(size: 9))
                                .foregroundStyle(.secondary)
                        }
                    }
                }
            }
        }
        .padding(.top, 4)
    }
}

// MARK: - Reachable explanations (issue #113)

/// The anchored explanation a warning affordance opens on click. `.help`
/// tooltips are unreliable inside the MenuBarExtra window (hover produced
/// nothing on Tim's live v0.3.0), so every warning affordance presents this
/// small popover instead — calm Direction-A framing, existing strings only,
/// dismissed by clicking anywhere outside (standard transient behavior).
struct WarningExplanationView: View {
    let explanation: DeckWarningExplanation

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(explanation.title)
                .font(.system(size: 12, weight: .semibold))
            Text(explanation.body)
                .font(.system(size: 11))
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(12)
        .frame(width: 280, alignment: .leading)
    }
}

/// Issue #118: the sign-in-needed notice's explanation popover — the same
/// calm anatomy as WarningExplanationView (existing strings only) plus ONE
/// primary action: "Sign in again…", the one-click path into the roster's
/// existing re-login flow for this exact account. Direction-A restraint: a
/// single small prominent button, no competing affordances.
/// Issue #152: the duplicate-login explanation reuses this exact anatomy
/// with "Re-log in…" wording — the action parameters exist so the two
/// surfaces share one view instead of growing parallel popovers.
struct SignInExplanationView: View {
    let explanation: DeckWarningExplanation
    var actionTitle: String = "Sign in again…"
    var actionHelp: String = "Opens Settings → Subscriptions and starts this subscription's sign-in flow"
    var actionAccessibilityLabel: String = "Sign in again for this subscription"
    /// Issue #176: optional second action beside the primary — the idle
    /// notice's "Renew now" renders here (the #152 lesson: row actions live
    /// inside the explanation popover, never on the collapsed row). Nil
    /// keeps every existing call site pixel-identical.
    var secondaryTitle: String?
    var secondaryHelp: String = ""
    var secondaryAccessibilityLabel: String = ""
    var onSecondary: (() -> Void)?
    let onSignInAgain: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(explanation.title)
                .font(.system(size: 12, weight: .semibold))
            Text(explanation.body)
                .font(.system(size: 11))
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                Button(action: onSignInAgain) {
                    Text(actionTitle)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .help(actionHelp)
                .accessibilityLabel(actionAccessibilityLabel)
                if let secondaryTitle, let onSecondary {
                    Button(action: onSecondary) {
                        Text(secondaryTitle)
                    }
                    .controlSize(.small)
                    .help(secondaryHelp)
                    .accessibilityLabel(secondaryAccessibilityLabel)
                }
            }
            .padding(.top, 4)
        }
        .padding(12)
        .frame(width: 280, alignment: .leading)
    }
}

// MARK: - Availability Health (issue #235)

/// The verdict's display color: green/gold/red matching the band names
/// (the deck's blue-healthy palette is per-window severity; the health
/// verdict is its own locked traffic-light language). Nil verdict — no
/// usable accounts — renders the muted secondary tone.
func availabilityColor(_ verdict: AvailabilityVerdict?) -> Color {
    switch verdict {
    case .green: return Color(nsColor: .systemGreen)
    case .yellow: return severityColor(.warning)
    case .red: return .red
    case nil: return .secondary
    }
}

/// Issue #235: the per-provider Availability Health chip beside the column
/// title — a shape-coded dot, deliberately in the deck's quiet caption
/// voice. Issue #242: the verdict word is OFF by default (noise for most
/// users, per Tim) and returns behind Settings → General → Accessibility's
/// "Show health verdict labels" toggle; the dot carries the menu bar's #235
/// shape coding (shared `AvailabilityVerdictShape`) so color is never the
/// only signal even without the word. Clicking opens the detail popover
/// through the model's one-at-a-time presentation slot (the #113
/// click-to-explain idiom; tooltips are unreliable inside MenuBarExtra
/// windows) — popover and the VoiceOver summary are identical in both
/// label modes.
/// Issue #328: HOVERING the icon presents the same popover after a short
/// hover-intent delay (Tim: nothing indicated the icon was clickable);
/// leaving both the icon and the popover dismisses it after a brief grace,
/// so the pointer can cross the gap between them without flicker. Click
/// stays as the second path and the accessibility/touch fallback; a click
/// on a hover-opened popover pins it (today's click-owned lifecycle)
/// rather than toggle-dismissing the thing being reached for. All timing
/// and ownership decisions live in Core's `HealthHoverMachine`; this view
/// only runs its effects against the model's presentation slot, so hover
/// and click share ONE popover binding and can never double-present.
/// Issue #332: the `.help` tooltip is GONE — with #328's hover popover it
/// showed two pop-ups at once, and its "Click for details" copy was stale.
/// The hover popover is the single hover surface; VoiceOver keeps the full
/// meaning via the explicit accessibility label (summary) and hint below.
struct AvailabilityHealthChip: View {
    let presentation: AvailabilityHealthPresentation
    @ObservedObject var deckModel: DeckPopoverModel
    let warningID: DeckWarningID

    @State private var hoverMachine = HealthHoverMachine()
    @State private var hoverTimer: Task<Void, Never>?

    var body: some View {
        let display = AvailabilityHealthChipDisplay.make(
            verdict: presentation.verdict,
            chipWord: presentation.chipWord,
            showsVerdictLabels: deckModel.showsHealthVerdictLabels
        )
        Button {
            apply(hoverMachine.clicked())
        } label: {
            HStack(spacing: 4) {
                VerdictDotView(
                    shape: display.shape,
                    color: availabilityColor(presentation.verdict)
                )
                if let word = display.word {
                    Text(word)
                        .font(DeckType.caption)
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.horizontal, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { inside in
            apply(hoverMachine.iconHoverChanged(inside))
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(presentation.accessibilitySummary)
        .accessibilityHint("Shows the availability details")
        .popover(isPresented: deckModel.warningBinding(warningID), arrowEdge: .bottom) {
            AvailabilityHealthPopoverView(presentation: presentation)
                .onHover { inside in
                    apply(hoverMachine.popoverHoverChanged(inside))
                }
        }
        .onChange(of: deckModel.presentedWarning) { _, presented in
            // External dismissal or slot steal (Escape, outside click,
            // another affordance, the #113 reconcile): reset the machine
            // so the next hover starts clean. The machine distinguishes a
            // steal (another warning now presented) from the slot merely
            // clearing — a clear must not kill an in-flight hover intent
            // whose pointer is still parked on the icon. Our own
            // `present`/`dismiss` effects land here too; the machine
            // no-ops them by construction.
            if presented != warningID {
                apply(hoverMachine.slotChanged(toPresented: presented != nil))
            }
        }
        .onAppear {
            // The presented-warning slot survives a deck close/reopen
            // (#113), but this machine is @State and rebuilds as idle —
            // idle over a live popover would make the first click emit a
            // slot-no-op present, a visibly swallowed click. Adopt the
            // reopened popover as click-pinned.
            if deckModel.isWarningPresented(warningID) {
                apply(hoverMachine.adoptPresentedSlot())
            }
        }
        .onDisappear {
            // Layout switch or column removal mid-hover: kill the pending
            // timer so it can't fire into a rebuilt hierarchy.
            hoverTimer?.cancel()
            hoverTimer = nil
        }
    }

    /// Run the machine's effects. Presentation goes through the model's
    /// one-at-a-time slot exactly like a click always has; `dismiss` uses
    /// the same guarded setter, so a stale hover can never tear down a
    /// popover the slot has since handed to someone else.
    private func apply(_ effects: [HealthHoverMachine.Effect]) {
        for effect in effects {
            switch effect {
            case .scheduleTimer(let delay, let generation):
                hoverTimer?.cancel()
                hoverTimer = Task { @MainActor in
                    try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
                    guard !Task.isCancelled else { return }
                    apply(hoverMachine.timerFired(generation: generation))
                }
            case .cancelTimer:
                hoverTimer?.cancel()
                hoverTimer = nil
            case .present:
                deckModel.setWarningPresented(warningID, true)
            case .dismiss:
                deckModel.setWarningPresented(warningID, false)
            }
        }
    }
}

/// Issue #242: the chip's verdict dot — the same shape coding as the menu
/// bar's status dot (green circle / yellow triangle / red octagon / hollow
/// no-data ring), drawn from the shared Core geometry so the two surfaces
/// can never drift apart.
struct VerdictDotView: View {
    let shape: AvailabilityVerdictShape
    let color: Color
    var size: CGFloat = 7

    var body: some View {
        let dotShape = VerdictDotShape(shape: shape)
        Group {
            if shape.isStroked {
                dotShape.stroke(
                    color,
                    lineWidth: AvailabilityVerdictShape.ringLineWidth
                )
            } else {
                dotShape.fill(color)
            }
        }
        .frame(width: size, height: size)
    }
}

/// SwiftUI wrapper over the shared Core path geometry. The Core paths are
/// authored in AppKit's unflipped coordinates (triangle apex at maxY = top);
/// SwiftUI's space is flipped, so the path is mirrored about the rect's
/// vertical midline to keep the triangle pointing up.
struct VerdictDotShape: Shape {
    let shape: AvailabilityVerdictShape

    func path(in rect: CGRect) -> Path {
        let flip = CGAffineTransform(translationX: 0, y: 2 * rect.midY)
            .scaledBy(x: 1, y: -1)
        return Path(shape.path(in: rect)).applying(flip)
    }
}

/// Tim's #235 refinement: the 0–100 sustainable-pace bar — three colored
/// segments (red 0–33, yellow 33–66, green 66–100) with a needle at the
/// current score, so "where within the band" is visible at a glance.
/// Decorative: the readout sentence beside it speaks the same value.
struct AvailabilityGaugeView: View {
    /// 0–100, from `AvailabilityHealthEngine.displayScore(forMultiple:)`.
    let score: Double

    var body: some View {
        GeometryReader { proxy in
            let width = proxy.size.width
            ZStack(alignment: .leading) {
                HStack(spacing: 2) {
                    RoundedRectangle(cornerRadius: 2, style: .continuous)
                        .fill(Color.red.opacity(0.35))
                        .frame(width: width * 0.33)
                    RoundedRectangle(cornerRadius: 2, style: .continuous)
                        .fill(severityColor(.warning).opacity(0.4))
                        .frame(width: width * 0.33)
                    RoundedRectangle(cornerRadius: 2, style: .continuous)
                        .fill(Color(nsColor: .systemGreen).opacity(0.4))
                        .frame(maxWidth: .infinity)
                }
                .frame(height: 6)
                RoundedRectangle(cornerRadius: 1)
                    .fill(Color.primary)
                    .frame(width: 2, height: 12)
                    .offset(x: min(max(score / 100, 0), 1) * (width - 2))
            }
            .frame(height: 12)
        }
        .frame(height: 12)
        .accessibilityHidden(true)
    }
}

/// Issue #235: the chip's click-open detail popover — gauge + needle, the
/// plain-language sustainable-pace readout, then the numbers and the honest
/// exclusions. Issue #281 (Tim: "much cleaner, please"): the ten-line fact
/// wall became titled groups of label/value rows, and the three-band legend
/// paragraph moved onto the verdict bar's hover, leaving one sentence of
/// guidance for the band the deck is actually in.
/// Every string comes from `AvailabilityHealthPresentation` (Core, tested).
struct AvailabilityHealthPopoverView: View {
    let presentation: AvailabilityHealthPresentation

    /// The popover's real width — the number every #281 layout decision was
    /// measured against (Tim's width addendum: design to the narrow width,
    /// not to a wide preview).
    static let width: CGFloat = 300

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(presentation.title)
                .font(.system(size: 12, weight: .semibold))
            if let score = presentation.score {
                // Issue #281: the legend RELOCATES here — the bar is what
                // encodes the band, so its hover is where "what do the
                // colors mean" belongs. Spoken too, so VoiceOver keeps the
                // full legend it used to hear from the popover body.
                AvailabilityGaugeView(score: score)
                    .help(AvailabilityHealthPresentation.meaningParagraph)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(
                        "What the colors mean. "
                        + AvailabilityHealthPresentation.meaningParagraph
                    )
            }
            Text(presentation.readout)
                .font(.system(size: 11, weight: .medium))
                .fixedSize(horizontal: false, vertical: true)
            if let guidance = presentation.guidance {
                Text(guidance)
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            ForEach(presentation.sections, id: \.title) { section in
                HealthSectionView(section: section)
            }
            if let excluded = presentation.excludedLine {
                Text(excluded)
                    .font(.system(size: 10))
                    .foregroundStyle(severityColor(.warning))
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let unknownTiers = presentation.unknownTierLine {
                Text(unknownTiers)
                    .font(.system(size: 10))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Text(AvailabilityHealthPresentation.pointsFootnote)
                .font(.system(size: 9))
                .foregroundStyle(.tertiary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(12)
        .frame(width: Self.width, alignment: .leading)
    }
}

/// Issue #281: one titled group of the health detail — a small-caps header
/// above its rows, NOT a left gutter column. Measured decision, not taste:
/// the popover is 300 pt wide and 24 pt of that is padding, so a gutter wide
/// enough for "WEEK AHEAD" (~72 pt) plus the label column (~66 pt) would
/// leave the value column near 130 pt — and the relief row's numbers alone
/// need ~150 pt. The header costs one 12 pt line per group and gives the
/// values the full width back.
struct HealthSectionView: View {
    let section: HealthSection

    /// The label column, sized to the longest label the redesign can
    /// produce ("Current burn" / "Lowest point" at 11 pt ≈ 66 pt). Fixed
    /// rather than intrinsic so the value column's numbers line up down the
    /// WHOLE popover, not just within one group.
    static let labelWidth: CGFloat = 68

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(section.title.uppercased())
                .font(.system(size: 9, weight: .semibold))
                .tracking(0.6)
                .foregroundStyle(.tertiary)
            ForEach(section.rows, id: \.self) { row in
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(row.label)
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .frame(width: Self.labelWidth, alignment: .leading)
                    // The value column: numbers primary and monospaced so
                    // the eye can scan down them, right-aligned against the
                    // popover's edge for the same reason.
                    HStack(alignment: .firstTextBaseline, spacing: 4) {
                        Spacer(minLength: 0)
                        if let name = row.name, !name.isEmpty {
                            // The ONLY ellipsizable part of any row (Tim's
                            // width rule). It yields width first because
                            // the numbers beside it carry `layoutPriority`.
                            Text(name)
                                .font(.system(size: 11))
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                        Text(row.value)
                            .font(.system(size: 11))
                            .monospacedDigit()
                            // Never truncated (Tim's width rule: only the
                            // NAME may ellipsize, never the numbers): in
                            // the pathological case the value wraps to a
                            // second line rather than losing a digit or a
                            // unit — a one-line ellipsis here could eat
                            // exactly the numbers this redesign exists to
                            // surface (CodeRabbit, PR #294).
                            .fixedSize(horizontal: false, vertical: true)
                            .multilineTextAlignment(.trailing)
                            .layoutPriority(1)
                    }
                    .frame(maxWidth: .infinity, alignment: .trailing)
                }
            }
        }
        // Issue #65/#113 discipline, applied per GROUP: VoiceOver hears
        // "Now: Pool 380 of 12000 pts; Usable 160 pts · 1 of 6 subscriptions"
        // instead of a scatter of bare values.
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(section.accessibilityLabel)
    }
}

extension DeckPopoverModel {
    /// SwiftUI presentation binding over the model's single presented-
    /// warning slot, so which explanation is up stays unit-testable state
    /// rather than scattered view-local `@State`.
    func warningBinding(_ id: DeckWarningID) -> Binding<Bool> {
        Binding(
            get: { self.isWarningPresented(id) },
            set: { self.setWarningPresented(id, $0) }
        )
    }
}

// MARK: - Pieces

/// Issue #131 (Tim directive 2026-07-22): the deck's single checkmark —
/// "shown in menu bar". It marks exactly ONE account across the whole deck:
/// the one whose window currently feeds the menu bar percentage (pinned,
/// follow-active, or the lowest-across default, INCLUDING the #123 fallback
/// when a pin doesn't resolve). Same quiet glyph the old active marker used
/// — deliberately not a new visual language — but the meaning is the menu
/// bar source, never CLI-active state (that lives in Settings → Accounts).
struct MenuBarSourceCheckmark: View {
    /// Mode-honest hover copy from `MenuBarSourceResolver.checkmarkTooltip`.
    let tooltip: String

    var body: some View {
        Image(systemName: "checkmark.circle.fill")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(Color.accentColor)
            .help(tooltip)
            .accessibilityLabel("Shown in menu bar")
    }
}

/// Issue #784: the header's quiet "Remote pool" label, beside the wordmark —
/// remote role only, so a host deck is unchanged, and no row of its own
/// (deck space is sacred). Its own accessibility element, and a leaf: it
/// labels nothing but itself. The tooltip and the VoiceOver hint carry the
/// daemon's reason, which is also why the pool controls are absent here.
///
/// Issue #788: when the daemon reports the pool host's usage page, the label
/// opens it in the browser, with when the page last answered right after it.
/// Still one leaf element: the link's explicit label carries the freshness
/// its children show. On hover, a pointing hand and the faint halo of the
/// card's graph trigger. A deck too narrow for the freshness (single column)
/// drops it from view before the wordmark gives up any width; the tooltip
/// and the spoken label keep it.
struct RemotePoolHeaderLabel: View {
    let header: RemotePoolHeader?
    @State private var isHovered = false

    var body: some View {
        if let header {
            switch header {
            case .label:
                label
                    .help(ProxyRoleCopy.remoteReason)
                    .accessibilityLabel(ProxyRoleCopy.remotePoolAccessibilityLabel)
                    .accessibilityHint(ProxyRoleCopy.remoteReason)
            case .link(let page, let hub):
                // The footer freshness line's timeline: the age keeps moving
                // while the deck stays open, and the spoken label and tooltip
                // that repeat it move with it.
                TimelineView(.periodic(from: .now, by: 30)) { context in
                    let freshness = ProxyRoleCopy.hubFreshness(hub, now: context.date)
                    Button {
                        header.open(with: WorkspaceBrowserOpener())
                    } label: {
                        ViewThatFits(in: .horizontal) {
                            HStack(spacing: 4) {
                                label
                                if let freshness {
                                    Text(freshness)
                                        .font(.system(size: 10))
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                        .fixedSize()
                                }
                            }
                            label
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help(ProxyRoleCopy.remotePoolLinkTooltip(page: page, freshness: freshness))
                    .accessibilityLabel(ProxyRoleCopy.remotePoolLinkAccessibilityLabel(freshness: freshness))
                    .accessibilityHint(ProxyRoleCopy.opensUsagePageHint)
                }
                .background(
                    RoundedRectangle(cornerRadius: 4, style: .continuous)
                        .fill(Color.primary.opacity(isHovered ? 0.1 : 0))
                        .padding(.horizontal, -4)
                        .padding(.vertical, -2)
                )
                .onHover { inside in
                    guard inside != isHovered else { return }
                    isHovered = inside
                    if inside { NSCursor.pointingHand.push() } else { NSCursor.pop() }
                }
                // Keeps the cursor stack balanced if the link goes away
                // under the pointer.
                .onDisappear {
                    if isHovered {
                        isHovered = false
                        NSCursor.pop()
                    }
                }
            }
        }
    }

    private var label: some View {
        Text(ProxyRoleCopy.remotePoolLabel)
            .font(.system(size: 10, weight: .medium))
            .foregroundStyle(.secondary)
            .lineLimit(1)
            .fixedSize()
    }
}

/// CLIProxyAPI routing weight beside the account title: a small branch
/// glyph + digit at the tier scale, secondary throughout — ambient context
/// (which accounts the proxy currently favors), never a headline. The
/// tooltip explains the number; the glyph is routing, not health, so it
/// never uses severity color. Weight 0 renders too: "the proxy has parked
/// this account" is exactly the fact worth seeing.
struct ProxyWeightBadge: View {
    let presentation: DeckAccountRow.ProxyWeightPresentation

    private var tooltip: String {
        // Issue #279: the pool has this machine but not this account — the
        // quiet fact, stated; the join affordance lives in Settings.
        if presentation.absentFromPool {
            return ProxyPool.notInPoolTooltip
        }
        return "Proxy routing weight \(presentation.weight) — "
            + "rebalanced every few minutes from remaining quota"
    }

    var body: some View {
        HStack(spacing: 2) {
            Image(systemName: "arrow.triangle.branch")
                .font(.system(size: 8.5))
            // Issue #279: the absent state is glyph-only — a number would
            // claim a routing weight that doesn't exist.
            if !presentation.absentFromPool {
                Text("\(presentation.weight)")
                    .font(DeckType.tier)
                    .monospacedDigit()
            }
        }
        .foregroundStyle(presentation.absentFromPool ? AnyShapeStyle(.tertiary) : AnyShapeStyle(.secondary))
        .help(tooltip)
        .accessibilityLabel(
            presentation.absentFromPool
                ? ProxyPool.notInPoolTooltip
                : "Proxy routing weight \(presentation.weight)"
        )
    }
}

/// Active marker (spec amendment 2026-07-19; re-scoped by issue #131): a
/// small checkmark glyph beside the account title replaces the ACTIVE pill.
/// Since #131 this activation marker renders ONLY in Settings → Accounts —
/// deck cards carry the menu-bar-source checkmark instead.
struct ActiveCheckmark: View {
    var body: some View {
        Image(systemName: "checkmark.circle.fill")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(Color.accentColor)
            // Issue #61: state the solid/amber distinction on hover —
            // solid means active AND in effect (the amber marker's tooltip
            // carries the "selected but not in effect" side).
            .help("Active and in effect — new sessions use this subscription")
            .accessibilityLabel("Active")
    }
}

/// Issue #55: honest active marker. Full checkmark only when the provider's
/// activation is physically effective (or the daemon didn't report
/// activation — older daemon, no false warnings); otherwise a hollow,
/// warning-tinted mark whose tooltip carries the honest caption.
/// Issue #131: Settings → Accounts only — deck cards no longer render it.
struct ActiveMarkerView: View {
    let indicator: ActiveIndicator

    var body: some View {
        switch indicator {
        case .checkmark:
            ActiveCheckmark()
        case .pending(let caption):
            Image(systemName: "checkmark.circle")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(severityColor(.warning))
                .help(caption)
                .accessibilityLabel("Marked active, pending — \(caption)")
        }
    }
}

/// Issue #65: duplicate-token marker — the daemon's usage-fingerprint check
/// flagged this account as sharing a login with another profile. Same
/// hollow-marker treatment as the pending active marker (#55/#62): hollow
/// warning-tinted glyph, tooltip with the honest caption, VoiceOver carries
/// the state. Renders on every flagged row — deck popover and Settings →
/// Accounts alike — because the problem is per-account, not per-selection.
/// Issue #113: the marker is now a click target — tooltips never appeared
/// inside the MenuBarExtra window, so clicking opens an anchored
/// explanation popover (marker caption + the banner's [Why?] detail, both
/// verbatim). Deck rows pass a model-backed presentation binding (testable,
/// one explanation at a time); Settings → Accounts uses local state. The
/// `.help` tooltip stays as progressive enhancement and the VoiceOver label
/// is unchanged.
struct DuplicateTokenMarkerView: View {
    /// Model-backed presentation when provided (deck popover); local state
    /// otherwise (Settings roster, where the marker is self-contained).
    var isExplaining: Binding<Bool>?
    /// Issue #152: the explanation this marker's popover shows. Call sites
    /// that can name the account pass `.duplicateToken(reloginLabel:provider:)`
    /// so the popover says WHICH profile the action re-logs; the default
    /// keeps the label-free #65/#113 copy.
    var explanation: DeckWarningExplanation = .duplicateToken()
    /// Issue #152 (Tim: "I need something clickable to fix the issue"):
    /// when set, the explanation popover carries a "Re-log in…" primary
    /// action — the same one-click anatomy as #118's sign-in path. The
    /// action only launches the provider's own login flow for this profile;
    /// nothing automatic, running sessions never touched.
    var onRelogin: (() -> Void)?
    @State private var localExplaining = false

    private var explaining: Binding<Bool> { isExplaining ?? $localExplaining }

    var body: some View {
        Image(systemName: "exclamationmark.circle")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(severityColor(.warning))
            // The glyph alone is a ~11 pt target; pad the hit area so
            // clicks land. 15 pt matches the title row's text height,
            // so the row's vertical rhythm is unchanged.
            .frame(width: 15, height: 15)
            .contentShape(Rectangle())
            // CodeRabbit on #113: NOT a Button — in the deck this marker
            // sits inside the row's expand/collapse Button, and nested
            // SwiftUI Buttons are an unsupported pattern (the parent can
            // swallow or misroute the click). A tap gesture on the deepest
            // view takes precedence over the enclosing plain-style button
            // for exactly this hit area, which is the supported shape of
            // "clickable region inside a clickable row".
            .onTapGesture { explaining.wrappedValue.toggle() }
            .help(DuplicateTokenMarker.caption)
            .accessibilityLabel(DuplicateTokenMarker.accessibilityLabel)
            // VoiceOver can invoke the explanation wherever the marker is
            // its own element (Settings roster); in the deck the row button
            // carries an equivalent named action (its explicit label
            // suppresses this child element).
            .accessibilityAction { explaining.wrappedValue.toggle() }
            .popover(isPresented: explaining, arrowEdge: .bottom) {
                if let onRelogin {
                    SignInExplanationView(
                        explanation: explanation,
                        actionTitle: "Re-log in…",
                        actionHelp: "Opens Settings → Subscriptions and launches "
                            + "the provider's own login for this profile",
                        actionAccessibilityLabel: "Re-log in this profile",
                        onSignInAgain: onRelogin
                    )
                } else {
                    WarningExplanationView(explanation: explanation)
                }
            }
    }
}

/// Issue #542 — the deck card's proxy-credential indicator. Two live
/// incidents made the case: a repair running with nothing naming its account
/// (2026-08-19), and a credential the proxy killed before any request could
/// fail, which left the card reading "100% left · ⑂ 0" with no reason
/// (2026-09-17). The `key.slash` glyph is the one the Settings row already
/// uses, and the verdict behind it is the SAME presentation both other
/// surfaces read.
///
/// Built on the `DuplicateTokenMarkerView` idiom, including its hard-won
/// rule: NOT a Button. The marker sits inside the card's expand/collapse
/// Button, and nested SwiftUI Buttons are unsupported — a tap gesture on the
/// deepest view is the supported shape of "clickable region inside a
/// clickable row".
struct ProxyCredentialMarkerView: View {
    let account: DeckAccount
    let presentation: ProxyReloginRowPresentation
    var isExplaining: Binding<Bool>
    let onFix: () -> Void

    /// Whether the repair is armed. The popover offers its one button on
    /// exactly this condition — the Settings row's gate, so neither surface
    /// can show a fix the other hides (#515/#516).
    private var isArmed: Bool {
        guard case .action(let prominent) = presentation.display else { return false }
        return prominent
    }

    var body: some View {
        marker
            // The glyph alone is a ~10 pt target; pad the hit area so clicks
            // land. 15 pt matches the title row's text height, so the row's
            // vertical rhythm is unchanged — the card must not grow.
            .frame(width: 15, height: 15)
            .contentShape(Rectangle())
            .onTapGesture { isExplaining.wrappedValue.toggle() }
            .help(presentation.credentialText ?? ProxyRelogin.indicatorLead(for: account))
            .accessibilityLabel(ProxyRelogin.indicatorAccessibilityLabel(
                for: account,
                presentation: presentation
            ))
            .accessibilityAction { isExplaining.wrappedValue.toggle() }
            .popover(isPresented: isExplaining, arrowEdge: .bottom) {
                let explanation = DeckWarningExplanation.proxyCredential(
                    for: account,
                    presentation: presentation
                )
                if isArmed {
                    SignInExplanationView(
                        explanation: explanation,
                        actionTitle: ProxyRelogin.actionTitle,
                        actionHelp: ProxyRelogin.confirmation(label: account.label),
                        actionAccessibilityLabel: "Fix the proxy sign-in for \(account.label)",
                        onSignInAgain: onFix
                    )
                } else {
                    // Nothing to arm — a repair already running, a settled
                    // outcome, or one the proxy says it cannot start. The
                    // explanation body already carries that sentence, so the
                    // popover explains instead of offering a dead control.
                    WarningExplanationView(explanation: explanation)
                }
            }
    }

    @ViewBuilder
    private var marker: some View {
        if presentation.display.isRunning {
            // A sign-in is in flight for this member: the slot shows that it
            // is working, and the running sentence (which names the account
            // and provider since #542) stays in the popover.
            ProgressView()
                .controlSize(.mini)
                .scaleEffect(0.6)
        } else {
            Image(systemName: "key.slash")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(severityColor(.warning))
        }
    }
}

/// Usage bar: fills with **usage**, colored by remaining severity —
/// blue healthy, gold low, red critical (locked spec decision).
/// The empty track uses `Color.primary` at low opacity (issue #25) so a
/// 0%/unknown bar still reads as a meter: it resolves to a light gray in
/// light mode and a near-white gray in dark mode, unlike the system fill
/// colors which were nearly invisible on the popover background.
struct UsageBarView: View {
    let window: DeckWindow?

    var body: some View {
        GeometryReader { proxy in
            ZStack(alignment: .leading) {
                Capsule()
                    .fill(Color.primary.opacity(0.16))
                if let window {
                    Capsule()
                        .fill(window.isSpend ? Color.secondary.opacity(0.5) : severityColor(window.severity))
                        .frame(width: max(proxy.size.width * window.usedFraction, window.usedFraction > 0 ? 3 : 0))
                }
            }
        }
        .frame(height: 4)
    }
}

/// Number color for a window: spend is always muted (issue #28 — no
/// severity color on the tertiary spend row), everything else follows the
/// locked severity palette.
func valueColor(for window: DeckWindow) -> Color {
    window.isSpend ? .secondary : severityColor(window.severity)
}

/// Bar/number colors per the locked decision: blue healthy, yellow-gold
/// below warning, red at critical.
func severityColor(_ severity: UsageSeverity) -> Color {
    switch severity {
    case .healthy: return .blue
    case .warning: return Color(red: 0.85, green: 0.63, blue: 0.13)
    case .critical: return .red
    case .unknown: return .secondary
    }
}
