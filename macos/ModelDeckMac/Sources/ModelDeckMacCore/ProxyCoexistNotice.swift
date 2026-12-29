import Foundation

// Issue #445 — Tim's field ruling on the installed 1.0.0 (2026-08-15):
// "I don't want a message they're nagging all the time. I don't want it to
// use a whole row either. […] Even an icon that would make that whole row
// visible wouldn't be okay with me."
//
// The state this describes (a proxy the user runs themselves, by their own
// recorded `coexist` choice, is on the proxy port) used to render a full-width
// caption in the deck's header info space. It may no longer cost a deck row at
// all: no dedicated row, no recurring banner, no row-creating icon.
//
// This AMENDS #401's coexistence-visibility surface, not its principle.
// "Never silent coexistence" still holds, through two surfaces that cost
// nothing: Settings → General → Managed proxy carries the full sentence
// (`ManagedProxyOnboardingCopy.settingsLines`), and the deck's ALREADY
// ALWAYS-RENDERED header chrome carries a subtle glyph whose tooltip states
// the whole thing.
//
// The decision lives here, pure, so the "renders no row" half is a unit test
// rather than a screenshot (house style: StatuslineCaptureControl).

/// Where — if anywhere — the external-proxy coexistence state shows on the
/// deck.
public enum ProxyCoexistNotice {
    public enum Display: Equatable, Sendable {
        /// Nothing on the deck.
        case silent
        /// A glyph in the header's existing control cluster. Costs no row:
        /// the header renders on every deck open regardless.
        case headerGlyph(tooltip: String)
    }

    /// The one glyph. Deliberately the same `info.circle` the retired caption
    /// carried, at header-control size and secondary weight.
    public static let glyphSystemImage = "info.circle"

    public static let glyphAccessibilityLabel = "External proxy, not managed by ModelDeck"

    /// The sentence the retired row used to state, kept as the tooltip's
    /// first line so nothing was lost in the move.
    public static let headline = "External proxy detected, not managed by ModelDeck"

    /// Where the full story lives now, named in the tooltip so the state is
    /// followable rather than merely visible.
    public static let settingsPointer = "Settings → General → Managed proxy explains what this changes."

    /// The deck's whole external-proxy display decision.
    ///
    /// - `phase`: only `.externalInstanceDetected` is this notice's.
    /// - `choice`: only `coexist`, the user's own decision. Under a managed
    ///   choice the proxy on the port is a leftover ModelDeck copy, which
    ///   Settings explains; without a choice ModelDeck says nothing about a
    ///   proxy at all (decision 0047).
    public static func display(
        phase: ManagedProxyModel.Phase,
        choice: ManagedProxyOnboardingChoice?
    ) -> Display {
        guard phase == .externalInstanceDetected, choice == .coexist else { return .silent }
        return .headerGlyph(tooltip: "\(headline). \(ManagedProxyOnboardingCopy.coexistReason) \(settingsPointer)")
    }
}
