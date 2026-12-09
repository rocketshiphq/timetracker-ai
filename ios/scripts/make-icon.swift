// Renders the iPhone app icon (1024x1024, opaque, full-bleed: iOS applies its own mask).
// Same stopwatch design as the Mac icon (mac/scripts/make-icon.swift).
// Usage: swift scripts/make-icon.swift [TimeTracker/Assets.xcassets/AppIcon.appiconset/AppIcon.png]
import AppKit

let out = CommandLine.arguments.count > 1 ? CommandLine.arguments[1]
    : "TimeTracker/Assets.xcassets/AppIcon.appiconset/AppIcon.png"
let px = 1024
let s = CGFloat(px)
guard let cg = CGContext(data: nil, width: px, height: px, bitsPerComponent: 8, bytesPerRow: 0,
                         space: CGColorSpace(name: CGColorSpace.sRGB)!,
                         bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { exit(1) }
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(cgContext: cg, flipped: false)
let rect = NSRect(x: 0, y: 0, width: s, height: s)
NSGradient(colors: [NSColor(red: 0.04, green: 0.30, blue: 0.40, alpha: 1),
                    NSColor(red: 0.10, green: 0.62, blue: 0.62, alpha: 1)])?.draw(in: rect, angle: 70)

let cx = rect.midX, cy = rect.midY - rect.height * 0.03
let r = rect.width * 0.30
let teal = NSColor(red: 0.05, green: 0.36, blue: 0.45, alpha: 1)
let red = NSColor(red: 0.85, green: 0.30, blue: 0.10, alpha: 1)
NSColor.white.withAlphaComponent(0.95).setFill()
NSBezierPath(roundedRect: NSRect(x: cx - r * 0.18, y: cy + r + r * 0.05, width: r * 0.36, height: r * 0.22), xRadius: r * 0.06, yRadius: r * 0.06).fill()
NSBezierPath(roundedRect: NSRect(x: cx - r * 0.34, y: cy + r + r * 0.24, width: r * 0.68, height: r * 0.16), xRadius: r * 0.08, yRadius: r * 0.08).fill()
NSColor.white.withAlphaComponent(0.97).setFill()
NSBezierPath(ovalIn: NSRect(x: cx - r, y: cy - r, width: 2 * r, height: 2 * r)).fill()
let inner = NSBezierPath(ovalIn: NSRect(x: cx - r * 0.86, y: cy - r * 0.86, width: 1.72 * r, height: 1.72 * r))
teal.setStroke(); inner.lineWidth = r * 0.05; inner.stroke()
for i in 0..<12 {
    let a = CGFloat(i) * .pi / 6
    let p = NSBezierPath()
    let r1 = r * 0.72, r2 = r * (i % 3 == 0 ? 0.58 : 0.64)
    p.move(to: NSPoint(x: cx + sin(a) * r1, y: cy + cos(a) * r1))
    p.line(to: NSPoint(x: cx + sin(a) * r2, y: cy + cos(a) * r2))
    p.lineWidth = r * (i % 3 == 0 ? 0.07 : 0.04); p.lineCapStyle = .round; p.stroke()
}
let wedge = NSBezierPath()
wedge.move(to: NSPoint(x: cx, y: cy))
wedge.appendArc(withCenter: NSPoint(x: cx, y: cy), radius: r * 0.5, startAngle: 90, endAngle: 90 - 120, clockwise: true)
wedge.close()
NSColor(red: 0.98, green: 0.55, blue: 0.20, alpha: 0.9).setFill(); wedge.fill()
let hand = NSBezierPath()
hand.move(to: NSPoint(x: cx, y: cy))
let ha = CGFloat.pi * 2 / 3
hand.line(to: NSPoint(x: cx + sin(ha) * r * 0.64, y: cy + cos(ha) * r * 0.64))
red.setStroke(); hand.lineWidth = r * 0.08; hand.lineCapStyle = .round; hand.stroke()
red.setFill()
NSBezierPath(ovalIn: NSRect(x: cx - r * 0.07, y: cy - r * 0.07, width: r * 0.14, height: r * 0.14)).fill()
NSGraphicsContext.restoreGraphicsState()

guard let image = cg.makeImage() else { exit(1) }
let rep = NSBitmapImageRep(cgImage: image)
try rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: out))
