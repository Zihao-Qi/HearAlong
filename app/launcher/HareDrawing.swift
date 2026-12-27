import AppKit

// The hare's drawing: the app icon's outline, with ears that fold forward. The same curves as the approved mockup, in its coordinates
// (x 122…902, y 144…924, y down; the screen's edge is y 924). Each ear has two numbers: fold (0 = up as in the icon, 1 = the tip hangs
// in front and shows the ear's plain back) and lean (degrees, outward). All curves are for the left ear; the right one is mirrored.

typealias Curve = [CGFloat] // x, y, x, y… : a start point, then cubic Bézier triples

private func lerp(_ a: CGFloat, _ b: CGFloat, _ t: CGFloat) -> CGFloat { a + (b - a) * t }
private func mix(_ a: Curve, _ b: Curve, _ t: CGFloat) -> Curve { zip(a, b).map { lerp($0, $1, t) } }
private func turned(_ a: Curve) -> Curve { stride(from: a.count - 2, through: 0, by: -2).flatMap { [a[$0], a[$0 + 1]] } }
private func mirrored(_ a: Curve) -> Curve { a.enumerated().map { $0.offset % 2 == 1 ? $0.element : 1024 - $0.element } }
/** One cubic cut at t: the control points of both halves, without the start point. */
private func cut(_ p: Curve, at t: CGFloat) -> Curve {
    func m(_ a: Int, _ b: Int, _ q: Curve) -> Curve { [lerp(q[a], q[b], t), lerp(q[a + 1], q[b + 1], t)] }
    let one = m(0, 2, p) + m(2, 4, p) + m(4, 6, p), two = m(0, 2, one) + m(2, 4, one), mid = m(0, 2, two)
    return Array(one[0...1]) + Array(two[0...1]) + mid + Array(two[2...3]) + Array(one[4...5]) + Array(p[6...7])
}
private func cut(_ p: Curve, into n: Int) -> Curve {
    var out: Curve = [], rest = p
    for i in stride(from: n, to: 1, by: -1) { let c = cut(rest, at: 1 / CGFloat(i)); out += c[0...5]; rest = Array(c[4...11]) }
    return out + rest[2...7]
}

private struct Side { let cheek: Curve, crown: Curve }
private struct Ear { let ear: Curve, crease: Curve, blue: Curve }
private let sideUp = Side(cheek: [256, 1000, 258, 885, 268, 835, 293, 785, 321, 729, 319.3, 693, 300.2, 634.1], crown: [462.3, 634, 482, 654, 512, 654])
private let sideOne = Side(cheek: [256, 1000, 259, 884, 268, 837, 289, 783, 311, 727, 296, 689, 275, 630], crown: [456, 624, 470, 654, 512, 654])
private let sideBoth = Side(cheek: [244, 1000, 246, 889, 255, 840, 277, 779, 297, 725, 293, 686, 275, 630], crown: [445, 610, 455, 646, 512, 646])
private let earUp = Ear(
    ear: [264.9, 525, 243.7, 397.5, 276, 270] + cut([276, 270, 284, 238, 301.75, 220.5, 321.75, 218.5], into: 4) + [341.75, 216.5, 363, 224, 379, 248, 436, 334, 470, 466, 464, 596],
    crease: [306, 284, 360, 282, 379, 248, 363, 224, 341.75, 216.5, 321.75, 218.5],
    blue: [386, 618, 328, 532, 299, 412, 316, 306, 322, 268, 351, 264, 367, 297, 408, 386, 430, 508, 404, 616, 400, 632, 395, 632, 386, 618])
private let earDown = [ // left, right: each a little different, as real ears are
    Ear(ear: [265, 604, 256, 584, 249, 561, 230, 601, 219, 645, 203, 670, 188, 693, 170, 687, 161, 658, 142, 582, 170, 468, 222, 403, 246, 374, 273, 360, 306, 363] + cut([306, 363, 372, 370, 412, 462, 432, 553], at: 0.3),
        crease: [282, 497, 349, 480, 362, 417, 365, 391, 338, 366, 306, 363],
        blue: [363, 604, 322, 552, 292, 484, 282, 424, 302, 398, 328, 414, 341, 444, 363, 496, 389, 567, 382, 604, 379, 619, 374, 617, 363, 604]),
    Ear(ear: [271, 615, 267, 599, 264, 584, 249, 620, 239, 660, 224, 683, 210, 705, 191, 700, 182, 672, 161, 597, 184, 486, 229, 423, 252, 393, 279, 377, 309, 380] + cut([309, 380, 370, 386, 412, 464, 438, 560], at: 0.3),
        crease: [293, 518, 355, 492, 365, 435, 369, 410, 341, 383, 309, 380],
        blue: [365, 605, 325, 554, 299, 492, 289, 430, 306, 404, 333, 420, 346, 453, 367, 508, 390, 570, 384, 604, 381, 619, 376, 618, 365, 605]),
]
/** Turns everything above the head around the ear's root, more the higher it is, so the join stays smooth. */
private func leaned(_ a: Curve, _ degrees: CGFloat) -> Curve {
    if degrees == 0 { return a }
    var out = a
    for i in stride(from: 0, to: a.count, by: 2) {
        let u = min(1, max(0, (668 - a[i + 1]) / 240)), r = -degrees * .pi / 180 * u * u * (3 - 2 * u), x = a[i] - 378, y = a[i + 1] - 668
        out[i] = 378 + x * cos(r) - y * sin(r); out[i + 1] = 668 + x * sin(r) + y * cos(r)
    }
    return out
}

struct HareShape {
    struct Ear { var blue = CGMutablePath(), tip = CGMutablePath(), crease = CGMutablePath(), shade: [CGPath] = [], fold: CGFloat = 0 }
    let skin = CGMutablePath()
    var ears = [Ear(), Ear()]
    /** ears: fold and lean of the left ear, then of the right one. */
    init(ears numbers: [CGFloat]) {
        let both = max(0, min(1, numbers[0], numbers[2]))
        var halves: [Curve] = []
        for s in 0...1 {
            let f = max(0, numbers[s * 2]), lean = numbers[s * 2 + 1], down = earDown[s] // a tip on its spring goes a little past upright; it stays whole
            func side(_ k: KeyPath<Side, Curve>) -> Curve { mix(mix(sideUp[keyPath: k], sideOne[keyPath: k], f), sideBoth[keyPath: k], both) }
            let ear = leaned(mix(earUp.ear, down.ear, f), lean), crease = leaned(mix(earUp.crease, down.crease, f), lean), blue = leaned(mix(earUp.blue, down.blue, f), lean)
            let w: (Curve) -> Curve = { s == 1 ? mirrored($0) : $0 }, a = Array(ear[4...5]), b = Array(crease[4...5]), deep = min(1, f)
            var e = Ear(); e.fold = f
            e.blue.start(w(Array(blue[0...1]))); e.blue.curve(w(Array(blue[2...]))); e.blue.closeSubpath()
            // to the end of the fold, over the top, back round the tip
            e.tip.start(w(a)); e.tip.curve(w(crease)); e.tip.curve(w(Array(turned(Array(ear[4..<30]))[2...]))); e.tip.closeSubpath()
            e.crease.start(w(b)); e.crease.curve(w([crease[2], crease[3], crease[0], crease[1], a[0], a[1]])); e.crease.line(w([a[0] + 2 * deep, a[1] + 8 * deep]))
            e.crease.curve(w([crease[0] + 4 * deep, crease[1] + 6 * deep, crease[2] + 13 * deep, crease[3] - 3 * deep, b[0], b[1]])); e.crease.closeSubpath()
            e.shade = [1, 0.7, 0.4].map { part in
                let k = part * deep, p = CGMutablePath()
                p.start(w(a)); p.curve(w(Array(crease[0..<6]))); p.curve(w([b[0] + 9 * k, b[1] + 40 * k + 30, crease[0] + 21 * k, crease[1] + 29 * k, a[0] + 9.6 * k, a[1] + 32 * k])); p.closeSubpath()
                return p
            }
            self.ears[s] = e
            halves.append(side(\.cheek) + ear + side(\.crown))
        }
        let right = turned(mirrored(halves[1]))
        skin.start(Array(halves[0][0...1])); skin.curve(Array(halves[0][2...])); skin.curve(Array(right[2...]))
        skin.addLine(to: CGPoint(x: right[right.count - 2], y: 1700)); skin.addLine(to: CGPoint(x: 256, y: 1700)); skin.closeSubpath()
    }
}
private extension CGMutablePath {
    func start(_ c: Curve) { move(to: CGPoint(x: c[0], y: c[1])) }
    func line(_ c: Curve) { addLine(to: CGPoint(x: c[0], y: c[1])) }
    func curve(_ c: Curve) { for i in stride(from: 0, to: c.count, by: 6) { addCurve(to: CGPoint(x: c[i + 4], y: c[i + 5]), control1: CGPoint(x: c[i], y: c[i + 1]), control2: CGPoint(x: c[i + 2], y: c[i + 3])) } }
}
/** The absolute commands M L H V Q C Z of an SVG path: enough for this file's own drawings. */
func svgPath(_ text: String) -> CGPath {
    let path = CGMutablePath(), scanner = Scanner(string: text); scanner.charactersToBeSkipped = CharacterSet(charactersIn: " ,")
    var command: Character = "M"
    func number() -> CGFloat? { scanner.scanDouble().map { CGFloat($0) } }
    func point(_ x: CGFloat) -> CGPoint { CGPoint(x: x, y: number() ?? 0) }
    while !scanner.isAtEnd {
        if let c = scanner.scanCharacters(from: CharacterSet(charactersIn: "MLHVQCZ"))?.last { command = c }
        if command == "Z" { path.closeSubpath(); continue }
        guard let first = number() else { break }
        switch command {
        case "M": path.move(to: point(first)); command = "L"
        case "L": path.addLine(to: point(first))
        case "H": path.addLine(to: CGPoint(x: first, y: path.currentPoint.y))
        case "V": path.addLine(to: CGPoint(x: path.currentPoint.x, y: first))
        case "Q": let c = point(first); path.addQuadCurve(to: point(number() ?? 0), control: c)
        default: let c1 = point(first), c2 = point(number() ?? 0); path.addCurve(to: point(number() ?? 0), control1: c1, control2: c2)
        }
    }
    return path
}

private func color(_ hex: UInt32, _ alpha: CGFloat = 1) -> CGColor {
    CGColor(srgbRed: CGFloat(hex >> 16 & 255) / 255, green: CGFloat(hex >> 8 & 255) / 255, blue: CGFloat(hex & 255) / 255, alpha: alpha)
}
private func gradient(_ stops: [(CGFloat, UInt32)]) -> CGGradient {
    CGGradient(colorsSpace: CGColorSpace(name: CGColorSpace.sRGB), colors: stops.map { color($0.1) } as CFArray, locations: stops.map { $0.0 })!
}
private let skinColors = gradient([(0, 0xffffff), (0.45, 0xfafcff), (1, 0xcfdcfd)]), blueColors = gradient([(0, 0xcbdafd), (1, 0x9bb6f6)])
private let tipColors = gradient([(0, 0xffffff), (0.46, 0xfafbff), (1, 0xdfe8ff)]), rubberColors = gradient([(0, 0xf98672), (1, 0xffb3a3)])
private let shutEyes = svgPath("M385 838C381 832 387 825 394 829 411 839 429 839 446 829 453 825 459 832 455 838 439 858 401 858 385 838ZM639 838C643 832 637 825 630 829 613 839 595 839 578 829 571 825 565 832 569 838 585 858 623 858 639 838Z")
private let edge: UInt32 = 0x5f7fc9

private extension CGContext {
    func fill(_ path: CGPath, _ c: CGColor) { addPath(path); setFillColor(c); fillPath() }
    /** The gradient runs from one point to the other; without them, over the path's own height. */
    func fill(_ path: CGPath, _ g: CGGradient, from: CGPoint? = nil, to: CGPoint? = nil) {
        saveGState(); addPath(path); clip(); let box = path.boundingBoxOfPath
        drawLinearGradient(g, start: from ?? CGPoint(x: box.minX, y: box.minY), end: to ?? CGPoint(x: box.minX, y: box.maxY), options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]); restoreGState()
    }
    func stroke(_ path: CGPath, _ c: CGColor, _ width: CGFloat, round: Bool = false) {
        addPath(path); setStrokeColor(c); setLineWidth(width); setLineJoin(.round); setLineCap(round ? .round : .butt); strokePath()
    }
    func turn(_ degrees: CGFloat, around x: CGFloat, _ y: CGFloat) { translateBy(x: x, y: y); rotate(by: degrees * .pi / 180); translateBy(x: -x, y: -y) }
}

/** A pose: everything that can move, as numbers. Both ears up: it is recording. One up: it is awake. Both down: it sleeps. */
struct HarePose: Equatable {
    /** 0-3 ears (fold and lean, left then right), 4 how far the head sinks, 5 lids, 6-7 gaze, 8-10 pencil (x, y, degrees), 11 how far the page is below its place, 12 tilt of the head. */
    var n: [CGFloat]
    init(ears: [CGFloat], y: CGFloat = 0, tilt: CGFloat = 0, lids: CGFloat = 0, gaze: [CGFloat] = [0, 0], pen: [CGFloat] = [0, 700, 0], page: CGFloat = 700) { n = ears + [y, lids] + gaze + pen + [page, tilt] }
    static let all: [String: HarePose] = [
        "asleep": HarePose(ears: [1, 0, 1, 0], y: 20, tilt: 2.9, lids: 1),
        "peek": HarePose(ears: [1, 0, 0, 0], gaze: [-6, -10]),
        "perk": HarePose(ears: [0, 0, 1, 0], gaze: [-6, -10]),
        "quiet": HarePose(ears: [0, 0, 0, 0], gaze: [-12, -6], pen: [0, 26, 0]),
        "talking": HarePose(ears: [0, -4, 0, 6], y: -6, gaze: [16, 6], pen: [-20, 10, 4]),
        "nosound": HarePose(ears: [0, 0, 1, 0], y: 4, tilt: -6, gaze: [8, -6]),
        "stopped": HarePose(ears: [1, 0, 0, 0], gaze: [0, -6]),
        "notes": HarePose(ears: [1, 0, 0, 0], gaze: [16, 10], pen: [-16, 10, 4]),
        "ready": HarePose(ears: [1, 0, 0, 0], gaze: [-12, -4], page: 0),
        "gone": HarePose(ears: [1, 0, 1, 0], y: 780),
    ]
}

enum HareArt {
    /** The hare itself, without open eyes, pencil and page, in the drawing's coordinates. */
    static func head(_ c: CGContext, _ n: [CGFloat]) {
        let shape = HareShape(ears: Array(n[0...3])), lids = max(0, min(1, n[5]))
        c.saveGState(); c.translateBy(x: 0, y: n[4]); c.turn(n[12], around: 512, 830)
        c.stroke(shape.skin, color(edge), 11)
        c.fill(shape.skin, skinColors, from: CGPoint(x: 470, y: 600), to: CGPoint(x: 530, y: 924))
        for ear in shape.ears { c.fill(ear.blue, blueColors, from: CGPoint(x: 512, y: 270), to: CGPoint(x: 512, y: 632)) }
        for ear in shape.ears where ear.fold > 0.02 {
            c.saveGState(); c.setAlpha(min(1, (ear.fold - 0.02) / 0.2)) // the last of the fold melts away instead of vanishing at once
            for s in ear.shade { c.fill(s, color(0x4063b9, 0.06)) }
            c.fill(ear.tip, tipColors); c.fill(ear.crease, color(edge)); c.restoreGState()
        }
        if lids > 0.85 { c.fill(shutEyes, color(0x10235f)) }
        c.restoreGState()
    }
    /** The open eyes, looking straight ahead: a layer of their own, so a blink redraws nothing. */
    static let eyeHeight: CGFloat = 832
    static func eyes(_ c: CGContext) { for x in [420, 604] as [CGFloat] { c.fill(CGPath(ellipseIn: CGRect(x: x - 27, y: eyeHeight - 33, width: 54, height: 66), transform: nil), color(0x10235f)) } }
    /** The pencil in its place (the pose and the writing move it from there). */
    static func pencil(_ c: CGContext) {
        c.saveGState(); c.translateBy(x: 827, y: 664); c.rotate(by: 109.02 * .pi / 180); c.scaleBy(x: 1, y: -1)
        for (path, hex) in [("M85.4 -60.0H524.6V-20.4H85.4Z", 0xffe384), ("M85.4 -20.9H524.6V20.9H85.4Z", 0xffcb3f), ("M85.4 20.4H524.6V60.0H85.4Z", 0xe59a1c),
            ("M53.0 -60.0H86.4V-20.4H53.0Z", 0xe6edfd), ("M53.0 -20.9H86.4V20.9H53.0Z", 0xbccbf0), ("M53.0 20.4H86.4V60.0H53.0Z", 0x8aa4dd)] as [(String, UInt32)] { c.fill(svgPath(path), color(hex)) }
        c.fill(svgPath("M54.0 -60.0V60.0H36.0Q0 60.0 0 24.0V-24.0Q0 -60.0 36.0 -60.0Z"), rubberColors, from: CGPoint(x: 0, y: 60), to: CGPoint(x: 0, y: -60)); c.restoreGState()
    }
    static func page(_ c: CGContext) {
        c.saveGState(); c.translateBy(x: 776, y: 806); c.rotate(by: 9 * .pi / 180); c.scaleBy(x: 0.86, y: 0.86)
        let sheet = svgPath("M-118 -112Q-118 -134 -96 -134H62L118 -78V320H-118Z"), corner = svgPath("M62 -134V-96Q62 -78 80 -78H118Z")
        c.fill(sheet, color(0xffffff)); c.stroke(sheet, color(edge), 10); c.fill(corner, color(0xcbdafd)); c.stroke(corner, color(edge), 10)
        c.stroke(svgPath("M-76 -72H20M-76 -22H74M-76 78H60M-76 128H74"), color(0x8aa4dd), 18, round: true); c.stroke(svgPath("M-76 28H74"), color(0xffcb3f), 32, round: true); c.restoreGState()
    }
}
