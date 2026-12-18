import AppKit
import Combine
import SwiftUI
import TimeTrackerCore

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSPopoverDelegate, NSWindowDelegate {
    let settings = AppSettings()
    lazy var store = TrackerStore(settings: settings)
    lazy var pomodoro = PomodoroController(store: store, settings: settings)
    let calendar = CalendarService()
    let shortcuts = ShortcutManager()
    lazy var idle = IdleMonitor(store: store, settings: settings)
    lazy var reminders = ReminderService(store: store, settings: settings)
    lazy var recorder = TimelineRecorder(settings: settings)
    lazy var updater = Updater(settings: settings)
    let commands = AppCommands()
    let settingsActions = SettingsActions()
    let manualModel = ManualEntryModel()

    private var statusItem: NSStatusItem!
    private var popover = NSPopover()
    private var desktopSignIn: DesktopSignIn?
    private let workSignInGeneration = WorkSignInGeneration()
    private var titleTimer: Timer?
    private var cancellables = Set<AnyCancellable>()
    private var windows: [String: NSWindow] = [:]
    private var autoGate = AutoTrackGate()

    // MARK: launch

    func applicationDidFinishLaunching(_ notification: Notification) {
        Notifier.shared.setUp()
        Notifier.shared.requestAuthorization()
        Notifier.shared.onAction = { [weak self] action, info in self?.handleNotificationAction(action, info) }

        wireCommands()
        setUpStatusItem()
        setUpPopover()
        showMainWindow()

        idle.onWake = { [weak self] in
            self?.store.pollNow()
            self?.reminders.rescheduleTrackReminder()
            self?.calendar.refresh()
        }
        idle.start()
        reminders.start()
        recorder.onSample = { [weak self] s in self?.autoTrack(s) }
        recorder.refresh()
        calendar.configure(enabled: settings.data.calendarEnabled)
        shortcuts.onToggle = { [weak self] in self?.toggleTimer() }
        shortcuts.onShow = { [weak self] in self?.showMainWindow() }
        applyShortcuts()
        _ = updater
        startCalendarReminders()

        store.$entries.receive(on: RunLoop.main).sink { [weak self] _ in self?.updateStatusTitle() }.store(in: &cancellables)
        settings.$data.dropFirst().receive(on: RunLoop.main).sink { [weak self] _ in
            self?.settingsDidChange()
        }.store(in: &cancellables)
        let t = Timer(timeInterval: 1, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.updateStatusTitle() } }
        RunLoop.main.add(t, forMode: .common)
        titleTimer = t
        updateStatusTitle()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showMainWindow()
        return false
    }

    func showMainWindow() {
        showWindow("main", title: "Time Tracker", size: NSSize(width: 660, height: 650)) {
            AnyView(PopoverView(store: store, settings: settings, pomodoro: pomodoro,
                                calendar: calendar, commands: commands, workspace: true))
        }
        windows["main"]?.contentMinSize = NSSize(width: 460, height: 420)
        windows["main"]?.delegate = self
        store.popoverOpen = true
    }

    // Bring alerts forward when the app is configured to run without a Dock icon.
    @discardableResult
    func runFrontAlert(_ alert: NSAlert) -> NSApplication.ModalResponse {
        let wasAccessory = NSApp.activationPolicy() == .accessory
        if wasAccessory { NSApp.setActivationPolicy(.regular) }
        NSApp.activate(ignoringOtherApps: true)
        alert.window.level = .modalPanel
        alert.window.center()
        let result = alert.runModal()
        if wasAccessory { applyDockPolicy() }
        return result
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        for url in urls {
            switch url.host?.lowercased() {
            case "work-sign-in": finishWorkSignIn(url)
            case "settings": showSettings()
            case "timeline": showTimeline()
            case "entries": showManualEntry(nil)
            case "show": showPopover()
            default: handleConnect(url)
            }
        }
    }

    // MARK: wiring

    private func wireCommands() {
        commands.openWorkspace = { [weak self] in self?.showMainWindow() }
        commands.openSettings = { [weak self] in self?.showSettings() }
        commands.openManualEntry = { [weak self] e in self?.showManualEntry(e) }
        commands.openCalendarEntry = { [weak self] title, start, end in
            self?.showManualEntry(nil)
            self?.manualModel.loadDraft(title, start: start, end: end)
        }
        store.showTimerDraft = { [weak self] in
            guard let self, !self.popover.isShown else { return }
            self.showMainWindow()
        }
        commands.openTimeline = { [weak self] in self?.showTimeline() }
        commands.openWebApp = { [weak self] in self?.openWebApp() }
        commands.checkForUpdates = { [weak self] in self?.updater.checkForUpdates() }
        commands.quit = { NSApp.terminate(nil) }
        commands.closePopover = { [weak self] in self?.popover.performClose(nil) }
        commands.enableCalendar = { [weak self] in self?.enableCalendar() }
        commands.startPomodoro = { [weak self] in self?.pomodoro.start() }
        commands.stopTimer = { [weak self] id in self?.stopTimer(id: id) }
        settingsActions.beginConnectionChange = { [weak self] in
            guard let self else { return { false } }
            return self.beginConnectionChange()
        }
        settingsActions.workSignIn = { [weak self] in self?.startWorkSignIn() }
        settingsActions.settingsChanged = { [weak self] in self?.settingsDidChange() }
        settingsActions.requestAccessibility = { [weak self] in
            self?.shortcuts.configure(enabled: true, toggle: self?.settings.data.toggleShortcut ?? .toggleDefault,
                                      show: self?.settings.data.showShortcut ?? .showDefault, prompt: true)
            if let u = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") { NSWorkspace.shared.open(u) }
        }
        settingsActions.enableCalendar = { [weak self] in self?.enableCalendar() }
        settingsActions.checkForUpdates = { [weak self] in self?.updater.checkForUpdates() }
    }

    private func enableCalendar() {
        Task { await calendar.enable() }
    }

    private func settingsDidChange() {
        applyDockPolicy()
        applyShortcuts()
        reminders.rescheduleTrackReminder()
        recorder.refresh()
        updater.applySettings()
        calendar.configure(enabled: settings.data.calendarEnabled)
        updateStatusTitle()
    }

    private var lastShortcutKey = ""
    private func applyShortcuts() {
        let d = settings.data
        let key = "\(d.shortcutsEnabled)|\(d.toggleShortcut)|\(d.showShortcut)"
        guard key != lastShortcutKey else { return }
        lastShortcutKey = key
        shortcuts.configure(enabled: d.shortcutsEnabled, toggle: d.toggleShortcut, show: d.showShortcut)
    }

    func applyDockPolicy() {
        let wanted: NSApplication.ActivationPolicy = settings.data.dockIconEnabled ? .regular : .accessory
        if NSApp.activationPolicy() != wanted { NSApp.setActivationPolicy(wanted) }
    }

    // MARK: status item & popover

    private func setUpStatusItem() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let b = statusItem.button {
            b.image = NSImage(systemSymbolName: "stopwatch", accessibilityDescription: "Time Tracker")
            b.imagePosition = .imageLeading
            b.target = self
            b.action = #selector(statusClicked(_:))
            b.sendAction(on: [.leftMouseUp, .rightMouseUp])
        }
    }

    private func setUpPopover() {
        popover.behavior = .transient
        popover.animates = false
        popover.delegate = self
        let view = PopoverView(store: store, settings: settings, pomodoro: pomodoro, calendar: calendar, commands: commands)
        popover.contentViewController = NSHostingController(rootView: view.font(TrackerTypography.body))
    }

    func updateStatusTitle() {
        guard let button = statusItem?.button else { return }
        let running = store.current
        let symbol = running == nil ? "stopwatch" : "stopwatch.fill"
        if button.image?.accessibilityDescription != "Time Tracker \(symbol)" {
            let img = NSImage(systemSymbolName: symbol, accessibilityDescription: "Time Tracker \(symbol)")
            img?.isTemplate = true
            button.image = img
        }
        let clock = running.map { " " + DurationFormat.hm($0.elapsed()) } ?? ""
        let description: String
        if let e = running, settings.data.showDescriptionInMenuBar, !e.description.isEmpty {
            description = "  " + (e.description.count > 24 ? String(e.description.prefix(24)) + "…" : e.description)
        } else {
            description = ""
        }
        if button.title != clock + description {
            let size = NSFont.systemFontSize
            let title = NSMutableAttributedString(string: clock, attributes: [.font: TrackerTypography.menuBarClock(size: size)])
            title.append(NSAttributedString(string: description, attributes: [.font: TrackerTypography.menuBarBody(size: size)]))
            button.attributedTitle = title
        }
        button.toolTip = running.map { "Tracking: \($0.description.isEmpty ? "(no description)" : $0.description)" } ?? "Time Tracker"
    }

    @objc private func statusClicked(_ sender: NSStatusBarButton) {
        let ev = NSApp.currentEvent
        if ev?.type == .rightMouseUp || ev?.modifierFlags.contains(.control) == true { showContextMenu(); return }
        if popover.isShown { popover.performClose(nil) } else { showPopover() }
    }

    func showPopover() {
        guard let button = statusItem.button else { return }
        if popover.isShown { return }
        store.pollNow()
        calendar.refresh()
        popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
        NSApp.activate(ignoringOtherApps: true)
        popover.contentViewController?.view.window?.makeKey()
    }

    private func showContextMenu() {
        let menu = NSMenu()
        menu.addItem(withTitle: "Start timer", action: #selector(menuStart), keyEquivalent: "").target = self
        if store.latestStopped != nil { menu.addItem(withTitle: "Continue latest", action: #selector(menuContinue), keyEquivalent: "").target = self }
        for entry in store.activeTimers {
            let title = entry.description.isEmpty ? "Untitled timer" : entry.description
            let item = menu.addItem(withTitle: "Stop \(title)", action: #selector(menuStop(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = entry.id
        }
        menu.addItem(.separator())
        menu.addItem(withTitle: "Open Time Tracker", action: #selector(menuWorkspace), keyEquivalent: "").target = self
        menu.addItem(withTitle: "Open web app", action: #selector(menuWeb), keyEquivalent: "").target = self
        menu.addItem(withTitle: "Manual entry…", action: #selector(menuManual), keyEquivalent: "").target = self
        menu.addItem(withTitle: "Timeline…", action: #selector(menuTimeline), keyEquivalent: "").target = self
        menu.addItem(withTitle: "Settings…", action: #selector(menuSettings), keyEquivalent: ",").target = self
        menu.addItem(withTitle: "Check for Updates…", action: #selector(menuUpdates), keyEquivalent: "").target = self
        menu.addItem(.separator())
        menu.addItem(withTitle: "Sync: \(store.syncState.label)", action: nil, keyEquivalent: "").isEnabled = false
        menu.addItem(withTitle: "Quit Time Tracker", action: #selector(menuQuit), keyEquivalent: "q").target = self
        statusItem.menu = menu
        statusItem.button?.performClick(nil)
        statusItem.menu = nil
    }
    @objc private func menuStop(_ item: NSMenuItem) {
        if let id = item.representedObject as? Int { stopTimer(id: id) }
    }
    @objc private func menuStart() { store.startTimer() }
    @objc private func menuContinue() { store.continueLatest() }
    @objc private func menuWorkspace() { showMainWindow() }
    @objc private func menuWeb() { openWebApp() }
    @objc private func menuManual() { showManualEntry(nil) }
    @objc private func menuTimeline() { showTimeline() }
    @objc private func menuSettings() { showSettings() }
    @objc private func menuUpdates() { updater.checkForUpdates() }
    @objc private func menuQuit() { NSApp.terminate(nil) }

    // MARK: windows

    private func showWindow(_ id: String, title: String, size: NSSize, content: () -> AnyView) {
        popover.performClose(nil)
        if let w = windows[id] {
            w.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true); return
        }
        let w = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.titled, .closable, .miniaturizable, .resizable],
                         backing: .buffered, defer: false)
        w.title = title
        let host = NSHostingController(rootView: content().font(TrackerTypography.body))
        host.sizingOptions = []  // keep the window at `size`; don't shrink to the content's minimum
        w.contentViewController = host
        w.setContentSize(size)
        w.isReleasedWhenClosed = false
        w.center()
        windows[id] = w
        w.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func showSettings() {
        showWindow("settings", title: "Time Tracker Settings", size: NSSize(width: 584, height: 484)) {
            AnyView(SettingsView(store: store, settings: settings, shortcuts: shortcuts, calendar: calendar, actions: settingsActions))
        }
    }

    func showManualEntry(_ entry: TTTimeEntry?) {
        if let entry {
            guard store.owns(entry) else { return }
            manualModel.load(entry, store: store)
        } else { manualModel.reset() }
        showWindow("manual", title: "Time entries", size: NSSize(width: 760, height: 480)) {
            AnyView(ManualEntryView(store: store, model: manualModel))
        }
    }

    func showTimeline() {
        showWindow("timeline", title: "Timeline", size: NSSize(width: 760, height: 500)) {
            AnyView(TimelineWindowView(store: store, settings: settings, recorder: recorder, commands: commands))
        }
    }

    func openWebApp() {
        if let u = store.webURL { NSWorkspace.shared.open(u) } else { showSettings() }
    }

    // MARK: popover delegate (live stream only while the window is open)

    func popoverDidShow(_ notification: Notification) { store.popoverOpen = true }
    func popoverDidClose(_ notification: Notification) {
        store.popoverOpen = windows["main"]?.isVisible == true
    }

    func windowWillClose(_ notification: Notification) {
        store.popoverOpen = popover.isShown
    }

    // MARK: actions

    func stopTimer(id: Int) {
        let account = store.accountGeneration
        Task {
            guard account == store.accountGeneration else { return }
            if let message = await store.stopTimerChecked(id: id) {
                guard account == store.accountGeneration else { return }
                NSApp.activate(ignoringOtherApps: true)
                let a = NSAlert()
                a.messageText = "The timer is still running"
                a.informativeText = message + "\n\nAdd the missing details to the running entry, then stop it again."
                a.alertStyle = .warning
                runFrontAlert(a)
                showPopover()
            }
        }
    }

    private var notifiedEvents = Set<String>()
    private var eventTimer: Timer?
    private func startCalendarReminders() {
        let t = Timer(timeInterval: 30, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.checkEventStarts() } }
        RunLoop.main.add(t, forMode: .common)
        eventTimer = t
    }

    private func checkEventStarts() {
        guard settings.data.calendarEnabled, settings.data.calendarStartReminder, calendar.authorized, store.isConnected else { return }
        let candidates = calendar.events.map { CalendarReminder.Candidate(id: $0.id, title: $0.title, start: $0.start) }
        for c in CalendarReminder.due(candidates, now: Date(), notified: notifiedEvents, timerRunning: store.current != nil) {
            notifiedEvents.insert(c.id)
            Notifier.shared.post(id: "event-\(c.id)", title: "Start tracking \(c.title)?", body: "Your calendar event is starting and no timer is running.",
                                 category: Notifier.Category.event, userInfo: ["title": c.title])
        }
    }

    func toggleTimer() {
        guard store.isConnected else { showPopover(); return }
        if let entry = store.current {
            stopTimer(id: entry.id)
        } else {
            let started = store.latestStopped != nil ? store.continueLatest() : store.startTimer()
            if started != nil {
                Notifier.shared.post(id: "toggle", title: "Timer started", body: store.current?.description ?? "", sound: false)
            }
        }
    }

    private func startWorkSignIn() {
        guard !store.isConnected else { return }
        do {
            let signIn = try DesktopSignIn()
            workSignInGeneration.advance()
            desktopSignIn = signIn
            if !NSWorkspace.shared.open(signIn.browserURL) {
                desktopSignIn = nil
                showWorkSignInError()
            }
        } catch {
            showWorkSignInError()
        }
    }

    private func finishWorkSignIn(_ url: URL) {
        guard let pending = desktopSignIn, let code = pending.code(from: url), !store.isConnected else { return }
        desktopSignIn = nil
        let remainsCurrent = workSignInGeneration.freshnessCheck()
        let isCurrent = { remainsCurrent() && !self.store.isConnected }
        Task {
            do {
                let token = try await pending.exchange(code: code)
                guard isCurrent() else { return }
                if let api = DesktopSignIn.api, try await store.connect(token: token, base: api, canConnect: isCurrent) {
                    showMainWindow()
                }
            } catch {
                if isCurrent() { showWorkSignInError() }
            }
        }
    }

    private func beginConnectionChange() -> () -> Bool {
        workSignInGeneration.advance()
        desktopSignIn = nil
        return workSignInGeneration.freshnessCheck()
    }

    private func showWorkSignInError() {
        let alert = NSAlert()
        alert.messageText = "Could not sign in"
        alert.informativeText = "Start sign-in again from the Time Tracker app."
        alert.alertStyle = .warning
        runFrontAlert(alert)
    }

    private func handleConnect(_ url: URL) {
        guard let link = ConnectLink(url: url) else { return }
        let base = link.base ?? URL(string: settings.data.serverURL)
        guard let base, base.host != nil else {
            let a = NSAlert(); a.messageText = "Missing server address"; a.informativeText = "The link did not include a server. Enter the server URL in Settings."
            runFrontAlert(a); showSettings(); return
        }
        let a = NSAlert()
        a.messageText = "Connect Time Tracker to \(base.host ?? base.absoluteString)?"
        a.informativeText = "This Mac will track time to the account that created the link. Only continue if you started this from your own Time Tracker web app."
        a.addButton(withTitle: "Connect"); a.addButton(withTitle: "Cancel")
        guard runFrontAlert(a) == .alertFirstButtonReturn else { return }
        let isCurrent = beginConnectionChange()
        Task {
            do {
                if try await store.connect(token: link.token, base: base, canConnect: isCurrent) {
                    showMainWindow()
                }
            } catch {
                guard isCurrent() else { return }
                let e = NSAlert(); e.messageText = "Could not connect"; e.informativeText = error.localizedDescription; e.alertStyle = .warning; runFrontAlert(e)
            }
        }
    }

    private func autoTrack(_ s: ActivitySample) {
        guard settings.data.autotrackerEnabled, store.isConnected,
              let rule = AutoTracker.match(appName: s.app, windowTitle: s.title, rules: settings.data.autotrackerRules),
              autoGate.shouldSuggest(rule, now: Date(), timerRunning: store.current != nil) else { return }
        let project = store.project(rule.projectId)?.name
        Notifier.shared.post(id: "autotrack-\(rule.id)", title: "Start tracking \(project ?? (rule.description.isEmpty ? rule.keyword : rule.description))?",
                             body: "You're working in \(s.app)" + (s.title.map { " – \($0)" } ?? ""),
                             category: Notifier.Category.autotrack, userInfo: ["keyword": rule.keyword])
    }

    private func handleNotificationAction(_ action: String, _ info: [AnyHashable: Any]) {
        switch action {
        case Notifier.Action.start: store.startTimer()
        case Notifier.Action.continueLatest: store.continueLatest()
        case Notifier.Action.snooze: reminders.snooze()
        case Notifier.Action.startRule:
            if let k = info["keyword"] as? String, let rule = settings.data.autotrackerRules.first(where: { $0.keyword == k }) {
                store.startTimer(DraftEntry(description: rule.description, projectId: rule.projectId))
            }
        case Notifier.Action.startEvent: store.startTimer(DraftEntry(description: info["title"] as? String ?? ""))
        case Notifier.Action.startBreak, Notifier.Action.startFocus: pomodoro.advance()
        default: showPopover()
        }
    }
}
