import AppKit

/**
 The desktop hare: a program of its own, so HearAlong (its window, its engine and the speech model) can be closed while the hare
 sleeps. It shows what HearAlong says over HareLink, and opens HearAlong when it is needed.
 hearalong-hare --socket FILE --settings FILE --version TEXT (--app HearAlong.app | --command JSON)
 */
@main struct HareMain {
    static func main() {
        var options: [String: String] = [:], rest = Array(CommandLine.arguments.dropFirst())
        while rest.count > 1 { options[rest.removeFirst()] = rest.removeFirst() }
        guard let socket = options["--socket"], let settings = options["--settings"], options["--app"] != nil || options["--command"] != nil else {
            fputs("Usage: hearalong-hare --socket FILE --settings FILE --version TEXT (--app APP | --command JSON)\n", stderr); exit(1)
        }
        let app = NSApplication.shared; app.setActivationPolicy(.accessory); app.appearance = NSAppearance(named: .aqua)
        let hare = Hare(options: options, settings: URL(fileURLWithPath: settings))
        guard hare.link.listen(at: socket) else { exit(0) } // one hare is enough
        app.delegate = hare
        withExtendedLifetime(hare) { app.run() }
    }
}

private final class HarePanel: NSPanel {
    init(level: NSWindow.Level) {
        super.init(contentRect: NSRect(x: 0, y: 0, width: 10, height: 10), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        isOpaque = false; backgroundColor = .clear; hasShadow = false; self.level = level; hidesOnDeactivate = false; isReleasedWhenClosed = false; animationBehavior = .none; becomesKeyOnlyIfNeeded = true
    }
    override var canBecomeKey: Bool { true }
}
/** The place the hare can be touched: its body, not the room around it for swinging ears. */
private final class HareTouch: NSView {
    weak var hare: Hare?
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func updateTrackingAreas() {
        super.updateTrackingAreas(); trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
    }
    override func mouseEntered(with event: NSEvent) { hare?.pointed(true) }
    override func mouseExited(with event: NSEvent) { hare?.pointed(false) }
    override func mouseDown(with event: NSEvent) { if event.modifierFlags.contains(.control) { rightMouseDown(with: event) } else { hare?.grab(NSEvent.mouseLocation.x) } }
    override func mouseDragged(with event: NSEvent) { hare?.move(NSEvent.mouseLocation.x) }
    override func mouseUp(with event: NSEvent) { hare?.release() }
    override func rightMouseDown(with event: NSEvent) { hare?.showMenu(event, in: self) }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .button }
    override func accessibilityLabel() -> String? { hare?.words }
    override func accessibilityPerformPress() -> Bool { hare?.clicked(); return true }
}

final class Hare: NSObject, NSApplicationDelegate {
    /** What HearAlong says. `idle` is also what a closed HearAlong means. */
    private struct Told: Equatable { var mode = "idle", since = Date(), note: String?, talking = false, quiet = false, warn = false, seconds = 0, notes = false, calm = false, meeting: String? }
    private struct Settings: Codable, Equatable {
        var shown = true, keep = true, size = HareSize.usual, right: CGFloat = 80, screen: String?, online = false
        init() {}
        /** A choice the file does not have (an older file) keeps its usual value; the others stay as saved. */
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self); func saved<T: Decodable>(_ k: CodingKeys, _ usual: T) -> T { (try? c.decode(T.self, forKey: k)) ?? usual }
            shown = saved(.shown, true); keep = saved(.keep, true); size = max(1, min(HareSize.all.count, saved(.size, HareSize.usual))); right = saved(.right, 80); screen = saved(.screen, nil); online = saved(.online, false)
        }
    }
    private enum View { case main, sources, calls }

    let link = HareLink()
    private let options: [String: String], file: URL, testing = ProcessInfo.processInfo.environment["HEARALONG_HARE_TEST"] == "1"
    private var settings = Settings(), told = Told(), calls: [HareBox.Call]?, wants: [String: Any]?
    /** A start that HearAlong has begun with; until it records, HearAlong may still close under it. */
    private var going: [String: Any]?
    /** The list of calls is asked for only while it shows. */
    private var view = View.main { didSet { if oldValue == .calls && view != .calls { calls = nil; link.send(["do": "nocalls"]) } } }
    private var over = false, auto = false, turn = 0, held: (x: CGFloat, y: CGFloat, right: CGFloat, last: CGFloat, moved: Bool)?, changedAt = -Double.infinity, warned = Set<String>(), opened = 0, backed = false
    private var timers: [String: Timer] = [:], menuOpen = false, transcript = false
    private let panel = HarePanel(level: NSWindow.Level(Int(CGWindowLevelForKey(.dockWindow)) + 1)), boxPanel = HarePanel(level: NSWindow.Level(Int(CGWindowLevelForKey(.dockWindow)) + 2))
    private let drawing = HareView(frame: .zero), touch = HareTouch(), box = HareBoxView(frame: .zero)
    private var tray: NSStatusItem?

    init(options: [String: String], settings file: URL) {
        self.options = options; self.file = file; super.init()
        if let data = try? Data(contentsOf: file), let saved = try? JSONDecoder().decode(Settings.self, from: data) { settings = saved }
        link.received = { [weak self] in self?.hear($0) }
        link.changed = { [weak self] in self?.lineChanged($0) }
        box.act = { [weak self] in self?.act($0) }
        if testing { link.beside = { [weak self] m in guard let self else { return nil }; self.test(m); self.render(); return m["look"] == nil ? nil : self.look() } }
    }
    func applicationDidFinishLaunching(_ notification: Notification) {
        let content = NSView(); content.addSubview(drawing); content.addSubview(touch)
        touch.hare = self; panel.contentView = content
        boxPanel.hasShadow = true; boxPanel.contentView = NSView(); boxPanel.contentView!.addSubview(box)
        boxPanel.contentView!.addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
        NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in self?.place() }
        resize(); render()
        // Started by HearAlong, which connects at once; a hare nobody talks to and that is not to stay leaves.
        after("alone", 20) { [weak self] in self?.leaveIfUnwanted() }
    }
    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }

    // MARK: what it looks like
    private var idle: Bool { told.mode == "idle" }
    private var away: Bool { !settings.shown || (idle && !settings.keep && wants == nil) }
    private var pose: String {
        if away { return "gone" }
        switch told.mode {
        case "rec": return told.quiet ? "nosound" : told.talking ? "talking" : "quiet"
        case "stopping", "stopped": return "stopped"
        case "notes", "work": return "notes"
        case "ready": return "ready"
        case "preparing", "problem": return turn % 2 == 0 ? "perk" : "peek"
        default: return over || auto || wants != nil ? (turn % 2 == 0 ? "perk" : "peek") : "asleep"
        }
    }
    private var tall: CGFloat { size.tall(asleep: pose == "asleep" || pose == "gone") }
    private var content: HareBox {
        switch told.mode {
        case "preparing": return .preparing
        case "rec": return .recording(since: told.since, note: told.note)
        case "stopping": return .stopping
        case "stopped": return .saved(seconds: told.seconds, notes: told.notes)
        case "notes", "work": return .working(told.note ?? "Writing notes…")
        case "ready": return .ready
        case "problem": return .problem(told.note ?? "HearAlong needs you")
        default:
            if wants != nil && view != .calls { return .preparing }
            switch view { case .main: return .start(online: settings.online); case .sources: return .sources(online: settings.online); case .calls: return .calls(calls) }
        }
    }
    var words: String {
        switch told.mode {
        case "rec": return "Recording. Show the transcript"
        case "stopping", "stopped": return "Recording saved"
        case "notes", "work": return told.note ?? "Writing notes"
        case "ready": return "Notes are ready. Open them"
        case "preparing": return "Getting ready"
        default: return "The hare is asleep. Start a recording"
        }
    }
    private var boxOpen: Bool { !away && !menuOpen && held?.moved != true && (over || auto) && !(transcript && told.mode == "rec") }
    private func render() {
        let pose = self.pose
        if pose != "gone" && !panel.isVisible { panel.orderFrontRegardless() }
        // Over full-screen apps only while it has something to show, as the mini view does.
        let everywhere: NSWindow.CollectionBehavior = idle ? [.canJoinAllSpaces, .stationary, .ignoresCycle] : [.canJoinAllSpaces, .stationary, .ignoresCycle, .fullScreenAuxiliary]
        for p in [panel, boxPanel] where p.collectionBehavior != everywhere { p.collectionBehavior = everywhere }
        let talk = Set([drawing.pose, pose]) == ["quiet", "talking"]
        drawing.to(pose, time: talk ? 0.24 : 0.46)
        if pose == "gone" { after("out", 0.6) { [weak self] in guard let self, self.pose == "gone" else { return }; self.panel.orderOut(nil) } }
        touch.frame = NSRect(x: size.side, y: 0, width: size.frame, height: tall - 7)
        if boxOpen { if box.content != content { let size = box.show(content); boxPanel.setContentSize(size); box.setFrameOrigin(.zero) }; placeBox(); if !boxPanel.isVisible { boxPanel.orderFrontRegardless() }; boxPanel.invalidateShadow() }
        else if boxPanel.isVisible { boxPanel.orderOut(nil); box.close(); if over { leaveSoon() } }
        showTray()
    }

    // MARK: where it is, and how big
    private var size: HareSize { HareSize(step: settings.size) }
    private func resize() { panel.setContentSize(size.panel); drawing.size = size; place() }
    private func name(_ s: NSScreen) -> String { String(describing: s.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] ?? "") }
    private var screen: NSScreen? { NSScreen.screens.first { name($0) == settings.screen } ?? NSScreen.screens.first }
    /** The hare's middle: at the same distance from the right side of its screen, whatever the screen's size. */
    private var middle: CGFloat { guard let f = screen?.frame else { return 0 }; return max(f.minX + size.edge, min(f.maxX - size.edge, f.maxX - settings.right)) }
    private func place() {
        guard let f = screen?.frame else { return }
        panel.setFrameOrigin(NSPoint(x: (middle - size.panel.width / 2).rounded(), y: f.minY)); if boxPanel.isVisible { placeBox() }
        tellPlace()
    }
    private func placeBox() {
        guard let f = screen?.frame else { return }; let w = box.frame.width
        boxPanel.setFrame(NSRect(x: max(f.minX + 12, min(f.maxX - 12 - w, middle - w / 2)).rounded(), y: f.minY + tall + 6, width: w, height: box.frame.height), display: true)
    }
    private func tellPlace() { if let f = screen?.frame { link.send(["place": ["middle": middle, "above": size.tall(asleep: false) + 6, "screen": ["x": f.minX, "y": f.minY, "width": f.width, "height": f.height]]]) } }

    // MARK: pointing, clicking, dragging
    private func after(_ name: String, _ wait: TimeInterval, _ act: @escaping () -> Void) {
        timers[name]?.invalidate(); let t = Timer(timeInterval: wait, repeats: false) { [weak self] _ in self?.timers[name] = nil; act() }
        t.tolerance = wait / 20; RunLoop.main.add(t, forMode: .common); timers[name] = t
    }
    private func cancel(_ names: String...) { for n in names { timers[n]?.invalidate(); timers[n] = nil } }
    @objc func mouseEntered(with event: NSEvent) { pointed(true) }
    @objc func mouseExited(with event: NSEvent) { pointed(false) }
    /** Where the pointer is now. Asked for again whenever it matters: a box that goes away under the pointer sends no "left". */
    private var pretend: Bool?, pretendMouse: NSPoint? // tests only
    private var mouse: NSPoint { pretendMouse ?? NSEvent.mouseLocation }
    private var pointing: Bool {
        if let pretend { return pretend }
        let p = mouse, body = touch.frame.offsetBy(dx: panel.frame.minX, dy: panel.frame.minY)
        return (panel.isVisible && NSMouseInRect(p, body, false)) || (boxPanel.isVisible && NSMouseInRect(p, boxPanel.frame, false))
    }
    /** The way from the hare to its box leads over a gap: leaving counts only after a moment. */
    fileprivate func pointed(_ inside: Bool) {
        if inside { cancel("leave"); if !over && held == nil { after("enter", 0.24) { [weak self] in guard let self else { return }; self.over = true; self.turn += 1; self.render() } } }
        else { cancel("enter"); leaveSoon() }
    }
    private func leaveSoon() { after("leave", 0.26) { [weak self] in guard let self, !self.pointing else { return }; self.over = false; self.leaveView(); self.render() } }
    /** The pointer has left: a box opened by a click closes with it, but the list of calls stays while the user starts the call's sound. */
    private func leaveView() { if view == .calls && auto { return }; if wants == nil { view = .main; if told.mode == "idle" { auto = false } } }
    /** From where it stands: near the side of the screen a big hare stands further in than was saved. */
    fileprivate func grab(_ x: CGFloat) { held = (x, mouse.y, screen.map { $0.frame.maxX - middle } ?? settings.right, x, false) }
    fileprivate func move(_ x: CGFloat) {
        guard var h = held else { return }
        if !h.moved && abs(x - h.x) < 5 && abs(mouse.y - h.y) < 5 { return } // also straight up, to a display above
        h.moved = true; drawing.drag((h.last - x) * -2.2); h.last = x; held = h; cancel("enter"); over = false
        // Onto the screen the pointer is on, so it can be taken to another display.
        if let s = NSScreen.screens.first(where: { NSMouseInRect(mouse, $0.frame, false) }), name(s) != name(screen ?? s) { settings.screen = name(s); held!.x = x; held!.right = s.frame.maxX - x }
        guard let f = screen?.frame else { return }
        settings.right = max(size.edge, min(f.width - size.edge, held!.right - (x - held!.x))); place(); render()
    }
    fileprivate func release() { let moved = held?.moved ?? false; held = nil; if moved { save(); render() } else { clicked() } }
    fileprivate func clicked() {
        cancel("enter")
        switch told.mode {
        case "rec": transcript.toggle(); over = false; auto = false; link.send(["do": "transcript", "open": transcript])
        case "ready": act(.openNotes)
        default: let open = over || auto; over = false; auto = !open; if auto { turn += 1 } else { view = .main }
        }
        render()
    }
    /** A second click on a button that has just changed under the pointer does nothing. */
    private func fresh() -> Bool { let t = CACurrentMediaTime(); if t - changedAt < 0.5 { return false }; changedAt = t; return true }
    private func act(_ a: HareAct) {
        switch a {
        case .pickSource: view = .sources
        case .source(let online): settings.online = online; save(); view = .main
        case .back:
            // HearAlong is on its way already: it hears that nothing is wanted, and closes again unseen.
            if wants != nil, !link.connected { backed = true; after("backed", 20) { [weak self] in self?.backed = false } }
            view = .main; wants = nil; cancel("auto")
        case .start: guard fresh() else { return }; if settings.online { view = .calls; auto = true; ask(["do": "calls"]); after("auto", 90) { [weak self] in guard let self else { return }; self.auto = false; self.view = .main; self.wants = nil; self.render() } } else { auto = true; ask(["do": "start"]) }
        case .call(let id): guard fresh() else { return }; let name = calls?.first { $0.id == id }?.name ?? ""; view = .main; auto = true; ask(["do": "start", "app": ["id": id, "name": name]])
        case .stop: guard fresh() else { return }; link.send(["do": "stop"])
        case .resume: guard fresh() else { return }; ask(["do": "resume", "meeting": told.meeting ?? ""])
        case .writeNotes: guard fresh() else { return }; ask(["do": "notes", "meeting": told.meeting ?? ""])
        case .openNotes: let m = told.meeting ?? ""; settle(); ask(["do": "open", "what": "notes", "meeting": m], quietly: true)
        case .open: let m = told.meeting ?? ""; settle(); ask(["do": "open", "what": "window", "meeting": m], quietly: true)
        }
        render()
    }
    private func settle() { told = Told(); over = false; auto = false; view = .main; cancel("rest") }

    // MARK: HearAlong
    /** Says it now, or opens HearAlong first and says it then. Quietly: nothing to wait for in the box. */
    private func ask(_ message: [String: Any], quietly: Bool = false) {
        wants = message; opened = 0; if quietly { over = false; auto = false }
        if link.connected { link.send(message); after("launch", 50) { [weak self] in self?.unheard() } } else { launch() } // one that is just closing may take a while
    }
    /** HearAlong did not come, or left without a word: it needs the user. */
    private func unheard() {
        guard let asked = wants else { return }
        wants = nil; view = .main; told = Told(); told.mode = "problem"; told.note = "Open HearAlong to go on"; told.meeting = asked["meeting"] as? String; auto = true; cancel("launch", "auto"); render()
    }
    private func launch() {
        opened += 1; after("launch", 20) { [weak self] in self?.unheard() }
        if let path = options["--app"] {
            // Through the system, not as a child: HearAlong stays the owner of its microphone permission.
            let c = NSWorkspace.OpenConfiguration(); c.activates = false; c.addsToRecentItems = false
            NSWorkspace.shared.openApplication(at: URL(fileURLWithPath: path), configuration: c) { _, error in if let error { fputs("HearAlong did not open: \(error.localizedDescription)\n", stderr) } }
        } else if let json = options["--command"], let words = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String], let first = words.first {
            let p = Process(); p.executableURL = URL(fileURLWithPath: first); p.arguments = Array(words.dropFirst()); try? p.run()
        }
    }
    private func lineChanged(_ connected: Bool) {
        if connected {
            cancel("launch", "alone"); if wants != nil { after("launch", 50) { [weak self] in self?.unheard() } } // it is there, and starts
            link.send(["version": options["--version"] ?? "", "pid": Int(getpid()), "settings": ["shown": settings.shown, "keep": settings.keep, "size": settings.size], "wants": wants ?? (backed ? ["do": "nocalls"] : NSNull()), "ready": told.mode == "ready" ? told.meeting ?? "" : NSNull()]); tellPlace(); backed = false; cancel("backed")
        } else {
            // HearAlong has closed. Notes that are ready stay to be opened; everything else is over.
            if wants == nil, told.mode == "preparing" { wants = going }; going = nil
            transcript = false; if told.mode != "ready" && wants == nil { settle() }
            // A wish said while HearAlong was closing: once it is gone, it is opened again, once.
            if wants != nil && opened == 0 { after("again", 0.7) { [weak self] in guard let self, self.wants != nil, !self.link.connected else { return }; self.launch() } }
            else if wants != nil { unheard() }
            after("alone", 1) { [weak self] in self?.leaveIfUnwanted() }
        }
        render()
    }
    private func leaveIfUnwanted() { if !link.connected && wants == nil && idle && !settings.keep { NSApp.terminate(nil) } }
    private func hear(_ m: [String: Any]) {
        if m["quit"] as? Bool == true { NSApp.terminate(nil); return }
        if m["heard"] as? Bool == true { wants = nil; cancel("launch"); if idle && view != .calls { auto = false } }
        if let s = m["set"] as? [String: Any] { if let v = s["shown"] as? Bool { settings.shown = v }; if let v = s["keep"] as? Bool { settings.keep = v }; if let v = s["size"] as? Int, (1...HareSize.all.count).contains(v) { settings.size = v; resize() }; save() }
        if let list = m["calls"] as? [[String: Any]] { calls = list.compactMap { c in (c["id"] as? String).flatMap { id in (c["name"] as? String).map { HareBox.Call(id: id, name: $0) } } }; if wants?["do"] as? String == "calls" { wants = nil } }
        if let open = m["transcript"] as? Bool { transcript = open }
        if let s = m["state"] as? [String: Any], let mode = s["mode"] as? String { tell(mode, s) }
        if testing { test(m) }
        render()
    }
    private func tell(_ mode: String, _ s: [String: Any]) {
        let was = told; var now = Told(); now.mode = mode
        now.since = (s["since"] as? Double).map { Date(timeIntervalSince1970: $0 / 1000) } ?? was.since
        now.note = s["note"] as? String; now.talking = s["talking"] as? Bool ?? false; now.quiet = s["quiet"] as? Bool ?? false; now.warn = s["warn"] as? Bool ?? false
        now.calm = s["calm"] as? Bool ?? false; now.seconds = s["seconds"] as? Int ?? 0; now.notes = s["notes"] as? Bool ?? false; now.meeting = s["meeting"] as? String
        if mode == "idle", let asked = wants?["do"] as? String, asked != "calls" { return } // it has heard the wish and is on its way
        if mode != "preparing" { going = nil } else if let wants { going = wants }
        if mode != "idle" { wants = nil; view = .main; cancel("launch") }
        if was.mode != "rec" { warned = [] }
        told = now
        guard was.mode != mode || was.quiet != now.quiet || was.note != now.note || was.warn != now.warn else { return }
        cancel("auto", "rest")
        switch mode {
        case "rec":
            // Its box opens by itself when the recording begins, and once per recording for each thing to look at.
            let warn = now.warn && now.note.map { warned.insert($0).inserted } == true
            auto = !now.calm && (was.mode != "rec" || warn); if auto { after("auto", warn ? 12 : 2.6) { [weak self] in self?.auto = false; self?.render() } }
        case "notes": auto = !now.calm; after("auto", 1.6) { [weak self] in self?.auto = false; self?.render() }
        case "stopped": auto = true; rest()
        case "preparing", "stopping", "problem": auto = true
        default: auto = false
        }
        if mode != "rec" { transcript = false }
    }
    /** "Saved" stays 9 s, and as long as the pointer is on it; then the hare sleeps. */
    private func rest() { after("rest", 9) { [weak self] in guard let self, self.told.mode == "stopped" else { return }; if self.pointing { self.rest() } else { self.settle(); self.link.send(["do": "rest"]); self.render() } } }

    // MARK: menu, menu bar, settings
    private func item(_ title: String, _ act: @escaping () -> Void) -> NSMenuItem { let i = HareMenuItem(title: title, action: #selector(HareMenuItem.run), keyEquivalent: ""); i.act = act; i.target = i; return i }
    private func open(_ what: String) { ask(["do": "open", "what": what], quietly: true) }
    private func quit() { if link.connected { link.send(["do": "quit"]) } else { NSApp.terminate(nil) } }
    private func menu() -> NSMenu {
        let m = NSMenu(); m.items = [item("Open HearAlong") { [weak self] in self?.open("window") }, item("Settings…") { [weak self] in self?.open("settings") }, .separator(), item("Hide the hare") { [weak self] in self?.show(false) }, .separator(), item("Quit HearAlong") { [weak self] in self?.quit() }]
        return m
    }
    fileprivate func showMenu(_ event: NSEvent, in view: NSView) {
        held = nil; cancel("enter"); menuOpen = true; over = false; auto = false; render(); NSMenu.popUpContextMenu(menu(), with: event, for: view); menuOpen = false; render()
    }
    private func show(_ on: Bool) { settings.shown = on; save(); render() }
    private func save() {
        if let data = try? JSONEncoder().encode(settings) { try? data.write(to: file, options: .atomic) }
        link.send(["settings": ["shown": settings.shown, "keep": settings.keep, "size": settings.size]])
    }
    /** Hidden, it moves to the menu bar. */
    private func showTray() {
        let wanted = !settings.shown && !(idle && !settings.keep && !link.connected)
        guard wanted else { if let tray { NSStatusBar.system.removeStatusItem(tray); self.tray = nil }; return }
        if tray == nil { tray = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength); tray!.button?.setAccessibilityLabel("HearAlong"); let m = NSMenu(); m.delegate = self; tray!.menu = m }
        let up = told.mode == "rec"; if tray!.button?.tag != (up ? 2 : 1) { tray!.button?.image = Self.icon(up); tray!.button?.tag = up ? 2 : 1 }
    }
    private static func icon(_ up: Bool) -> NSImage {
        let shape = HareShape(ears: up ? [0, 0, 0, 0] : [1, 0, 1, 0]), box = CGRect(x: 92, y: up ? 190 : 244, width: 840, height: 756)
        let image = NSImage(size: NSSize(width: 20, height: 18), flipped: true) { _ in
            guard let c = NSGraphicsContext.current?.cgContext else { return false }
            c.scaleBy(x: 20 / box.width, y: 18 / box.height); c.translateBy(x: -box.minX, y: -box.minY); c.addPath(shape.skin); c.setFillColor(.black); c.fillPath(); c.setBlendMode(.clear)
            if up { for x in [420, 604] as [CGFloat] { c.fillEllipse(in: CGRect(x: x - 38, y: 768, width: 76, height: 88)) } } else { for e in shape.ears { c.addPath(e.crease); c.setLineWidth(34); c.setLineJoin(.round); c.strokePath() } }
            return true
        }
        image.isTemplate = true; return image
    }

    // MARK: tests (only with HEARALONG_HARE_TEST=1): the same functions the mouse reaches
    private func test(_ m: [String: Any]) {
        if let wait = m["later"] as? Double { var rest = m; rest["later"] = nil; after("test\(wait)", wait) { [weak self] in self?.test(rest) }; return }
        if let inside = m["point"] as? Bool { pretend = inside; pointed(inside) }
        if m["click"] as? Bool == true { clicked() }
        if let by = m["drag"] as? Double, let f = screen?.frame { pretendMouse = NSPoint(x: f.midX, y: f.minY + 20); grab(0); for i in 1...8 { move(CGFloat(by) * CGFloat(i) / 8) }; release(); pretendMouse = nil }
        if let n = m["carry"] as? Int, NSScreen.screens.indices.contains(n), let f = screen?.frame { // straight to another display
            let to = NSScreen.screens[n].frame, x = min(max(f.midX, to.minX + 100), to.maxX - 100)
            pretendMouse = NSPoint(x: x, y: f.minY + 20); grab(x); pretendMouse = NSPoint(x: x, y: to.minY + 20); move(x); release(); pretendMouse = nil
        }
        if let title = m["press"] as? String { (box.subviews.compactMap { $0 as? HareButton }.first { $0.title == title })?.performClick(nil) }
        if m["menu"] as? String == "Hide the hare" { show(false) } else if let t = m["menu"] as? String {
            let bar = NSMenu(); if tray != nil { menuNeedsUpdate(bar) }
            (bar.items + menu().items).first { $0.title == t }.map { ($0 as? HareMenuItem)?.run() }
        }
        if m["look"] as? Bool == true { link.send(look()) }
    }
    private func look() -> [String: Any] {
        let words = boxPanel.isVisible ? box.subviews.compactMap { ($0 as? NSButton)?.title ?? ($0 as? NSTextField)?.stringValue } : []
        return ["look": ["pose": pose, "box": words, "hare": [panel.frame.minX, panel.frame.minY, panel.frame.width, panel.frame.height], "boxFrame": [boxPanel.frame.minX, boxPanel.frame.minY, boxPanel.frame.width, boxPanel.frame.height], "visible": panel.isVisible, "fading": drawing.fading, "tray": tray != nil, "connected": link.connected, "screens": NSScreen.screens.map { [$0.frame.minX, $0.frame.minY, $0.frame.width, $0.frame.height] }]]
    }
}
private final class HareMenuItem: NSMenuItem { var act: () -> Void = {}; @objc func run() { act() } }
extension Hare: NSMenuDelegate {
    func menuNeedsUpdate(_ m: NSMenu) {
        var items: [NSMenuItem] = []
        if told.mode == "rec" { let line = NSMenuItem(title: "Recording \(hareClock(Int(Date().timeIntervalSince(told.since))))", action: nil, keyEquivalent: ""); line.isEnabled = false; items += [line, item("Stop") { [weak self] in self?.act(.stop) }] }
        else if told.mode == "ready" { items.append(item("Open the notes") { [weak self] in self?.act(.openNotes) }) }
        else if let what = told.note, told.mode == "notes" || told.mode == "work" { let line = NSMenuItem(title: what, action: nil, keyEquivalent: ""); line.isEnabled = false; items.append(line) }
        else if idle { items.append(item(settings.online ? "Start recording in person" : "Start recording") { [weak self] in self?.ask(["do": "start"]); self?.render() }) }
        items += [.separator(), item("Show the hare") { [weak self] in self?.show(true) }, item("Open HearAlong") { [weak self] in self?.open("window") }, .separator(), item("Quit HearAlong") { [weak self] in self?.quit() }]
        m.autoenablesItems = false; m.items = items
    }
}
