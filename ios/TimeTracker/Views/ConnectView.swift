import SwiftUI
import TimeTrackerCore

struct ConnectView: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.openURL) private var openURL
    @State private var server = ConnectInput.defaultServer?.absoluteString ?? ""
    @State private var token = ""
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    VStack(alignment: .leading, spacing: 10) {
                        Image(systemName: "stopwatch.fill").font(.largeTitle).foregroundStyle(Color.brand)
                        Text("Time Tracker").font(.title.bold())
                        Text("Connect this phone to your Time Tracker account. Open the web app, go to Profile and tap Connect phone; it brings you straight back here.")
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 6)
                    if let webURL {
                        Button {
                            openURL(webURL)
                        } label: { Label("Open web app to connect", systemImage: "safari").frame(maxWidth: .infinity) }
                            .buttonStyle(.borderedProminent).tint(Color.brand)
                            .accessibilityIdentifier("openWebApp")
                    }
                }
                Section {
                    TextField("Server URL", text: $server)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                        .accessibilityIdentifier("serverField")
                    SecureField("API token", text: $token)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                        .accessibilityIdentifier("tokenField")
                    Button { Task { await connectManually() } } label: {
                        HStack { Text("Connect"); if busy { ProgressView() } }.frame(maxWidth: .infinity)
                    }
                    .disabled(busy || token.isEmpty)
                    .accessibilityIdentifier("connectButton")
                } header: { Text("Or paste a token") } footer: {
                    if let error { Text(error).foregroundStyle(.red) }
                    else { Text("Create a personal API token on the web Profile page. It is stored in the Keychain.") }
                }
            }
            .navigationTitle("Connect")
            .navigationBarTitleDisplayMode(.inline)
        }
    }

    /// The organization's web app settings page; nil (button hidden) when no web URL is configured.
    private var webURL: URL? {
        ConnectInput.webBase.flatMap { URL(string: $0.absoluteString + "/app/settings") }
    }

    private func connectManually() async {
        switch ConnectInput.manual(server: server, token: token) {
        case .failure(let f): error = f.localizedDescription
        case .success(let (url, tok)):
            busy = true; error = nil
            do { try await model.connect(baseURL: url, token: tok) }
            catch { self.error = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription }
            busy = false
        }
    }
}
