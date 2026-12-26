import AppKit

/** What the box above the hare shows. Its texts and sizes are the approved mockup's. */
enum HareBox: Equatable {
    struct Call: Equatable { let id: String, name: String }
    case start(online: Bool)
    case sources(online: Bool)
    /** Where is the call? nil: HearAlong is still looking. */
    case calls([Call]?)
    case preparing
    case recording(since: Date, note: String?)
    case stopping
    case saved(seconds: Int, notes: Bool)
    /** Work that goes on: "Writing notes…". */
    case working(String)
    case ready
    /** Something HearAlong has to say in its own window. */
    case problem(String)
}
enum HareAct: Equatable { case start, pickSource, source(online: Bool), back, call(String), stop, resume, writeNotes, openNotes, open }

private func ink(_ hex: UInt32) -> NSColor { NSColor(srgbRed: CGFloat(hex >> 16 & 255) / 255, green: CGFloat(hex >> 8 & 255) / 255, blue: CGFloat(hex & 255) / 255, alpha: 1) }
private enum Ink {
    static let text = ink(0x18212f), muted = ink(0x5a6577), line = ink(0xc9d0db), blue = ink(0x2f56c6), deep = ink(0x1f3e99), wash = ink(0xeef2fd), red = ink(0x9b1c1c), dot = ink(0xc62828), warnText = ink(0x7a4300), warn = ink(0xfff4e0)
}
func hareClock(_ seconds: Int) -> String {
    let s = max(0, seconds), tail = String(format: "%02d", s % 60)
    return s < 3600 ? "\(s / 60):\(tail)" : "\(s / 3600):\(String(format: "%02d", s / 60 % 60)):\(tail)"
}

/** A button of the box. It looks 34 points high; the 5 points around it answer too. */
final class HareButton: NSButton {
    enum Look { case filled, outlined, plain, pick, row }
    let look: Look, act: () -> Void, detail: String?, ticked: Bool
    private var over = false { didSet { needsDisplay = true } }
    init(_ title: String, _ look: Look, detail: String? = nil, ticked: Bool = false, act: @escaping () -> Void) {
        self.look = look; self.act = act; self.detail = detail; self.ticked = ticked
        super.init(frame: .zero)
        self.title = title; isBordered = false; focusRingType = .exterior; target = self; action = #selector(press)
        setAccessibilityLabel(detail.map { "\(title), \($0)" } ?? title)
    }
    required init?(coder: NSCoder) { fatalError("Not from a file.") }
    @objc private func press() { act() }
    override var isFlipped: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    private var ink: NSColor { switch look { case .filled: .white; case .plain: Ink.deep; default: Ink.text } }
    private var words: NSAttributedString { NSAttributedString(string: title, attributes: [.font: NSFont.systemFont(ofSize: 13, weight: look == .row ? .semibold : .regular), .foregroundColor: ink]) }
    var width: CGFloat { ceil(words.size().width) + (look == .plain ? 16 : look == .pick ? 34 : 26) }
    override func updateTrackingAreas() {
        super.updateTrackingAreas(); trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect, .cursorUpdate], owner: self))
    }
    override func mouseEntered(with event: NSEvent) { over = true }
    override func mouseExited(with event: NSEvent) { over = false }
    override func cursorUpdate(with event: NSEvent) { NSCursor.pointingHand.set() }
    override func drawFocusRingMask() { shape.fill() }
    override var focusRingMaskBounds: NSRect { bounds }
    private var shape: NSBezierPath { NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 7, yRadius: 7) }
    override func draw(_ dirty: NSRect) {
        switch look {
        case .filled: (over ? Ink.deep : Ink.blue).setFill(); shape.fill()
        case .outlined: NSColor.white.setFill(); shape.fill(); (over ? Ink.muted : Ink.line).setStroke(); shape.stroke()
        case .plain, .pick, .row: if over { Ink.wash.setFill(); shape.fill() }
        }
        let size = words.size()
        if look == .row {
            words.draw(at: NSPoint(x: 9, y: 5))
            NSAttributedString(string: detail ?? "", attributes: [.font: NSFont.systemFont(ofSize: 12), .foregroundColor: Ink.muted]).draw(at: NSPoint(x: 9, y: 24))
            if ticked { let p = NSBezierPath(); p.move(to: NSPoint(x: bounds.maxX - 24, y: 23)); p.line(to: NSPoint(x: bounds.maxX - 20, y: 27.5)); p.line(to: NSPoint(x: bounds.maxX - 12, y: 18.5)); p.lineWidth = 2; Ink.deep.setStroke(); p.stroke() }
            return
        }
        let x = look == .pick ? 8 : (bounds.width - size.width) / 2, y = (bounds.height - size.height) / 2
        words.draw(at: NSPoint(x: x, y: y))
        if look == .pick { let p = NSBezierPath(), a = x + size.width + 6, m = bounds.midY; p.move(to: NSPoint(x: a, y: m - 1.5)); p.line(to: NSPoint(x: a + 3.5, y: m + 2)); p.line(to: NSPoint(x: a + 7, y: m - 1.5)); p.lineWidth = 1.3; ink.setStroke(); p.stroke() }
    }
}

/** The white box: built anew for each content, so nothing is left over from the last one. */
final class HareBoxView: NSView {
    private(set) var content: HareBox?
    private var clock: NSTextField?, since: Date?, timer: Timer?
    var act: (HareAct) -> Void = { _ in }
    override var isFlipped: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    private func label(_ text: String, size: CGFloat = 13, weight: NSFont.Weight = .regular, _ color: NSColor = Ink.text) -> NSTextField {
        let l = NSTextField(labelWithString: text); l.font = .systemFont(ofSize: size, weight: weight); l.textColor = color; l.sizeToFit(); return l
    }
    private func add(_ v: NSView, x: CGFloat, middle y: CGFloat) { v.setFrameOrigin(NSPoint(x: x, y: y - v.frame.height / 2)); addSubview(v) }
    /** Puts a button's right (or left) edge at x, centred in the box's first row. */
    @discardableResult private func add(_ b: HareButton, right x: CGFloat) -> CGFloat { b.frame = NSRect(x: x - b.width, y: 7, width: b.width, height: 34); addSubview(b); return b.frame.minX }
    private func row(_ b: HareButton, y: CGFloat, width: CGFloat) { b.frame = NSRect(x: 6, y: y, width: width - 12, height: 46); addSubview(b) }

    /** Fills the box and gives its size; wide enough for its words whatever the numbers are. */
    func show(_ box: HareBox) -> NSSize {
        subviews.forEach { $0.removeFromSuperview() }; timer?.invalidate(); timer = nil; clock = nil; since = nil; content = box
        let middle: CGFloat = 24, left: CGFloat = 14; var size = NSSize(width: 226, height: 48)
        func button(_ title: String, _ look: HareButton.Look, _ a: HareAct) -> HareButton { HareButton(title, look) { [weak self] in self?.act(a) } }
        switch box {
        case .start(let online):
            size = NSSize(width: 296, height: 74)
            let pick = button(online ? "Online call" : "In person", .pick, .pickSource); pick.frame = NSRect(x: left - 8, y: 7, width: pick.width, height: 34); addSubview(pick)
            add(button("Start", .filled, .start), right: size.width - 6)
            add(label("Make sure everyone has agreed to be recorded.", size: 12, Ink.muted), x: left - 2, middle: 55)
        case .sources(let online):
            size = NSSize(width: 296, height: 104)
            for (i, b) in [HareButton("Microphone", .row, detail: "In person: the room", ticked: !online) { [weak self] in self?.act(.source(online: false)) },
                           HareButton("Microphone + online call", .row, detail: "Online: you, and the call", ticked: online) { [weak self] in self?.act(.source(online: true)) }].enumerated() { row(b, y: 6 + CGFloat(i) * 46, width: size.width) }
        case .calls(let calls):
            let shown = Array((calls ?? []).prefix(4)); size = NSSize(width: 290, height: 48 + (shown.isEmpty ? 30 : CGFloat(shown.count) * 46 + 6))
            add(label("Where is the call?", Ink.muted), x: left, middle: middle); add(button("Back", .plain, .back), right: size.width - 6)
            for (i, c) in shown.enumerated() { row(HareButton(c.name, .row, detail: "Playing sound now") { [weak self] in self?.act(.call(c.id)) }, y: 46 + CGFloat(i) * 46, width: size.width) }
            if shown.isEmpty { add(label(calls == nil ? "Looking for the call…" : "Play sound in the call, and it shows here.", size: 12, calls == nil ? Ink.muted : Ink.text), x: left - 2, middle: 56) }
        case .preparing: size.width = fit([label("Getting ready…")], left, middle)
        case .stopping: size.width = fit([label("Saving…")], left, middle)
        case .working(let what): size.width = fit([label(what)], left, middle)
        case .recording(let start, let note):
            let dot = NSView(frame: NSRect(x: left, y: middle - 4, width: 8, height: 8)); dot.wantsLayer = true; dot.layer!.backgroundColor = Ink.dot.cgColor; dot.layer!.cornerRadius = 4; addSubview(dot)
            let word = label("Recording", weight: .medium, Ink.red); add(word, x: left + 14, middle: middle)
            let time = label("0:00:00"); time.font = .monospacedDigitSystemFont(ofSize: 13, weight: .regular); time.sizeToFit(); add(time, x: word.frame.maxX + 5, middle: middle); clock = time; since = start
            let stop = button("Stop", .outlined, .stop)
            size.width = max(note == nil ? 226 : 258, time.frame.maxX + 12 + stop.width + 6)
            if let note {
                let words = label(note, size: 12, Ink.warnText)
                if let end = note.range(of: ". ") { // what to do stands out from what is going on
                    let text = NSMutableAttributedString(string: note, attributes: [.font: NSFont.systemFont(ofSize: 12), .foregroundColor: Ink.warnText])
                    text.addAttribute(.font, value: NSFont.systemFont(ofSize: 12, weight: .semibold), range: NSRange(note.startIndex..<end.lowerBound, in: note)); words.attributedStringValue = text; words.sizeToFit()
                }
                size.width = max(size.width, words.frame.width + 30); size.height = 81
                let ground = NSView(frame: NSRect(x: 6, y: 47, width: size.width - 12, height: 28)); ground.wantsLayer = true; ground.layer!.backgroundColor = Ink.warn.cgColor; ground.layer!.cornerRadius = 7; addSubview(ground); add(words, x: 12, middle: 61)
            }
            add(stop, right: size.width - 6); run()
        case .saved(let seconds, let notes):
            let text = label("Saved · \(hareClock(seconds))"), more = button("Continue", .plain, .resume), write = notes ? button("Write notes", .filled, .writeNotes) : button("Open", .filled, .open)
            size.width = max(notes ? 304 : 240, left + text.frame.width + 14 + more.width + 7 + write.width + 6)
            add(text, x: left, middle: middle); add(more, right: add(write, right: size.width - 6) - 7)
        case .ready:
            size.width = 200; add(label("Notes are ready"), x: left, middle: middle); add(button("Open", .filled, .openNotes), right: size.width - 6)
        case .problem(let text):
            let words = label(text), open = button("Open", .filled, .open); size.width = left + words.frame.width + 14 + open.width + 6
            add(words, x: left, middle: middle); add(open, right: size.width - 6)
        }
        setFrameSize(size); needsDisplay = true; return size
    }
    private func fit(_ words: [NSTextField], _ left: CGFloat, _ middle: CGFloat) -> CGFloat { add(words[0], x: left, middle: middle); return ceil(words[0].frame.maxX) + left - 2 }
    private func tick() { if let clock, let since { clock.stringValue = hareClock(Int(Date().timeIntervalSince(since))) } }
    private func run() {
        timer?.invalidate(); timer = nil; tick()
        if let window, window.isVisible, !window.occlusionState.contains(.visible) { return } // the screen is off: sight() goes on with it
        let t = Timer(timeInterval: 1, repeats: true) { [weak self] _ in self?.tick() }; t.tolerance = 0.1; RunLoop.main.add(t, forMode: .common); timer = t
    }
    /** With the screen off, the clock waits too. */
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow(); guard let window else { return }
        NotificationCenter.default.addObserver(self, selector: #selector(sight), name: NSWindow.didChangeOcclusionStateNotification, object: window)
    }
    @objc private func sight() { if clock != nil, window?.occlusionState.contains(.visible) == true { run() } else { timer?.invalidate(); timer = nil } }
    func close() { timer?.invalidate(); timer = nil; clock = nil; content = nil }
    override func draw(_ dirty: NSRect) {
        let shape = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 10, yRadius: 10); NSColor.white.setFill(); shape.fill(); Ink.line.setStroke(); shape.stroke()
    }
}
