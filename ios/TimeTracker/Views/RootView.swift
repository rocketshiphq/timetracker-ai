import SwiftUI

struct RootView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        if model.isConnected {
            TabView {
                TimerView().tabItem { Label("Timer", systemImage: "stopwatch") }
                EntriesView().tabItem { Label("Entries", systemImage: "list.bullet") }
                WeekView().tabItem { Label("Week", systemImage: "chart.bar") }
                SettingsView().tabItem { Label("Settings", systemImage: "gearshape") }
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
