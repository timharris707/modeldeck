import Foundation

// Issue #788: a Mac can show the usage page of another computer. The daemon
// reads the page and reports it as `/api/state.proxy.hub`; the app never
// fetches it. With one set, the deck header links to it, and subscriptions
// with no sign-in on this Mac are quiet.

/// Opens a page in the browser. A seam, so tests never open one.
public protocol BrowserOpening: Sendable {
    func open(_ url: URL)
}

/// The words for the usage page, and which addresses the deck may open.
public enum UsagePage {
    public static let label = "Usage page"
    public static let reason = "This Mac shows the usage page of another computer."
    /// The link's spoken hint: what the click does.
    public static let openHint = "Opens the usage page"

    public static let notAnswering = "not answering"
    /// The page answered, but its own read of its computer failed.
    public static let noFreshData = "no fresh data"

    /// The page as a URL the deck may open: http or https, with a host.
    /// Anything else (javascript:, file:, ftp:, …) is never opened.
    public static func url(_ raw: String) -> URL? {
        guard let url = URL(string: raw),
              let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              url.host?.isEmpty == false
        else { return nil }
        return url
    }

    /// What the header says about the page, relative to `now`. "not
    /// answering" only when the daemon's latest finished read failed: an
    /// old answer alone (after sleep, or a daemon restart) blames nothing
    /// and shows its age in the deck's own words, however old. "no fresh
    /// data" when the page answered but its own read failed. Nil before any
    /// answer or failure, so a read still in flight says nothing. A timestamp
    /// the deck cannot read counts as missing.
    public static func freshness(_ hub: DeckProxyHub, now: Date) -> String? {
        let answered = DeckDateParsing.date(from: hub.lastAnsweredAt)
        if let failed = DeckDateParsing.date(from: hub.lastFailedAt), answered.map({ failed > $0 }) ?? true {
            return notAnswering
        }
        guard let answered else { return nil }
        if hub.lastReadOk == false { return noFreshData }
        return "answered \(DeckFreshness.ageText(observedAt: answered, now: now))"
    }

    /// The link's spoken label: the visible words, in order. The link's
    /// explicit label replaces its children's, so the freshness must be in
    /// it (#65/#113/#272); where the click goes is the hint.
    public static func accessibilityLabel(freshness: String?) -> String {
        ([label] + [freshness].compactMap { $0 }).joined(separator: ", ")
    }

    /// The link's tooltip: what the page is, where the click goes, and the
    /// freshness, which the single-column deck has no room to show.
    public static func tooltip(page: URL, freshness: String?) -> String {
        var lines = [reason, "Click to open it: \(page.absoluteString)"]
        if let freshness { lines.append(freshness.prefix(1).uppercased() + freshness.dropFirst() + ".") }
        return lines.joined(separator: "\n")
    }
}

/// What the deck header shows beside the wordmark on a Mac that shows another
/// computer's usage page. Nil without a page the deck may open.
public struct UsagePageLink: Equatable, Sendable {
    public let page: URL
    public let hub: DeckProxyHub

    public init?(hub: DeckProxyHub?) {
        guard let hub, let page = UsagePage.url(hub.url) else { return nil }
        self.page = page
        self.hub = hub
    }

    /// The click: opens the page in the browser.
    public func open(with browser: any BrowserOpening) { browser.open(page) }
}
