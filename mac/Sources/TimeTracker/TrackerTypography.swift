import AppKit
import CoreText
import OSLog
import SwiftUI

enum TrackerTypography {
    private enum Face: String, CaseIterable {
        case display = "Spectral-Medium"
        case displaySemibold = "Spectral-SemiBold"
        case body = "OpenSans-Regular"
        case bodySemibold = "OpenSans-SemiBold"
        case mono = "IBMPlexMono-Medium"
    }

    private static let logger = Logger(subsystem: Bundle.main.bundleIdentifier ?? "TimeTracker", category: "Typography")

    static func registerFonts() {
        let bundle: Bundle?
        if Bundle.main.bundleURL.pathExtension == "app" {
            bundle = Bundle.main.url(forResource: "TimeTracker_TimeTracker", withExtension: "bundle")
                .flatMap { Bundle(url: $0) }
        } else {
            bundle = .module
        }
        guard let bundle else {
            logger.error("Missing typography resource bundle")
            return
        }

        for face in Face.allCases {
            guard let url = bundle.url(forResource: face.rawValue, withExtension: "ttf", subdirectory: "Fonts") else {
                logger.error("Missing font resource: \(face.rawValue, privacy: .public)")
                continue
            }
            var error: Unmanaged<CFError>?
            if !CTFontManagerRegisterFontsForURL(url as CFURL, .process, &error) {
                let description = error?.takeRetainedValue().localizedDescription ?? "Unknown error"
                logger.error("Could not register \(face.rawValue, privacy: .public): \(description, privacy: .public)")
            }
        }
    }

    static let body = Font.custom(Face.body.rawValue, size: 13, relativeTo: .body)
    static let callout = Font.custom(Face.body.rawValue, size: 12, relativeTo: .callout)
    static let caption = Font.custom(Face.body.rawValue, size: 11, relativeTo: .caption)
    static let captionSmall = Font.custom(Face.body.rawValue, size: 10, relativeTo: .caption2)
    static let captionSemibold = Font.custom(Face.bodySemibold.rawValue, size: 11, relativeTo: .caption)

    static let title = Font.custom(Face.displaySemibold.rawValue, size: 22, relativeTo: .title2)
    static let heading = Font.custom(Face.displaySemibold.rawValue, size: 14, relativeTo: .headline)
    static let sectionHeading = Font.custom(Face.display.rawValue, size: 14, relativeTo: .headline)

    static func mono(_ size: CGFloat = 13, relativeTo style: Font.TextStyle = .body) -> Font {
        .custom(Face.mono.rawValue, size: size, relativeTo: style)
    }

    static func menuBarBody(size: CGFloat) -> NSFont {
        NSFont(name: Face.body.rawValue, size: size) ?? .systemFont(ofSize: size)
    }

    static func menuBarClock(size: CGFloat) -> NSFont {
        NSFont(name: Face.mono.rawValue, size: size) ?? .monospacedDigitSystemFont(ofSize: size, weight: .regular)
    }
}
