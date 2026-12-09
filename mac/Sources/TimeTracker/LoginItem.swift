import Foundation
import ServiceManagement

enum LoginItem {
    static var isEnabled: Bool { SMAppService.mainApp.status == .enabled }
    static func set(_ on: Bool) throws {
        if on { if SMAppService.mainApp.status != .enabled { try SMAppService.mainApp.register() } }
        else { try SMAppService.mainApp.unregister() }
    }
}
