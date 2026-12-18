import SwiftUI

struct RootView: View {
    @EnvironmentObject var model: AppModel
    @State private var tab = Tab.timer

    private enum Tab { case timer, entries, week, settings }

    var body: some View {
        if model.isConnected {
            TabView(selection: $tab) {
                TimerView().tabItem { Label("Timer", systemImage: "stopwatch") }.tag(Tab.timer)
                EntriesView().tabItem { Label("Entries", systemImage: "list.bullet") }.tag(Tab.entries)
                WeekView().tabItem { Label("Week", systemImage: "chart.bar") }.tag(Tab.week)
                SettingsView().tabItem { Label("Settings", systemImage: "gearshape") }.tag(Tab.settings)
            }
            .onChange(of: model.choosingTimerProject) { _, choosing in
                if choosing { tab = .timer }
            }
            .tint(Color.brand)
            .overlay(alignment: .top) {
                if let m = model.message {
                    Text(m).font(.footnote).padding(10).background(.thinMaterial, in: Capsule()).padding(.top, 4)
                        .task { try? await Task.sleep(for: .seconds(4)); model.message = nil }
                }
            }
        } else {
            ConnectView()
        }
    }
}
