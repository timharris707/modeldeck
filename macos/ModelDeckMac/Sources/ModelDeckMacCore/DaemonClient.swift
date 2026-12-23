import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Where the local daemon lives. Localhost only, by design — the app is a
/// pure client of the Node daemon's loopback API.
public struct DaemonConfiguration: Equatable, Sendable {
    public static let defaultPort = 3867 // src/paths.mjs MODELDECK_PORT default

    public var host: String
    public var port: Int

    public init(host: String = "127.0.0.1", port: Int = DaemonConfiguration.defaultPort) {
        self.host = host
        self.port = port
    }

    /// Resolve the port the same way the daemon does: `MODELDECK_PORT` from
    /// the environment, else a user default, else 3867. Host is never
    /// configurable — 127.0.0.1 always.
    public static func resolved(
        environment: [String: String] = ProcessInfo.processInfo.environment,
        defaults: UserDefaults = .standard
    ) -> DaemonConfiguration {
        if let raw = environment["MODELDECK_PORT"], let port = Int(raw), (1...65535).contains(port) {
            return DaemonConfiguration(port: port)
        }
        let stored = defaults.integer(forKey: "modeldeck.daemon.port")
        if (1...65535).contains(stored) {
            return DaemonConfiguration(port: stored)
        }
        return DaemonConfiguration()
    }

    public var baseURL: URL {
        URL(string: "http://\(host):\(port)")!
    }
}

/// Minimal transport seam so tests can stub HTTP without a live daemon.
public protocol HTTPDataTransport: Sendable {
    func data(for request: URLRequest) async throws -> (Data, URLResponse)
}

extension URLSession: HTTPDataTransport {}

public enum DaemonClientError: Error, Equatable, Sendable {
    case invalidResponse
    case httpStatus(Int)
    /// A non-2xx response whose body carried the daemon's `{"error": …}` shape.
    case daemonError(message: String, status: Int)
    /// A non-2xx response whose body carried BOTH `error` and a
    /// machine-readable `code` (issue #55: the activation clobber-guard
    /// refusal ships `code: "active-link-blocked"` so the UI can render the
    /// daemon's guidance prominently rather than as a generic failure).
    case daemonCodedError(message: String, code: String, status: Int, profile: ExistingProfileSummary? = nil)
}

public extension DaemonClientError {
    /// The activation clobber-guard's machine-readable refusal code.
    static let activeLinkBlockedCode = "active-link-blocked"
}

extension DaemonClientError: LocalizedError {
    public var errorDescription: String? {
        switch self {
        case .invalidResponse:
            return "The daemon returned an unreadable response."
        case .httpStatus(let code):
            return "The daemon returned HTTP \(code)."
        case .daemonError(let message, _):
            return message
        case .daemonCodedError(let message, _, _, _):
            return message
        }
    }
}

/// `GET /api/session` — the daemon's mutation token. Held in memory only and
/// echoed back on POSTs (header + cookie); never persisted by the app. The
/// durable copy lives in the daemon's own Keychain entry (src/token.mjs).
public struct DaemonSession: Codable, Equatable, Sendable {
    public var token: String

    public init(token: String) {
        self.token = token
    }
}

/// The daemon's activate response (issue #93): the post-switch account plus
/// the additive `warnings` array PR #92 introduced — e.g. "2 running Claude
/// sessions may lose session storage if launched without ModelDeck's pinned
/// environment". Informational only: by the time warnings arrive the switch
/// has already happened. Absent on pre-#92 daemons, so decoding treats a
/// missing field as "no warnings" — an old daemon must never break or
/// invent notices.
public struct AccountActivation: Equatable, Sendable {
    public var account: DeckAccount
    public var warnings: [String]

    public init(account: DeckAccount, warnings: [String] = []) {
        self.account = account
        self.warnings = warnings
    }
}

/// The daemon's adopt-legacy-home response (issue #586): the post-adoption
/// account, informational warnings, and where the original `~/.claude` was
/// preserved. `backupPath` decodes tolerantly for older daemons.
public struct LegacyHomeAdoption: Equatable, Sendable {
    public var account: DeckAccount
    public var warnings: [String]
    public var backupPath: String?

    public init(account: DeckAccount, warnings: [String] = [], backupPath: String? = nil) {
        self.account = account
        self.warnings = warnings
        self.backupPath = backupPath
    }
}

/// Seam for the popover's Activate action; `DaemonClient` conforms and
/// tests stub it.
public protocol AccountActivating: Sendable {
    /// Switch the account's provider to use it for **new sessions only**
    /// (the daemon guarantees running sessions are untouched). Returns the
    /// daemon's post-switch view of the account plus any informational
    /// warnings it attached (issue #93).
    func activateAccount(id: String) async throws -> AccountActivation
}

/// Small typed HTTP client for the local ModelDeck daemon. GET-only in
/// Phase 3 — reading cached daemon state never triggers provider polling.
public struct DaemonClient: Sendable {
    public let configuration: DaemonConfiguration
    private let transport: any HTTPDataTransport

    public init(
        configuration: DaemonConfiguration = .resolved(),
        transport: any HTTPDataTransport = URLSession.shared
    ) {
        self.configuration = configuration
        self.transport = transport
    }

    /// `GET /api/health`
    public func health() async throws -> DaemonHealth {
        try await get("/api/health")
    }

    /// Issue #678: `GET /api/health` under an explicit request timeout, for
    /// the post-update restart poll (1 s). The default `health()` keeps the
    /// 5 s the #660 busy/down distinction depends on.
    public func health(timeout: TimeInterval) async throws -> DaemonHealth {
        try await get("/api/health", timeout: timeout)
    }

    /// Issue #660: the data reads get room for a daemon that is alive but
    /// slow (state reads of 4–36 s were measured live, #658); `/api/health`
    /// keeps the short default so "slow" and "down" stay distinguishable.
    static let dataReadTimeout: TimeInterval = 60

    /// `GET /api/state` — accounts + latest usage snapshots.
    public func state() async throws -> DeckState {
        try await get("/api/state", timeout: Self.dataReadTimeout)
    }

    /// `GET /api/capacity/worst` — the daemon's own worst-remaining
    /// evaluation (issue #45: primary source for the menu bar icon).
    public func worstCapacity() async throws -> CapacityWorstReport {
        try await get("/api/capacity/worst", timeout: Self.dataReadTimeout)
    }

    /// `GET /api/usage/exhaustion-forecast` — the daemon's reset-aware
    /// time-to-dry estimate per account plus the pool's worst case (issue
    /// #497). Decision 0034: this endpoint is the app's ONLY source of a dry
    /// time; nothing here inspects live harness state.
    public func exhaustionForecast() async throws -> ExhaustionForecast {
        try await get("/api/usage/exhaustion-forecast", timeout: Self.dataReadTimeout)
    }

    /// `GET /api/usage/history` — one window's stored readings, an hour per
    /// row, for issue #771's weekly graph. A plain read like `/api/state`, so
    /// no session token. Values are percent-encoded by hand for the reason
    /// `grokCandidateURL` gives: a literal `+` reaches the daemon's
    /// `URLSearchParams` as a space.
    public func usageHistory(
        accountID: String,
        scope: String,
        since: Date,
        until: Date
    ) async throws -> [UsageHistoryBucket] {
        struct Envelope: Decodable { var rows: [UsageHistoryBucket]? }
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "+&=?#")
        let timestamp = ISO8601DateFormatter()
        let query = [
            ("accountId", accountID),
            ("scope", scope),
            ("since", timestamp.string(from: since)),
            ("until", timestamp.string(from: until)),
            ("bucket", "hour"),
        ]
        guard var components = URLComponents(
            url: configuration.baseURL.appendingPathComponent("/api/usage/history"),
            resolvingAgainstBaseURL: false
        ) else { throw DaemonClientError.invalidResponse }
        components.percentEncodedQuery = query
            .map { "\($0)=\($1.addingPercentEncoding(withAllowedCharacters: allowed) ?? "")" }
            .joined(separator: "&")
        guard let url = components.url else { throw DaemonClientError.invalidResponse }
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.timeoutInterval = Self.dataReadTimeout
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let envelope: Envelope = try await send(request)
        return envelope.rows ?? []
    }

    /// `GET /api/session` — fetches the daemon's mutation token. The server
    /// requires the same token as BOTH the `x-modeldeck-token` header and the
    /// `modeldeck_session` cookie on every non-GET request (`mutationAllowed`
    /// in src/server.mjs), so POST calls fetch this first and echo it back
    /// both ways. The token is never stored anywhere by the app.
    public func session() async throws -> DaemonSession {
        try await get("/api/session")
    }

    /// `POST /api/managed-proxy/report` — app-owned lifecycle facts for the
    /// daemon's additive in-memory state (#432). Uses the ordinary mutation
    /// token header + cookie; the lifecycle calls this from its serialized
    /// fire-and-forget dispatcher.
    public func reportManagedProxy(_ report: ManagedProxyAppReport) async throws {
        struct Ack: Decodable {}
        var request = try await authorizedRequest(
            method: "POST",
            pathComponents: ["api", "managed-proxy", "report"]
        )
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(report)
        let _: Ack = try await send(request)
    }

    /// `POST /api/client-keys/report` — the hash→profile mapping for every
    /// key-enabled Claude profile (#520, design §2.1). Full-state and
    /// idempotent: the daemon applies it in one transaction as a complete
    /// replacement and rejects a report older than the last generation it
    /// applied, so replay can never resurrect a rotated key. No raw key is in
    /// this body — SHA-256 hashes only.
    @discardableResult
    public func reportClientKeys(_ report: ClientKeyReport) async throws -> ClientKeyReportAck {
        struct Envelope: Decodable {
            struct Applied: Decodable {
                var applied: Bool?
                var generation: Int?
            }
            var clientKeys: Applied?

            enum CodingKeys: String, CodingKey { case clientKeys }
        }
        var request = try await authorizedRequest(
            method: "POST",
            pathComponents: ["api", "client-keys", "report"]
        )
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(report)
        let envelope: Envelope = try await send(request)
        // Tolerant per DaemonModels' leniency contract: an older daemon that
        // answers `{}` is read as "applied at the generation we sent", which
        // is the pre-#520 behaviour of a daemon with no generation to hold.
        return ClientKeyReportAck(
            applied: envelope.clientKeys?.applied ?? true,
            generation: envelope.clientKeys?.generation ?? report.generation
        )
    }

    /// `POST /api/accounts/:id/client-key-helper` — the daemon half of the
    /// legacy→per-profile migration (#522): it repoints `settings.json` and
    /// the pinned shell env at this profile's own Keychain item. The daemon
    /// refuses unless `configWriteVerified` says the consented `api-keys`
    /// append (#521) already landed, because a helper pointing at a key the
    /// proxy's list does not carry would 401 every request. No key material
    /// crosses this call — only the fact that the config write succeeded.
    @discardableResult
    public func wireClientKeyHelper(
        accountID: String,
        configWriteVerified: Bool
    ) async throws -> ClientKeyHelperWiring {
        struct Envelope: Decodable { var clientKeyHelper: ClientKeyHelperWiring }
        struct Body: Encodable { var configWriteVerified: Bool }
        var request = try await authorizedRequest(
            method: "POST",
            pathComponents: ["api", "accounts", accountID, "client-key-helper"]
        )
        // The write queues on the daemon's GLOBAL Claude activation lock,
        // which another account's renewal can hold for up to 60s, then adds a
        // Keychain presence probe (its own 5s budget) and two file writes.
        // Same budget as setProxyRouting: with the 5s default the client
        // abandons a migration the daemon still completes, and the app's
        // wiring state disagrees with the daemon's record.
        //
        // A client-side timeout is not a verdict either way. The migration is
        // resumable and its state is authoritative daemon-side, so callers
        // reconcile with `clientKeyHelperWiring(accountID:)` rather than
        // treating the throw as "it failed" — a re-run of a genuinely
        // finished migration reports state without rewriting anything.
        request.timeoutInterval = 120
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(Body(configWriteVerified: configWriteVerified))
        let envelope: Envelope = try await send(request)
        return envelope.clientKeyHelper
    }

    /// `POST /api/codex-profiles/migrate` — run the deferred Codex profile
    /// move now (issue #677). No body; the daemon answers with exactly one of
    /// `moved`, `deferred` (plus the holders it found) or `not-needed`. Same
    /// mutation token header + cookie as every other POST.
    ///
    /// The move copies profile trees and rewrites account references, so it
    /// gets the long read budget rather than the 5 s default. A client-side
    /// timeout is not a verdict: the daemon finishes (or defers) on its own
    /// and the next `/api/state` read carries the answer.
    public func migrateCodexProfiles() async throws -> CodexProfilesMigrationOutcome {
        struct Envelope: Decodable {
            var status: String
            var holders: [String]?
        }
        var request = try await authorizedRequest(
            method: "POST",
            pathComponents: ["api", "codex-profiles", "migrate"]
        )
        request.timeoutInterval = Self.dataReadTimeout
        let envelope: Envelope = try await send(request)
        switch envelope.status {
        case "moved": return .moved
        case "deferred": return .deferred(holders: envelope.holders ?? [])
        case "not-needed": return .notNeeded
        default:
            // A status this build cannot act on is not a success. Surfacing
            // it keeps the line up rather than quietly claiming the move ran.
            throw DaemonClientError.daemonError(
                message: "The daemon answered with an unknown migration status.",
                status: 200
            )
        }
    }

    /// `GET /api/accounts/:id/client-key-helper` — read-only wiring state,
    /// including a migration that stopped between its two files.
    public func clientKeyHelperWiring(accountID: String) async throws -> ClientKeyHelperWiring {
        struct Envelope: Decodable { var clientKeyHelper: ClientKeyHelperWiring }
        let request = try await authorizedRequest(
            method: "GET",
            pathComponents: ["api", "accounts", accountID, "client-key-helper"]
        )
        let envelope: Envelope = try await send(request)
        return envelope.clientKeyHelper
    }

    /// `POST /api/accounts/:id/activate` — switch the account's provider to
    /// it for new sessions only. Acquires a fresh session token per call so a
    /// daemon restart (which rotates ephemeral tokens) never strands us with
    /// a stale credential. The `warnings` field (issue #93 / PR #92) is
    /// decoded tolerantly: optional, so a pre-#92 daemon's response — no
    /// such key — decodes to an empty list rather than failing.
    public func activateAccount(id: String) async throws -> AccountActivation {
        struct Envelope: Decodable {
            var account: DeckAccount
            var warnings: [String]?
        }
        let request = try await authorizedRequest(
            method: "POST",
            pathComponents: ["api", "accounts", id, "activate"]
        )
        let envelope: Envelope = try await send(request)
        return AccountActivation(account: envelope.account, warnings: envelope.warnings ?? [])
    }

    /// `POST /api/accounts/:id/adopt-legacy-home` — issue #586: resolve the
    /// first-run `active-link-blocked` dead end. Mode "adopt" copies the
    /// legacy real `~/.claude` into this account's profile home so the
    /// existing sign-in and settings carry over; mode "fresh" only moves it
    /// aside. Both preserve the original as a timestamped backup (never
    /// deleted) and finish with the activation flip.
    public func adoptLegacyHome(accountID: String, startFresh: Bool) async throws -> LegacyHomeAdoption {
        struct Envelope: Decodable {
            var account: DeckAccount
            var warnings: [String]?
            var backupPath: String?
        }
        struct Body: Encodable { var mode: String }
        var request = try await authorizedRequest(
            method: "POST",
            pathComponents: ["api", "accounts", accountID, "adopt-legacy-home"]
        )
        // Copying a large legacy home can run long. Repo convention (proxy
        // join at 330s, updateTool at 620s): the transport outlives the
        // daemon's own operation budget (6 min for Claude account work) so
        // the honest daemon answer arrives instead of a client-side timeout
        // on a mutation that then completed anyway (review #590).
        request.timeoutInterval = 390
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(Body(mode: startFresh ? "fresh" : "adopt"))
        let envelope: Envelope = try await send(request)
        return LegacyHomeAdoption(
            account: envelope.account,
            warnings: envelope.warnings ?? [],
            backupPath: envelope.backupPath
        )
    }

    // MARK: - Settings (issue #7)

    /// `GET /api/settings` — the daemon's full settings document with typed
    /// defaults filled in server-side.
    public func settings() async throws -> DaemonSettings {
        try await get("/api/settings")
    }

    /// `PUT /api/settings` — token-gated partial update. The daemon validates
    /// each key, merges with the stored document, and returns the merged
    /// result, which becomes the client's authoritative copy.
    public func saveSettings(_ patch: DaemonSettingsPatch) async throws -> DaemonSettings {
        var request = try await authorizedRequest(
            method: "PUT",
            pathComponents: ["api", "settings"]
        )
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(patch)
        return try await send(request)
    }

    // MARK: - CLI tools (issue #7)

    /// `GET /api/tools` — cached CLI probe (installed/latest/auth state).
    /// `refresh: true` adds `?refresh=1`, which the daemon gates behind the
    /// mutation token (it forces process spawns + a registry fetch), so that
    /// variant runs through the same token+cookie flow as mutations.
    public func tools(refresh: Bool = false) async throws -> ToolsProbeResponse {
        guard refresh else { return try await get("/api/tools") }
        var request = try await authorizedRequest(
            method: "GET",
            pathComponents: ["api", "tools"],
            queryItems: [URLQueryItem(name: "refresh", value: "1")]
        )
        // The forced probe spawns CLI processes and hits the npm registry;
        // give it more room than the instant cached reads.
        request.timeoutInterval = 30
        return try await send(request)
    }

    // MARK: - CLI updates (issue #32)

    /// `POST /api/tools/{claude|codex}/update` — runs the CLI's own updater
    /// via the daemon (token-gated like every mutation; concurrent calls
    /// coalesce server-side). The daemon answers with the outcome shape on
    /// both success (200) and updater failure (500, `ok: false`), so both
    /// decode to a `ToolUpdateResult`; a 409 ("install method can't be
    /// auto-updated") or a missing endpoint (older daemon) surfaces as the
    /// standard daemon error.
    public func updateTool(_ tool: String) async throws -> ToolUpdateResult {
        var request = try await authorizedRequest(
            method: "POST",
            pathComponents: ["api", "tools", tool, "update"]
        )
        // npm/Homebrew updates can legitimately take minutes (the daemon's
        // own updater timeout is 10 minutes).
        request.timeoutInterval = 620
        let (data, response) = try await transport.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw DaemonClientError.invalidResponse
        }
        if let outcome = try? JSONDecoder().decode(ToolUpdateResult.self, from: data),
           (200..<300).contains(http.statusCode) || http.statusCode == 500 {
            return outcome
        }
        if let body = try? JSONDecoder().decode(DaemonErrorBody.self, from: data) {
            throw body.clientError(status: http.statusCode)
        }
        if (200..<300).contains(http.statusCode) {
            throw DaemonClientError.invalidResponse
        }
        throw DaemonClientError.httpStatus(http.statusCode)
    }

    // MARK: - Statusline capture opt-in (issue #174)

    /// `POST /api/accounts/:id/statusline/{install|uninstall}` — writes or
    /// reverts ModelDeck's statusline tee in the profile's OWN settings.json
    /// (the daemon chains any existing user statusline on install and
    /// restores the original — byte-for-byte where feasible — on uninstall).
    public func setClaudeStatuslineCapture(accountID: String, enabled: Bool) async throws -> ClaudeStatuslineOptIn {
        struct Envelope: Decodable { var statusline: ClaudeStatuslineOptIn }
        let request = try await authorizedRequest(
            method: "POST",
            pathComponents: ["api", "accounts", accountID, "statusline", enabled ? "install" : "uninstall"]
        )
        let envelope: Envelope = try await send(request)
        return envelope.statusline
    }

    // MARK: - Idle-account renewal (issue #176)

    /// `POST /api/accounts/:id/renew` — asks the daemon to run its guarded
    /// renewal op for an expired-idle Claude account (process guard →
    /// activation flip → one trivial CLI invocation → activation restored →
    /// verification). Every DECIDED outcome — including calm refusals like
    /// "busy" — answers 200 with the outcome body; 409 means a renewal is
    /// already in flight and surfaces as the standard daemon error.
    public func renewAccount(id: String) async throws -> AccountRenewal {
        struct Envelope: Decodable { var renew: AccountRenewal }
        var request = try await authorizedRequest(
            method: "POST",
            pathComponents: ["api", "accounts", id, "renew"]
        )
        // Activation flip + a CLI invocation (the daemon's own hard timeout
        // is ~60 s) + the verification probe — give the round trip room.
        request.timeoutInterval = 120
        let envelope: Envelope = try await send(request)
        return envelope.renew
    }

    // MARK: - Proxy pool + session routing (issue #279)

    /// `POST /api/accounts/:id/proxy-pool/join` — asks the daemon to spawn
    /// the proxy's own login for this account's provider. The browser OAuth
    /// is the user's step; the daemon resolves only when a matching auth
    /// file appears (or refuses: 409 concurrent, 502 early exit, 504
    /// timeout — all surfacing as the standard daemon error, sanitized
    /// daemon-side). The daemon watches for up to five minutes, so this
    /// call gets matching room.
    public func joinProxyPool(accountID: String) async throws -> ProxyPoolJoin {
        var request = try await authorizedRequest(
            method: "POST",
            pathComponents: ["api", "accounts", accountID, "proxy-pool", "join"]
        )
        // Daemon join watch is 5 minutes (DEFAULT_PROXY_JOIN_TIMEOUT_MS)
        // plus termination grace; the transport must outlive it so the 504's
        // honest detail arrives instead of a client-side timeout.
        request.timeoutInterval = 330
        return try await send(request)
    }

    /// `POST /api/accounts/:id/proxy-routing/{wire|unwire}` — adds or
    /// removes the proxy base URL + Keychain-pointer apiKeyHelper in the
    /// profile's own settings.json (atomic daemon-side, reversible, #263
    /// renewal-safe). Returns the daemon's re-read routing truth.
    public func setProxyRouting(accountID: String, enabled: Bool) async throws -> ProxyRoutingState {
        var request = try await authorizedRequest(
            method: "POST",
            pathComponents: ["api", "accounts", accountID, "proxy-routing", enabled ? "wire" : "unwire"]
        )
        // Adversarial review M5: the write queues on the daemon's GLOBAL
        // Claude activation lock, which a renewal of another account can
        // hold for up to 60s — 30 timed the client out while the daemon was
        // still legitimately queued. 60s lock hold + the write + margin.
        request.timeoutInterval = 120
        return try await send(request)
    }

    // MARK: - In-app credential repair (issue #396)

    /// `POST /api/accounts/:id/proxy-relogin` — ask the daemon to have
    /// CLIProxyAPI start ITS OWN OAuth for this account's provider. Returns
    /// immediately with the provider's authorize URL for the app to open; the
    /// proxy owns the callback and writes its own auth file (#398).
    public func startProxyRelogin(accountID: String) async throws -> ProxyReloginState {
        var request = try await authorizedRequest(
            method: "POST",
            pathComponents: ["api", "accounts", accountID, "proxy-relogin"]
        )
        // One loopback management round trip, with room for a proxy that is
        // busy rather than absent.
        request.timeoutInterval = 30
        return try await send(request)
    }

    /// `GET /api/accounts/:id/proxy-relogin` — the proxy's own verdict on the
    /// sign-in in progress. Polled while the user is in the browser.
    public func proxyReloginState(accountID: String) async throws -> ProxyReloginState {
        var request = try await authorizedRequest(
            method: "GET",
            pathComponents: ["api", "accounts", accountID, "proxy-relogin"]
        )
        request.timeoutInterval = 30
        return try await send(request)
    }

    /// `POST /api/accounts/:id/proxy-relogin/cancel` — asks the PROXY to drop
    /// its pending session. Unlike the pool-join wait, nothing keeps running
    /// server-side afterwards.
    public func cancelProxyRelogin(accountID: String) async throws -> ProxyReloginState {
        var request = try await authorizedRequest(
            method: "POST",
            pathComponents: ["api", "accounts", accountID, "proxy-relogin", "cancel"]
        )
        request.timeoutInterval = 30
        return try await send(request)
    }

    // MARK: - On-demand identity verify (issue #280)

    /// `POST /api/accounts/:id/verify-identity` — the cheap read-only
    /// identity check (scoped `claude auth status`; no `-p` rung, no quota
    /// spend, no flip). The daemon promotes a matching seeded identity to
    /// verified itself; this client only relays the decided outcome.
    public func verifyIdentity(accountID: String) async throws -> IdentityVerification {
        var request = try await authorizedRequest(
            method: "POST",
            pathComponents: ["api", "accounts", accountID, "verify-identity"]
        )
        // Adversarial review M5: the daemon's verify runs `claude auth
        // status` with its own 60s budget AND queues on the global Claude
        // activation lock a renewal of another account can hold for 60s —
        // 60 + 60 + margin, or the client abandons a verify the daemon
        // still finishes.
        request.timeoutInterval = 150
        return try await send(request)
    }

    // MARK: - Shared user scope (issue #204)

    /// `POST /api/shared-scope/{enable|disable}` — the guarded shared-scope
    /// op. NEVER the plain settings PUT: enabling runs the daemon's
    /// disclosed one-time merge (backups, section-level union, symlinks) and
    /// disabling restores per-profile state. Every decided outcome answers
    /// 200 with `{"sharedScope": {...}}`; 409 means an op is already in
    /// flight and surfaces as the standard daemon error (the model relays it
    /// as the calm "already in progress" notice, never a failure).
    public func setSharedScope(enabled: Bool) async throws -> SharedScopeOutcome {
        struct Envelope: Decodable { var sharedScope: SharedScopeOutcome }
        var request = try await authorizedRequest(
            method: "POST",
            pathComponents: ["api", "shared-scope", enabled ? "enable" : "disable"]
        )
        // The merge/restore walks every profile's files with pre-op backups;
        // give the round trip more room than the instant reads.
        request.timeoutInterval = 60
        let envelope: Envelope = try await send(request)
        return envelope.sharedScope
    }

    // MARK: - Account editing (issue #7)

    /// `POST /api/accounts` — upsert. With an existing account's `id` and
    /// `profileRef` this edits label / purpose / color in place (the daemon's
    /// saveAccount preserves identity/metadata when they are omitted and
    /// never changes the default flag).
    public func saveAccount(_ edit: AccountEdit) async throws -> DeckAccount {
        struct Envelope: Decodable { var account: DeckAccount }
        var request = try await authorizedRequest(
            method: "POST",
            pathComponents: ["api", "accounts"]
        )
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(edit)
        let envelope: Envelope = try await send(request)
        return envelope.account
    }

    /// `DELETE /api/accounts/:id` — removes only ModelDeck's reference to the
    /// account; provider credentials are never touched (spec "Remove
    /// account"). The confirmation dialog lives in the UI layer.
    public func deleteAccount(id: String) async throws {
        struct Envelope: Decodable { var deleted: Bool }
        let request = try await authorizedRequest(
            method: "DELETE",
            pathComponents: ["api", "accounts", id]
        )
        let _: Envelope = try await send(request)
    }

    // MARK: - Add-account flow (issue #8)

    /// `POST /api/accounts` with no profileRef — the daemon creates the
    /// isolated owner-only profile home (step 1) and returns the new account.
    public func createAccount(_ create: AccountCreate) async throws -> DeckAccount {
        struct Envelope: Decodable {
            var account: DeckAccount
            var profileNote: String?
        }
        var request = try await authorizedRequest(
            method: "POST",
            pathComponents: ["api", "accounts"]
        )
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(create)
        var envelope: Envelope = try await send(request)
        envelope.account.profileNote = envelope.profileNote
        return envelope.account
    }

    /// `GET /api/grok/home-candidate` — issue #560's read-only discovery of
    /// an existing grok CLI home (`~/.grok` when `path` is nil). Metadata
    /// only: the daemon never opens the credential and writes nothing under
    /// the candidate. It still walks a caller-supplied path, so the daemon
    /// gates it behind the mutation token (fix round 1) and this runs through
    /// the same token+cookie flow as a mutation.
    public func grokHomeCandidate(path: String? = nil) async throws -> GrokHomeCandidate {
        let trimmed = path?.trimmingCharacters(in: .whitespacesAndNewlines)
        var request = try await authorizedRequest(
            method: "GET",
            pathComponents: ["api", "grok", "home-candidate"]
        )
        if let trimmed, !trimmed.isEmpty {
            request.url = try Self.grokCandidateURL(request.url, path: trimmed)
        }
        // A directory walk bounded daemon-side, but slower than the instant
        // in-memory reads.
        request.timeoutInterval = 15
        return try await send(request)
    }

    /// The folder query, percent-encoded by hand.
    ///
    /// CodeRabbit round: `URLComponents.queryItems` leaves a literal `+` in a
    /// value, and the daemon parses with `URLSearchParams`, where `+` means a
    /// space — so a folder called `my+grok` would be inspected as `my grok`.
    /// Encoding `+` (and the other separators) removes the ambiguity.
    private static func grokCandidateURL(_ base: URL?, path: String) throws -> URL {
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "+&=?#")
        guard let base,
              var components = URLComponents(url: base, resolvingAgainstBaseURL: false),
              let encoded = path.addingPercentEncoding(withAllowedCharacters: allowed) else {
            throw DaemonClientError.invalidResponse
        }
        components.percentEncodedQuery = "path=\(encoded)"
        guard let url = components.url else { throw DaemonClientError.invalidResponse }
        return url
    }

    /// `GET /api/accounts/:id/login` — the provider's own login command for
    /// step 2. Read-only; running it is the app layer's job (in the user's
    /// terminal, never inside the daemon).
    public func loginCommand(accountID: String) async throws -> LoginCommand {
        var url = configuration.baseURL
        for component in ["api", "accounts", accountID, "login"] {
            url.appendPathComponent(component)
        }
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.timeoutInterval = 5
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        return try await send(request)
    }

    /// `POST /api/accounts/:id/verify` — step 3: the daemon runs the
    /// provider's status command (never a login or logout — the HANDOFF
    /// pitfall) and reports the authenticated identity.
    public func verifyAccount(accountID: String) async throws -> AccountVerification {
        var request = try await authorizedRequest(
            method: "POST",
            pathComponents: ["api", "accounts", accountID, "verify"]
        )
        // Spawns a provider CLI; allow more than the instant reads.
        request.timeoutInterval = 30
        return try await send(request)
    }

    /// `POST /api/refresh` — full usage refresh; used once after a
    /// successful verify to pull the new account's first snapshot.
    public func refreshUsage() async throws {
        struct Ack: Decodable { var checkedAt: String? }
        var request = try await authorizedRequest(
            method: "POST",
            pathComponents: ["api", "refresh"]
        )
        // Provider usage probes can be slow; this is a deliberate one-off.
        request.timeoutInterval = 60
        let _: Ack = try await send(request)
    }

    /// Issue #873: tells the daemon a person opened the deck. True while the
    /// usage page is still taking a new reading.
    public func reportDeckOpened() async throws -> Bool {
        struct Ack: Decodable { var refreshing: Bool }
        let request = try await authorizedRequest(method: "POST", pathComponents: ["api", "deck", "opened"])
        let ack: Ack = try await send(request)
        return ack.refreshing
    }

    /// Builds a token-gated request: fetches a fresh `/api/session` token and
    /// echoes it back as BOTH the `x-modeldeck-token` header and the
    /// `modeldeck_session` cookie (`mutationAllowed` in src/server.mjs
    /// requires both). Fresh per call so a daemon restart (which rotates
    /// ephemeral tokens) never strands us with a stale credential.
    private func authorizedRequest(
        method: String,
        pathComponents: [String],
        queryItems: [URLQueryItem] = []
    ) async throws -> URLRequest {
        let session = try await session()
        var url = configuration.baseURL
        for component in pathComponents {
            url.appendPathComponent(component)
        }
        if !queryItems.isEmpty {
            var components = URLComponents(url: url, resolvingAgainstBaseURL: false)!
            components.queryItems = queryItems
            url = components.url!
        }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = 5
        // The manual Cookie header must be authoritative; never let the shared
        // cookie jar merge a stale modeldeck_session value in.
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue(session.token, forHTTPHeaderField: "x-modeldeck-token")
        request.setValue(
            "modeldeck_session=\(Self.cookieEncoded(session.token))",
            forHTTPHeaderField: "Cookie"
        )
        return request
    }

    private func get<Response: Decodable>(_ path: String, timeout: TimeInterval = 5) async throws -> Response {
        var request = URLRequest(url: configuration.baseURL.appendingPathComponent(path))
        request.httpMethod = "GET"
        request.timeoutInterval = timeout
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        return try await send(request)
    }

    private func send<Response: Decodable>(_ request: URLRequest) async throws -> Response {
        let (data, response) = try await transport.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw DaemonClientError.invalidResponse
        }
        guard (200..<300).contains(http.statusCode) else {
            if let body = try? JSONDecoder().decode(DaemonErrorBody.self, from: data) {
                throw body.clientError(status: http.statusCode)
            }
            throw DaemonClientError.httpStatus(http.statusCode)
        }
        return try JSONDecoder().decode(Response.self, from: data)
    }

    /// Percent-encode a token for cookie transport the way the server
    /// decodes it (`decodeURIComponent`): only RFC 3986 unreserved
    /// characters pass through unescaped.
    static func cookieEncoded(_ value: String) -> String {
        let unreserved = CharacterSet(charactersIn:
            "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        return value.addingPercentEncoding(withAllowedCharacters: unreserved) ?? value
    }
}

/// The daemon's non-2xx `{"error": …}` body shape, optionally carrying a
/// machine-readable `code` (issue #55: "active-link-blocked").
private struct DaemonErrorBody: Decodable {
    var error: String
    var code: String?
    var profile: ExistingProfileSummary?

    /// The typed error for this body: coded when the daemon attached a
    /// machine-readable code, the classic message-only error otherwise.
    func clientError(status: Int) -> DaemonClientError {
        if let code, !code.isEmpty {
            return .daemonCodedError(message: error, code: code, status: status, profile: profile)
        }
        return .daemonError(message: error, status: status)
    }
}

extension DaemonClient: AccountActivating {}

extension DaemonClient: ManagedProxyReporting {}

extension DaemonClient: CodexProfilesMigrating {}

extension DaemonClient: WorstCapacityProviding {}

extension DaemonClient: ClientKeyReporting {}

extension DaemonClient: UsageHistoryProviding {}
