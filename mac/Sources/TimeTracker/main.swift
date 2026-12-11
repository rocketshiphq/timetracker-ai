import AppKit

MainActor.assumeIsolated {
    let app = NSApplication.shared
    TrackerTypography.registerFonts()
    let delegate = AppDelegate()
    app.delegate = delegate
    delegate.applyDockPolicy()
    withExtendedLifetime(delegate) { app.run() }
}
