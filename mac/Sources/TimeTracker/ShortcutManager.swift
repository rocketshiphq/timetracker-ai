import AppKit
import ApplicationServices
import Foundation

/// Global shortcuts through an Accessibility-gated CGEvent tap (same approach as Jot). Two bindings:
/// toggle timer and show popover. When Accessibility is not granted, shortcuts still work while the app is active.
@MainActor
final class ShortcutManager: ObservableObject {
    @Published private(set) var isActive = false
    @Published private(set) var needsAccessibility = false

    private var tap: CFMachPort?
    private var source: CFRunLoopSource?
    private var localMonitor: Any?
    private var retryTimer: Timer?
    private var toggle: KeyChord?
    private var show: KeyChord?
    var onToggle: (() -> Void)?
    var onShow: (() -> Void)?

    func configure(enabled: Bool, toggle: KeyChord, show: KeyChord, prompt: Bool = false) {
        teardown()
        retryTimer?.invalidate(); retryTimer = nil
        guard enabled else { needsAccessibility = false; return }
        self.toggle = toggle.isValid ? toggle : nil
        self.show = show.isValid ? show : nil
        installLocalMonitor()
        if !AXIsProcessTrusted() {
            needsAccessibility = true
            if prompt {
                let opts = ["AXTrustedCheckOptionPrompt" as CFString: true] as CFDictionary
                _ = AXIsProcessTrustedWithOptions(opts)
            }
            // Pick it up as soon as the user grants access in System Settings.
            let t = Timer(timeInterval: 3, repeats: true) { [weak self] timer in
                MainActor.assumeIsolated {
                    guard let self else { timer.invalidate(); return }
                    if AXIsProcessTrusted() { timer.invalidate(); self.retryTimer = nil; self.installTap() }
                }
            }
            RunLoop.main.add(t, forMode: .common)
            retryTimer = t
            return
        }
        installTap()
    }

    private func match(keyCode: UInt16, flags: NSEvent.ModifierFlags, isRepeat: Bool) -> (() -> Void)?? {
        let f = flags.intersection([.control, .option, .shift, .command])
        for (chord, action) in [(toggle, onToggle), (show, onShow)] {
            guard let chord, chord.keyCode == keyCode, chord.flags == f else { continue }
            return isRepeat ? .some(nil) : .some(action)
        }
        return nil
    }

    private func installTap() {
        needsAccessibility = false
        let mask = CGEventMask(1) << CGEventType.keyDown.rawValue
        guard let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .defaultTap, eventsOfInterest: mask, callback: { _, type, event, context in
            guard let context else { return Unmanaged.passUnretained(event) }
            return MainActor.assumeIsolated {
                let me = Unmanaged<ShortcutManager>.fromOpaque(context).takeUnretainedValue()
                if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
                    if let t = me.tap { CGEvent.tapEnable(tap: t, enable: true) }
                    return Unmanaged.passUnretained(event)
                }
                guard type == .keyDown else { return Unmanaged.passUnretained(event) }
                let result = me.match(keyCode: UInt16(event.getIntegerValueField(.keyboardEventKeycode)),
                                       flags: NSEvent.ModifierFlags(rawValue: UInt(event.flags.rawValue)),
                                       isRepeat: event.getIntegerValueField(.keyboardEventAutorepeat) != 0)
                guard let result else { return Unmanaged.passUnretained(event) }
                if let action = result { DispatchQueue.main.async { action() } }
                return nil   // consume
            }
        }, userInfo: Unmanaged.passUnretained(self).toOpaque()) else {
            needsAccessibility = true
            return
        }
        self.tap = tap
        if let src = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0) {
            source = src
            CFRunLoopAddSource(CFRunLoopGetMain(), src, .commonModes)
        }
        CGEvent.tapEnable(tap: tap, enable: true)
        isActive = true
    }

    private func installLocalMonitor() {
        localMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self, let result = self.match(keyCode: event.keyCode, flags: event.modifierFlags, isRepeat: event.isARepeat) else { return event }
            if let action = result { action() }
            return nil
        }
    }

    private func teardown() {
        if let localMonitor { NSEvent.removeMonitor(localMonitor); self.localMonitor = nil }
        if let tap { CGEvent.tapEnable(tap: tap, enable: false); CFMachPortInvalidate(tap) }
        if let source { CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes) }
        tap = nil; source = nil; isActive = false
    }
}

enum KeyChordRecorder {
    /// Converts a key-down event to a chord, or nil if it lacks a command/control/option modifier.
    static func chord(from event: NSEvent) -> KeyChord? {
        let flags = event.modifierFlags.intersection([.command, .control, .option, .shift])
        let special: [UInt16: String] = [49: "Space", 36: "↩", 48: "⇥", 51: "⌫", 123: "←", 124: "→", 125: "↓", 126: "↑",
                                         122: "F1", 120: "F2", 99: "F3", 118: "F4", 96: "F5", 97: "F6", 98: "F7", 100: "F8", 101: "F9", 109: "F10", 103: "F11", 111: "F12"]
        let label = special[event.keyCode] ?? event.charactersIgnoringModifiers?.uppercased() ?? ""
        guard !label.isEmpty else { return nil }
        let c = KeyChord(keyCode: event.keyCode, modifiers: flags.rawValue, label: label)
        return c.isValid ? c : nil
    }
}
