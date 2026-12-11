// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "TimeTracker",
    // iOS is supported by the TimeTrackerCore library only (used by ios/); the executable target is macOS.
    platforms: [.macOS(.v14), .iOS(.v17)],
    products: [
        .executable(name: "TimeTracker", targets: ["TimeTracker"]),
        .library(name: "TimeTrackerCore", targets: ["TimeTrackerCore"]),
    ],
    dependencies: [
        // In-app auto-updates (Sparkle 2, EdDSA-signed appcast). See docs/RELEASING.md.
        .package(url: "https://github.com/sparkle-project/Sparkle", from: "2.7.0"),
    ],
    targets: [
        // Pure logic (Foundation only): models, API client, offline queue, idle decisions, reminders,
        // pomodoro, autotracker rules, timeline aggregation. Fully unit-tested.
        .target(name: "TimeTrackerCore", path: "Sources/TimeTrackerCore"),
        // The macOS menu bar app (AppKit + SwiftUI shell).
        .executableTarget(
            name: "TimeTracker",
            dependencies: [
                "TimeTrackerCore",
                .product(name: "Sparkle", package: "Sparkle"),
            ],
            path: "Sources/TimeTracker",
            resources: [.copy("Fonts")],
            linkerSettings: [
                // build.sh embeds Sparkle.framework in Contents/Frameworks.
                .unsafeFlags(["-Xlinker", "-rpath", "-Xlinker", "@executable_path/../Frameworks"]),
                .linkedFramework("AppKit"),
                .linkedFramework("ServiceManagement"),
                .linkedFramework("ApplicationServices"),
                .linkedFramework("EventKit"),
                .linkedFramework("UserNotifications"),
                .linkedFramework("Network"),
                .linkedFramework("Security"),
            ]
        ),
        .testTarget(
            name: "TimeTrackerCoreTests",
            dependencies: ["TimeTrackerCore"],
            path: "Tests/TimeTrackerCoreTests",
            resources: [.copy("Fixtures")]
        ),
    ],
    swiftLanguageModes: [.v5]
)
