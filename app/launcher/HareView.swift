import AppKit

/** One of the sizes Settings offers, in points. The hare's frame is square, and its bottom is the screen's edge. */
struct HareSize: Equatable {
    static let all: [CGFloat] = [72, 88, 104, 124, 148], usual = 3
    let frame: CGFloat
    init(step: Int) { frame = Self.all[max(1, min(Self.all.count, step)) - 1] }
    /** From the drawing's units to points. */
    var scale: CGFloat { frame / 780 }
    /** The room around it for ears that swing out, and under the screen's edge for the pencil's lower end. */
    var side: CGFloat { (frame / 4).rounded() }
    var top: CGFloat { (frame * 16 / 104).rounded() }
    var below: CGFloat { (frame * 34 / 104).rounded() }
    var panel: NSSize { NSSize(width: frame + 2 * side, height: frame + top) }
    /** How far up the ears reach. */
    func tall(asleep: Bool) -> CGFloat { (frame * (asleep ? 78 : 101) / 104).rounded(.up) }
    /** How near its middle may come to the side of the screen. */
    var edge: CGFloat { frame / 2 + 8 }
}

/**
 The hare on its panel, and how it moves. Nothing runs between moves: a hare that keeps still costs nothing. The pencil's line is
 an animation of the window server, so this process rests while it writes.
 */
final class HareView: NSView {
    /** Another size shows at once, standing on the same spot. */
    var size = HareSize(step: HareSize.usual) { didSet { if size != oldValue { pencil.removeAnimation(forKey: "line"); eyes.removeAnimation(forKey: "blink"); lay(); show() } } }
    private static let rest: TimeInterval = 7 // the pencil's, between two lines
    /** From the drawing's coordinates (y down) to a layer's points (y up). */
    private func place(_ c: CGContext) {
        c.translateBy(x: size.side, y: size.below + size.frame); c.scaleBy(x: size.scale, y: -size.scale); c.translateBy(x: -122, y: -144)
    }
    private final class Drawn: CALayer {
        var paint: (CGContext) -> Void = { _ in }
        override func draw(in c: CGContext) { paint(c) }
        /** A new picture replaces the old one at once: left alone, the system fades each into the next for a quarter of a second, and a moving ear leaves a ghost. */
        override func action(forKey event: String) -> CAAction? { nil }
    }
    private let whole = CALayer(), head = Drawn(), look = CALayer(), eyes = Drawn(), holder = CALayer(), pencil = Drawn(), page = Drawn()

    private(set) var pose = "gone"
    private var now = HarePose.all["gone"]!.n, sway: CGFloat = 0, pull: CGFloat = 0
    private struct Move { let from: [CGFloat], goal: [CGFloat], time: Double, pencilUp: Bool, pageUp: Bool; var start: CFTimeInterval? }
    private var move: Move?, link: CADisplayLink?
    private var writing = false, lineTimer: Timer?, blinkTimer: Timer?, lineEnded = -Double.infinity
    private var calm: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }
    private var seen: Bool { window?.occlusionState.contains(.visible) ?? false }

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true; layer!.addSublayer(whole)
        for (l, art) in [(head, { [unowned self] in HareArt.head($0, self.drawn()) }), (eyes, HareArt.eyes), (pencil, HareArt.pencil), (page, HareArt.page)] as [(Drawn, (CGContext) -> Void)] { l.paint = { [unowned self] in self.place($0); art($0) } }
        for (l, parent) in [(whole, layer!), (head, whole), (look, whole), (holder, whole), (page, whole), (pencil, holder), (eyes, look)] { l.anchorPoint = .zero; parent.addSublayer(l) }
        whole.shadowColor = CGColor(srgbRed: 12 / 255, green: 25 / 255, blue: 64 / 255, alpha: 1); whole.shadowOpacity = 0.34; whole.shadowRadius = 1; whole.shadowOffset = CGSize(width: 0, height: -1)
        lay(); show()
    }
    private func lay() {
        CATransaction.begin(); CATransaction.setDisableActions(true)
        setFrameSize(size.panel); whole.bounds.size = size.panel
        for l in [head, look, holder, page, pencil, eyes] { l.bounds.size = CGSize(width: size.panel.width, height: size.panel.height + size.below) }
        for l in [head, look, holder, page] { l.position = CGPoint(x: 0, y: -size.below) }
        for l in [eyes, pencil, page] { l.setNeedsDisplay() }
        CATransaction.commit()
    }
    required init?(coder: NSCoder) { fatalError("Not from a file.") }
    /** With the screen off, or behind something, nothing is left waiting; it goes on when it can be seen again. */
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow(); guard let window else { return }
        NotificationCenter.default.addObserver(self, selector: #selector(sight), name: NSWindow.didChangeOcclusionStateNotification, object: window)
    }
    @objc private func sight() { plan() }
    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        for l in [head, eyes, pencil, page] { l.contentsScale = window?.backingScaleFactor ?? 2; l.setNeedsDisplay() }
    }

    func to(_ name: String, time: Double = 0.46) {
        guard name != pose, let goal = HarePose.all[name]?.n else { return }
        pose = name; eyes.removeAnimation(forKey: "blink")
        if calm || window == nil { now = goal; move = nil; show(); plan(); return }
        move = Move(from: now, goal: goal, time: time, pencilUp: goal[9] < now[9] - 200, pageUp: goal[11] < now[11])
        run(); plan()
    }
    /** Dragged along the edge: the ears stay behind a little. */
    func drag(_ speed: CGFloat) { if calm { return }; pull = max(-26, min(26, speed)); run() }

    private func run() { if link == nil { link = displayLink(target: self, selector: #selector(tick(_:))); link!.add(to: .main, forMode: .common) } }
    /** Each picture is drawn for the moment it is shown, not for the moment this runs, so the steps are even. */
    @objc private func tick(_ link: CADisplayLink) {
        let t = link.targetTimestamp; var busy = false
        if let m = move {
            let start = m.start ?? link.timestamp; move!.start = start; var moving = false
            now = m.goal.indices.map { i in
                let (wait, long, bounce) = Self.plan(i, m), q = min(1, max(0, (t - start - wait) / long)); if q < 1 { moving = true }
                return m.from[i] + (m.goal[i] - m.from[i]) * CGFloat(1 + (bounce + 1) * pow(q - 1, 3) + bounce * pow(q - 1, 2))
            }
            if moving { busy = true } else { now = m.goal; move = nil }
        }
        if sway != 0 || pull != 0 { sway += (pull - sway) * 0.22; pull *= 0.86; if abs(sway) < 0.3 && abs(pull) < 0.3 { sway = 0; pull = 0 } else { busy = true } }
        show(); if !busy { link.invalidate(); self.link = nil }
    }
    /** Wait, length and bounce of each number's move: the second ear follows the first, as real ears do. */
    private static func plan(_ i: Int, _ m: Move) -> (Double, Double, Double) {
        switch i {
        case 0, 1: return (0, m.time, 1.3)
        case 2, 3: return (0.07, m.time, 1.3)
        case 5: return (0, 0.16, 0)
        case 8...10: return m.pencilUp ? (0.18, 0.38, 1) : (0, 0.2, 0)
        case 11: return m.pageUp ? (0.18, 0.4, 1) : (0, 0.22, 0)
        default: return (0, m.time, 0.9)
        }
    }
    /** What the head is drawn from: a tip on its way swings a little outward, and a dragged hare's ears lean. */
    private func drawn() -> [CGFloat] {
        var n = now; let mid: (CGFloat) -> CGFloat = { 5 * sin(.pi * min(1, max(0, $0))) }
        n[1] += sway + mid(n[0]); n[3] += -sway + mid(n[2]); return n
    }
    private func show() {
        CATransaction.begin(); CATransaction.setDisableActions(true)
        head.setNeedsDisplay()
        let lids = max(0, min(1, now[5])); look.isHidden = lids > 0.85; eyes.transform = lidded(lids)
        look.transform = CATransform3DTranslate(moved(0, now[4], now[12], about: 512, 830), now[6] * size.scale, -now[7] * size.scale, 0)
        holder.transform = moved(now[8], now[9], now[10]); page.transform = CATransform3DMakeTranslation(0, -now[11] * size.scale, 0)
        holder.isHidden = now[9] > 600; page.isHidden = now[11] > 600
        CATransaction.commit()
    }
    private func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: size.side + (x - 122) * size.scale, y: size.below + (924 - y) * size.scale) }
    /** Eyes closed so far (0 open, 1 closed), about their middle. */
    private func lidded(_ lids: CGFloat) -> CATransform3D {
        let y = point(0, HareArt.eyeHeight).y; return CATransform3DTranslate(CATransform3DScale(CATransform3DMakeTranslation(0, y, 0), 1, 1 - lids * 0.9, 1), 0, -y, 0)
    }
    /** A shift and a turn about a point (the pencil's hidden lower end), from the drawing's numbers to layer points. */
    private func moved(_ x: CGFloat, _ y: CGFloat, _ degrees: CGFloat, about px: CGFloat = 656, _ py: CGFloat = 1159) -> CATransform3D {
        let p = point(px, py)
        var t = CATransform3DMakeTranslation(x * size.scale + p.x, -y * size.scale + p.y, 0); t = CATransform3DRotate(t, -degrees * .pi / 180, 0, 0, 1); return CATransform3DTranslate(t, -p.x, -p.y, 0)
    }

    /** Tests only: a picture is fading into the next one. */
    var fading: Bool { [head, eyes, pencil, page].contains { $0.animation(forKey: "contents") != nil } }

    // MARK: the pencil's lines, and blinking
    /** One calm line, then a long rest; and now and then a blink. Both only while someone can see them. */
    private func plan() {
        let write = seen && (pose == "talking" || pose == "notes")
        if write != writing { writing = write; lineTimer?.invalidate(); lineTimer = nil; if write { nextLine(max(0.5, lineEnded + Self.rest - CACurrentMediaTime())) } }
        blinkTimer?.invalidate(); blinkTimer = nil; if seen && pose != "asleep" && pose != "gone" && !calm { nextBlink() }
    }
    private func nextLine(_ wait: TimeInterval) {
        if calm { return }
        lineTimer = after(wait) { [weak self] in guard let self, self.writing else { return }; if self.seen { self.line() }; self.nextLine(2.3 + Self.rest) }
    }
    private func nextBlink() { blinkTimer = after(.random(in: 5.2...8.8)) { [weak self] in guard let self else { return }; if self.seen && self.move == nil { self.blink() }; self.nextBlink() } }
    private func after(_ wait: TimeInterval, _ act: @escaping () -> Void) -> Timer { let t = Timer(timeInterval: wait, repeats: false) { _ in act() }; t.tolerance = min(0.5, wait / 5); RunLoop.main.add(t, forMode: .common); return t }
    private func blink() {
        let a = CAKeyframeAnimation(keyPath: "transform"); a.duration = 0.19; a.values = (0...8).map { NSValue(caTransform3D: lidded(0.84 * sin(.pi * CGFloat($0) / 8))) }; eyes.add(a, forKey: "blink")
    }
    private func line() {
        lineEnded = CACurrentMediaTime() + 2.3
        let a = CAKeyframeAnimation(keyPath: "transform"); a.duration = 2.3; a.values = lineSteps; a.calculationMode = .linear; pencil.add(a, forKey: "line")
    }
    private var lineSteps: [NSValue] { (0...69).map { i in
        func part(_ s: Double, _ a: Double, _ b: Double) -> Double { min(1, max(0, (s - a) / (b - a))) }
        func soft(_ q: Double) -> Double { q * q * (3 - 2 * q) }
        let s = 2.3 * Double(i) / 69, there = part(s, 0, 0.4), over = part(s, 0.4, 1.9), home = part(s, 1.9, 2.3), press = soft(part(s, 0.4, 0.65)) * (1 - soft(part(s, 1.65, 1.9))), swing = s * 15
        return NSValue(caTransform3D: moved(-38 * soft(there) + 58 * soft(over) - 20 * soft(home), 5 * press * sin(swing) - 9 * (sin(.pi * there) + sin(.pi * home)), 1.3 * press * sin(swing + 0.6)))
    } }
}
