// Renders Time Tracker's (original) app icon, a stopwatch, into an .iconset and converts it with iconutil.
// Usage: swift scripts/make-icon.swift <output.icns>
import AppKit

let out = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "AppIcon.icns"
let iconset = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("TimeTracker-\(UUID().uuidString).iconset")
try FileManager.default.createDirectory(at: iconset, withIntermediateDirectories: true)

func render(_ px: Int) -> Data? {
    let s = CGFloat(px)
    guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8,
                                     samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                     colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { return nil }
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    let inset = s * 0.1
    let rect = NSRect(x: inset, y: inset, width: s - 2 * inset, height: s - 2 * inset)
    let tile = NSBezierPath(roundedRect: rect, xRadius: rect.width * 0.225, yRadius: rect.width * 0.225)
    NSGradient(colors: [NSColor(red: 0.04, green: 0.30, blue: 0.40, alpha: 1),
                        NSColor(red: 0.10, green: 0.62, blue: 0.62, alpha: 1)])?.draw(in: tile, angle: 70)

    let cx = rect.midX, cy = rect.midY - rect.height * 0.03
    let r = rect.width * 0.30
    // crown button + stem
    NSColor.white.withAlphaComponent(0.95).setFill()
    NSBezierPath(roundedRect: NSRect(x: cx - r * 0.18, y: cy + r + r * 0.05, width: r * 0.36, height: r * 0.22), xRadius: r * 0.06, yRadius: r * 0.06).fill()
    NSBezierPath(roundedRect: NSRect(x: cx - r * 0.34, y: cy + r + r * 0.24, width: r * 0.68, height: r * 0.16), xRadius: r * 0.08, yRadius: r * 0.08).fill()
    // dial
    let dial = NSBezierPath(ovalIn: NSRect(x: cx - r, y: cy - r, width: 2 * r, height: 2 * r))
    NSColor.white.withAlphaComponent(0.97).setFill(); dial.fill()
    let inner = NSBezierPath(ovalIn: NSRect(x: cx - r * 0.86, y: cy - r * 0.86, width: 1.72 * r, height: 1.72 * r))
    NSColor(red: 0.05, green: 0.36, blue: 0.45, alpha: 1).setStroke(); inner.lineWidth = max(1, r * 0.05); inner.stroke()
    // ticks
    NSColor(red: 0.05, green: 0.36, blue: 0.45, alpha: 1).setStroke()
    for i in 0..<12 {
        let a = CGFloat(i) * .pi / 6
        let p = NSBezierPath()
        let r1 = r * 0.72, r2 = r * (i % 3 == 0 ? 0.58 : 0.64)
        p.move(to: NSPoint(x: cx + sin(a) * r1, y: cy + cos(a) * r1))
        p.line(to: NSPoint(x: cx + sin(a) * r2, y: cy + cos(a) * r2))
        p.lineWidth = max(1, r * (i % 3 == 0 ? 0.07 : 0.04)); p.lineCapStyle = .round; p.stroke()
    }
    // elapsed wedge + hand (about 20 minutes)
    let wedge = NSBezierPath()
    wedge.move(to: NSPoint(x: cx, y: cy))
    wedge.appendArc(withCenter: NSPoint(x: cx, y: cy), radius: r * 0.5, startAngle: 90, endAngle: 90 - 120, clockwise: true)
    wedge.close()
    NSColor(red: 0.98, green: 0.55, blue: 0.20, alpha: 0.9).setFill(); wedge.fill()
    let hand = NSBezierPath()
    hand.move(to: NSPoint(x: cx, y: cy))
    let ha = CGFloat.pi * 2 / 3
    hand.line(to: NSPoint(x: cx + sin(ha) * r * 0.64, y: cy + cos(ha) * r * 0.64))
    NSColor(red: 0.85, green: 0.30, blue: 0.10, alpha: 1).setStroke(); hand.lineWidth = max(1.5, r * 0.08); hand.lineCapStyle = .round; hand.stroke()
    NSColor(red: 0.85, green: 0.30, blue: 0.10, alpha: 1).setFill()
    NSBezierPath(ovalIn: NSRect(x: cx - r * 0.07, y: cy - r * 0.07, width: r * 0.14, height: r * 0.14)).fill()
    NSGraphicsContext.restoreGraphicsState()
    return rep.representation(using: .png, properties: [:])
}

for base in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let name = scale == 1 ? "icon_\(base)x\(base).png" : "icon_\(base)x\(base)@2x.png"
        if let data = render(base * scale) { try data.write(to: iconset.appendingPathComponent(name)) }
    }
}
let p = Process()
p.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
p.arguments = ["-c", "icns", iconset.path, "-o", out]
try p.run()
p.waitUntilExit()
try? FileManager.default.removeItem(at: iconset)
exit(p.terminationStatus)
