// Claude Bridge menu bar app (macOS 13+).
//
// Starts and stops the shared Claude Bridge server (`server.mjs --http`, bundled
// in the app's Resources) and shows its state in the menu bar: connected
// OnlyOffice documents, active Claude sessions, browsers waiting for approval,
// and whether Claude Code is set up to use the shared server over HTTP.
// Launching the app starts the server; quitting the app stops it.
//
// Build: macos-app/build.sh (no Xcode project needed). The menu bar glyph is
// drawn in MenuBarIcon.swift, also used to render the app icon.

import AppKit
import ServiceManagement
import UserNotifications

private let mcpPort = 47616
private let home = FileManager.default.homeDirectoryForCurrentUser
private let configDir = home.appendingPathComponent(".config/onlyoffice-claude-bridge")
private let logURL = home.appendingPathComponent("Library/Logs/onlyoffice-claude-bridge.log")
private let claudeConfigURL = home.appendingPathComponent(".claude.json")
private let setupCommand = """
    claude mcp add --scope user --transport http onlyoffice http://127.0.0.1:\(mcpPort)/mcp \
    --header "Authorization: Bearer $(cat ~/.config/onlyoffice-claude-bridge/mcp-token)"
    """

struct ServerStatus: Decodable {
    struct Document: Decodable {
        let id: Int?; let title: String; let editor: String; let pluginVersion: String?
        let pluginOutdated: Bool?; let source: String?
    }
    struct Holder: Decodable { let pid: Int?; let bridge: Bool?; let version: String? }
    struct PairingRequest: Decodable { let id: Int; let title: String?; let editor: String?; let origin: String?; let source: String? }
    // An editor allowed to connect (one approval each): OnlyOffice Desktop, the Firefox extension…
    struct Authorization: Decodable { let key: String; let kind: String?; let host: String?; let label: String; let created: String?; let lastSeen: String? }
    let version: String
    let pid: Int32
    let sessions: Int
    let activeSessions: Int?
    let activeWindowMinutes: Int?
    let port: Int?
    let listening: Bool?
    let portHolder: Holder?
    let documents: [Document]?
    let latestPluginVersion: String?
    let pairingRequests: [PairingRequest]?
    let authorized: [Authorization]?
}

// How Claude Code (~/.claude.json) reaches Claude Bridge.
enum ClaudeSetup {
    case http      // talks to the shared server over HTTP
    case stdio     // old setup: starts server.mjs over stdio, which 0.7.0 no longer supports
    case missing   // no Claude Bridge entry
    case unknown   // ~/.claude.json missing or unreadable
}

// "Approved 3 Dec · used 5 min ago", from the server's ISO 8601 dates.
private func authorizationDates(_ a: ServerStatus.Authorization) -> String {
    let iso = ISO8601DateFormatter()
    iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    var parts: [String] = []
    if let c = a.created.flatMap(iso.date(from:)) {
        parts.append("Approved " + c.formatted(.dateTime.day().month(.abbreviated)))
    }
    if let u = a.lastSeen.flatMap(iso.date(from:)) {
        let rel = RelativeDateTimeFormatter()
        rel.unitsStyle = .full
        parts.append(Date().timeIntervalSince(u) < 60 ? "used just now" : "used " + rel.localizedString(for: u, relativeTo: Date()))
    } else {
        parts.append("not used since")
    }
    return parts.joined(separator: " · ")
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate, UNUserNotificationCenterDelegate {
    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let menu = NSMenu()
    private var process: Process?
    private var status: ServerStatus?
    private var lastExit: String?
    private var stopping = false
    private var timer: Timer?
    private var notifiedPairings = Set<Int>()
    private var setupCache: (date: Date, setup: ClaudeSetup)?

    func applicationDidFinishLaunching(_ notification: Notification) {
        menu.delegate = self
        statusItem.menu = menu
        updateIcon()
        UNUserNotificationCenter.current().delegate = self
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
        // Check first whether a shared server already runs, then start ours if not.
        Task {
            await refresh()
            startServer()
        }
        timer = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in
            Task { @MainActor in await self?.refresh() }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        stopServer(wait: true)
    }

    // MARK: Server process

    private var ownsServer: Bool { process?.isRunning == true }

    private func findNode() -> String? {
        let candidates = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]
        if let found = candidates.first(where: { FileManager.default.isExecutableFile(atPath: $0) }) { return found }
        // Fall back to the login shell's PATH (nvm, asdf, volta…).
        let shell = Process()
        shell.executableURL = URL(fileURLWithPath: "/bin/zsh")
        shell.arguments = ["-lc", "command -v node"]
        let pipe = Pipe()
        shell.standardOutput = pipe
        shell.standardError = FileHandle.nullDevice
        do { try shell.run() } catch { return nil }
        shell.waitUntilExit()
        let out = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return out.isEmpty ? nil : out
    }

    private func logHandle() -> FileHandle? {
        let fm = FileManager.default
        try? fm.createDirectory(at: logURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        if !fm.fileExists(atPath: logURL.path) { fm.createFile(atPath: logURL.path, contents: nil) }
        let handle = try? FileHandle(forWritingTo: logURL)
        handle?.seekToEndOfFile()
        return handle
    }

    func startServer() {
        guard !ownsServer else { return }
        if status != nil { lastExit = nil; return } // already served by another process
        guard let node = findNode() else {
            lastExit = "Node.js not found (install Node.js 20+)"
            return
        }
        guard let server = Bundle.main.path(forResource: "server", ofType: "mjs") else {
            lastExit = "server.mjs missing from the app bundle"
            return
        }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: node)
        p.arguments = [server, "--http"]
        let log = logHandle()
        p.standardOutput = log
        p.standardError = log
        p.terminationHandler = { [weak self] proc in
            let code = proc.terminationStatus
            Task { @MainActor in
                guard let self else { return }
                if !self.stopping {
                    self.lastExit = "Server stopped unexpectedly (exit code \(code)), see the log"
                    self.notify("Claude Bridge server stopped", "It exited with code \(code). Open the menu to restart it.")
                }
                self.stopping = false
                self.process = nil
                await self.refresh()
            }
        }
        stopping = false
        do {
            try p.run()
            process = p
            lastExit = nil
        } catch {
            lastExit = "Could not start the server: \(error.localizedDescription)"
        }
        Task {
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            await refresh()
        }
    }

    func stopServer(wait: Bool = false) {
        if let p = process, p.isRunning {
            stopping = true
            p.terminate() // SIGTERM: the server closes its sockets and exits
            if wait { p.waitUntilExit() }
        } else if let pid = status?.pid {
            // Started outside this app (e.g. by the launchd service, which restarts it by itself).
            kill(pid, SIGTERM)
        }
    }

    // Stops the server, waits for it to go away (up to 5 s), then starts it again.
    // A server run by the launchd service is restarted by launchd instead.
    func restartServer() async {
        stopServer()
        for _ in 0..<25 {
            try? await Task.sleep(nanoseconds: 200_000_000)
            await refresh()
            if status == nil && process == nil { break }
        }
        lastExit = nil
        startServer()
    }

    // MARK: Status

    private func readToken() -> String? {
        guard let data = try? Data(contentsOf: configDir.appendingPathComponent("mcp-token")) else { return nil }
        return String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func request(_ path: String, method: String = "GET", body: [String: Any]? = nil) async -> (Data, Int)? {
        guard let token = readToken(), let url = URL(string: "http://127.0.0.1:\(mcpPort)\(path)") else { return nil }
        var req = URLRequest(url: url, timeoutInterval: 1.5)
        req.httpMethod = method
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        }
        guard let (data, resp) = try? await URLSession.shared.data(for: req) else { return nil }
        return (data, (resp as? HTTPURLResponse)?.statusCode ?? 0)
    }

    func refresh() async {
        var next: ServerStatus?
        if let (data, code) = await request("/status"), code == 200 {
            next = try? JSONDecoder().decode(ServerStatus.self, from: data)
        }
        status = next
        notifyNewPairings()
        updateIcon()
    }

    private func updateIcon() {
        guard let button = statusItem.button else { return }
        let running = status != nil
        let docs = status?.documents?.count ?? 0
        let blocked = status?.listening == false
        let waiting = !(status?.pairingRequests ?? []).isEmpty
        button.image = MenuBarIcon.make(filled: running && docs > 0, warning: running && (blocked || waiting))
        button.appearsDisabled = !running
        button.toolTip = !running ? "Claude Bridge: stopped"
            : waiting ? "Claude Bridge: a browser is waiting for approval"
            : "Claude Bridge: \(docs) document(s) connected"
    }

    // MARK: Notifications

    private func notify(_ title: String, _ body: String) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
    }

    private func notifyNewPairings() {
        let requests = status?.pairingRequests ?? []
        for r in requests where !notifiedPairings.contains(r.id) {
            let from = r.source.map { " (\($0))" } ?? ""
            notify("Approve a connection to Claude Bridge?", "“\(r.title ?? "Untitled")”\(from) wants to connect. Open the Claude Bridge menu to approve or deny it.")
        }
        notifiedPairings = Set(requests.map(\.id))
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                            withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .sound])
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler completionHandler: @escaping () -> Void) {
        Task { @MainActor in self.statusItem.button?.performClick(nil) } // open the menu
        completionHandler()
    }

    // MARK: Claude Code setup

    // Reads ~/.claude.json only when it changed since the last look (it can be large).
    private func claudeSetup() -> ClaudeSetup {
        guard let date = (try? FileManager.default.attributesOfItem(atPath: claudeConfigURL.path))?[.modificationDate] as? Date
        else { return .unknown }
        if let cache = setupCache, cache.date == date { return cache.setup }
        let setup = parseClaudeSetup()
        setupCache = (date, setup)
        return setup
    }

    private func parseClaudeSetup() -> ClaudeSetup {
        guard let data = try? Data(contentsOf: claudeConfigURL),
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return .unknown }
        var servers = [(root["mcpServers"] as? [String: Any]) ?? [:]]
        for case let project as [String: Any] in ((root["projects"] as? [String: Any]) ?? [:]).values {
            if let s = project["mcpServers"] as? [String: Any] { servers.append(s) }
        }
        var http = false
        for case let entry as [String: Any] in servers.flatMap({ $0.values }) {
            if let url = entry["url"] as? String, url.contains(":\(mcpPort)/mcp") { http = true; continue }
            let line = ([entry["command"] as? String ?? ""] + ((entry["args"] as? [String]) ?? [])).joined(separator: " ")
            if line.contains("server.mjs") && line.range(of: "onlyoffice|claude-bridge", options: [.regularExpression, .caseInsensitive]) != nil {
                return .stdio // one old stdio entry is enough to need a fix
            }
        }
        return http ? .http : .missing
    }

    // Rewrites ~/.claude.json with Node (which keeps the file's key order): removes
    // the stdio Claude Bridge entries (user and project scopes) and adds the HTTP one.
    private static let switchScript = #"""
        const fs = require('fs');
        const [file, tokenFile, port] = process.argv.slice(1);
        const config = JSON.parse(fs.readFileSync(file, 'utf8'));
        const token = fs.readFileSync(tokenFile, 'utf8').trim();
        const url = `http://127.0.0.1:${port}/mcp`;
        const isStdio = (v) => {
          if (!v || v.url) return false;
          const line = [v.command || '', ...(v.args || [])].join(' ');
          return line.includes('server.mjs') && /onlyoffice|claude-bridge/i.test(line);
        };
        let removed = 0;
        const clean = (servers) => {
          for (const [name, v] of Object.entries(servers || {})) if (isStdio(v)) { delete servers[name]; removed++; }
        };
        clean(config.mcpServers);
        for (const p of Object.values(config.projects || {})) clean(p.mcpServers);
        config.mcpServers = config.mcpServers || {};
        if (!Object.values(config.mcpServers).some((v) => v && v.url === url)) {
          config.mcpServers.onlyoffice = { type: 'http', url, headers: { Authorization: `Bearer ${token}` } };
        }
        const mode = fs.statSync(file).mode & 0o777;
        fs.copyFileSync(file, `${file}.claude-bridge-backup`);
        fs.writeFileSync(`${file}.tmp`, JSON.stringify(config, null, 2), { mode });
        fs.renameSync(`${file}.tmp`, file);
        console.log(removed);
        """#

    private func switchClaudeToHTTP() {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = "Connect Claude Code over HTTP?"
        alert.informativeText = """
            Claude Code sessions will use this server over HTTP. The old stdio setup no longer works. This rewrites ~/.claude.json and keeps a copy as ~/.claude.json.claude-bridge-backup.

            Sessions already open keep their current setup until they restart.
            """
        alert.addButton(withTitle: "Connect over HTTP")
        alert.addButton(withTitle: "Cancel")
        guard alert.runModal() == .alertFirstButtonReturn else { return }

        let tokenFile = configDir.appendingPathComponent("mcp-token")
        guard FileManager.default.fileExists(atPath: tokenFile.path) else {
            return showError("The server's token file is missing. Start the server once, then try again.")
        }
        guard let node = findNode() else { return showError("Node.js not found (install Node.js 20+).") }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: node)
        p.arguments = ["-e", Self.switchScript, claudeConfigURL.path, tokenFile.path, String(mcpPort)]
        let err = Pipe()
        p.standardError = err
        p.standardOutput = FileHandle.nullDevice
        do { try p.run() } catch { return showError(error.localizedDescription) }
        p.waitUntilExit()
        setupCache = nil
        if p.terminationStatus != 0 {
            let message = String(data: err.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
            showError("Could not update ~/.claude.json:\n\(message.suffix(400))")
        }
    }

    private func showError(_ text: String) {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "Claude Bridge"
        alert.informativeText = text
        alert.runModal()
    }

    // MARK: Menu

    private func symbol(_ name: String, color: NSColor? = nil, size: CGFloat? = nil) -> NSImage? {
        var config = NSImage.SymbolConfiguration(pointSize: size ?? 13, weight: .regular)
        if let color { config = config.applying(.init(paletteColors: [color])) }
        return NSImage(systemSymbolName: name, accessibilityDescription: nil)?.withSymbolConfiguration(config)
    }

    // A non-clickable line, drawn in the normal text color (not greyed out) unless `secondary`.
    @discardableResult
    private func line(_ title: String, subtitle: String? = nil, image: NSImage? = nil,
                      color: NSColor = .labelColor, to menu: NSMenu) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        item.isEnabled = false
        let text = NSMutableAttributedString(string: title, attributes: [
            .font: NSFont.menuFont(ofSize: 0), .foregroundColor: color,
        ])
        if let subtitle {
            text.append(NSAttributedString(string: "\n" + subtitle, attributes: [
                .font: NSFont.menuFont(ofSize: NSFont.smallSystemFontSize), .foregroundColor: NSColor.secondaryLabelColor,
            ]))
        }
        item.attributedTitle = text
        item.image = image
        menu.addItem(item)
        return item
    }

    private func header(_ title: String, to menu: NSMenu) {
        if #available(macOS 14, *) {
            menu.addItem(.sectionHeader(title: title))
        } else {
            line(title, color: .secondaryLabelColor, to: menu)
        }
    }

    @discardableResult
    private func action(_ title: String, _ selector: Selector, symbol name: String? = nil, key: String = "",
                        to menu: NSMenu) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: selector, keyEquivalent: key)
        item.target = self
        if let name { item.image = symbol(name) }
        menu.addItem(item)
        return item
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let setup = claudeSetup()

        // State
        if let s = status {
            let blocked = s.listening == false
            var details = ["v\(s.version)"]
            if let active = s.activeSessions {
                details.append("\(active) Claude session\(active == 1 ? "" : "s") active (\(s.activeWindowMinutes ?? 30) min)")
            }
            if !ownsServer { details.append("started outside this app") }
            line(blocked ? "Claude Bridge waiting for its port" : "Claude Bridge running",
                 subtitle: details.joined(separator: " · "),
                 image: symbol("circle.fill", color: blocked ? .systemOrange : .systemGreen, size: 9), to: menu)
        } else {
            line("Claude Bridge stopped", image: symbol("circle.fill", color: .systemGray, size: 9), to: menu)
        }

        // Warnings
        let warn = symbol("exclamationmark.triangle.fill", color: .systemOrange)
        if let s = status, s.listening == false {
            let holder = s.portHolder?.pid.map { "pid \($0)" } ?? "another process"
            line("Plugin port \(s.port ?? 47615) is held by \(holder)", image: warn, to: menu)
        }
        if let lastExit { line(lastExit, image: warn, to: menu) }
        // Same MAJOR.MINOR line as the server: compatible, patch differences are fine.
        let outdated = (status?.documents ?? []).filter { $0.pluginOutdated == true }
        for v in Set(outdated.compactMap(\.pluginVersion)).sorted() {
            line("Editor plugin \(v) is out of date",
                 subtitle: "Update the Firefox extension or the Desktop plugin to \(status?.version ?? "the latest version")",
                 image: warn, to: menu)
        }
        if setup == .stdio {
            let item = action("Claude Code uses the old stdio setup…", #selector(switchClicked), to: menu)
            item.image = warn
            item.toolTip = "Connect Claude Code to this shared server over HTTP instead"
        }

        // Connection requests
        let requests = status?.pairingRequests ?? []
        if !requests.isEmpty {
            menu.addItem(.separator())
            header("Connection requests (\(requests.count))", to: menu)
            for r in requests {
                let from = r.source ?? r.origin ?? "unknown origin"
                let item = NSMenuItem(title: "“\(r.title ?? "Untitled")” · \(from)", action: nil, keyEquivalent: "")
                item.image = symbol("globe")
                let sub = NSMenu()
                action("Approve", #selector(approveClicked(_:)), symbol: "checkmark", to: sub).representedObject = r.id
                action("Deny", #selector(denyClicked(_:)), symbol: "xmark", to: sub).representedObject = r.id
                item.submenu = sub
                menu.addItem(item)
            }
        }

        // Documents
        if let docs = status?.documents {
            menu.addItem(.separator())
            header("Documents (\(docs.count))", to: menu)
            if docs.isEmpty {
                line("No document connected", color: .secondaryLabelColor, to: menu)
            }
            for d in docs {
                let name = ["word": "doc.text", "cell": "tablecells", "slide": "rectangle.on.rectangle"][d.editor] ?? "doc"
                line(d.title, subtitle: d.source, image: symbol(name), to: menu)
            }
        }

        // Authorized editors
        if let auth = status?.authorized {
            let sub = NSMenu()
            if auth.isEmpty { line("None yet: the first connection asks for approval", color: .secondaryLabelColor, to: sub) }
            for a in auth {
                let item = NSMenuItem(title: a.label, action: nil, keyEquivalent: "")
                item.image = symbol(kindSymbol(a.kind))
                let one = NSMenu()
                line(authorizationDates(a), color: .secondaryLabelColor, to: one)
                action("Revoke…", #selector(revokeClicked(_:)), symbol: "xmark.circle", to: one).representedObject = a
                item.submenu = one
                sub.addItem(item)
            }
            menu.addItem(.separator())
            let item = NSMenuItem(title: "Authorized (\(auth.count))", action: nil, keyEquivalent: "")
            item.image = symbol("checkmark.shield")
            item.submenu = sub
            menu.addItem(item)
        }

        menu.addItem(.separator())

        // Claude Code submenu
        let claude = NSMenu()
        switch setup {
        case .http: line("Connected over HTTP", image: symbol("checkmark.circle", color: .systemGreen), to: claude)
        case .stdio: line("Old stdio setup (no longer works)", image: warn, to: claude)
        case .missing: line("Not set up for Claude Bridge", to: claude)
        case .unknown: line("~/.claude.json not found", to: claude)
        }
        if setup == .stdio || setup == .missing {
            action("Connect over HTTP…", #selector(switchClicked), symbol: "arrow.triangle.swap", to: claude)
        }
        action("Copy setup command", #selector(copySetup), symbol: "doc.on.doc", to: claude)
        action("Open config folder", #selector(openConfig), symbol: "folder", to: claude)
        let claudeItem = NSMenuItem(title: "Claude Code", action: nil, keyEquivalent: "")
        claudeItem.image = symbol("terminal")
        claudeItem.submenu = claude
        menu.addItem(claudeItem)

        // Server submenu
        let server = NSMenu()
        if let s = status {
            line("Plugin port \(s.port ?? 47615) · MCP port \(mcpPort) · pid \(s.pid)", color: .secondaryLabelColor, to: server)
            action("Restart", #selector(restartClicked), symbol: "arrow.clockwise", to: server)
            action("Stop", #selector(stopClicked), symbol: "stop", to: server)
        } else {
            action("Start", #selector(startClicked), symbol: "play", to: server)
        }
        action("Show log", #selector(showLog), symbol: "doc.plaintext", key: "l", to: server)
        let serverItem = NSMenuItem(title: "Server", action: nil, keyEquivalent: "")
        serverItem.image = symbol("server.rack")
        serverItem.submenu = server
        menu.addItem(serverItem)

        menu.addItem(.separator())
        let login = action("Open at login", #selector(toggleLogin), to: menu)
        login.state = SMAppService.mainApp.status == .enabled ? .on : .off
        action("Quit Claude Bridge", #selector(quit), key: "q", to: menu)
    }

    @objc private func startClicked() { lastExit = nil; startServer() }
    @objc private func stopClicked() { stopServer(); Task { try? await Task.sleep(nanoseconds: 800_000_000); await refresh() } }
    @objc private func restartClicked() { Task { await restartServer() } }
    @objc private func showLog() { NSWorkspace.shared.open(logURL) }
    @objc private func openConfig() { NSWorkspace.shared.open(configDir) }
    @objc private func switchClicked() { switchClaudeToHTTP() }
    @objc private func quit() { NSApp.terminate(nil) }

    @objc private func copySetup() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(setupCommand, forType: .string)
    }

    private func kindSymbol(_ kind: String?) -> String {
        ["desktop": "desktopcomputer", "firefox": "puzzlepiece.extension", "manual": "key"][kind ?? ""] ?? "globe"
    }

    @objc private func revokeClicked(_ sender: NSMenuItem) {
        guard let a = sender.representedObject as? ServerStatus.Authorization else { return }
        let alert = NSAlert()
        alert.messageText = "Revoke “\(a.label)”?"
        alert.informativeText = "Its open documents disconnect from Claude. It will have to be approved again to reconnect."
        alert.addButton(withTitle: "Revoke")
        alert.addButton(withTitle: "Cancel")
        alert.buttons.first?.hasDestructiveAction = true
        NSApp.activate(ignoringOtherApps: true)
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        Task {
            let result = await request("/devices/revoke", method: "POST", body: ["key": a.key])
            if result?.1 != 200 { showError("Could not revoke “\(a.label)”: it may have been revoked already.") }
            await refresh()
        }
    }

    @objc private func approveClicked(_ sender: NSMenuItem) { decide(sender, allow: true) }
    @objc private func denyClicked(_ sender: NSMenuItem) { decide(sender, allow: false) }

    private func decide(_ sender: NSMenuItem, allow: Bool) {
        guard let id = sender.representedObject as? Int else { return }
        Task {
            let result = await request("/pairing", method: "POST", body: ["id": id, "allow": allow])
            if result?.1 != 200 {
                showError("Could not \(allow ? "approve" : "deny") the request: it may have been answered already.")
            }
            await refresh()
        }
    }

    @objc private func toggleLogin() {
        do {
            if SMAppService.mainApp.status == .enabled {
                try SMAppService.mainApp.unregister()
            } else {
                try SMAppService.mainApp.register()
            }
        } catch {
            lastExit = "Open at login: \(error.localizedDescription)"
        }
    }
}

MainActor.assumeIsolated {
    let app = NSApplication.shared
    let delegate = AppDelegate()
    app.delegate = delegate
    app.setActivationPolicy(.accessory) // menu bar only, no Dock icon
    app.run()
}
