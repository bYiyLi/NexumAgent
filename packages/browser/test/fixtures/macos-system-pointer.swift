import AppKit
import CoreGraphics
import CoreFoundation
import Foundation

// Read-only sampling. This process creates no NSApplication, window or event.
let workspace = NSWorkspace.shared
while let command = readLine() {
    if command == "stop" { break }
    let fields = command.split(separator: " ")
    guard fields.count == 2, fields[0] == "sample", let id = Int(fields[1]) else { continue }
    // readLine blocks the main run loop. Service workspace activation updates
    // before reading its cached frontmostApplication in this long-lived process.
    CFRunLoopRunInMode(.defaultMode, 0.002, false)
    let position = NSEvent.mouseLocation
    let sample: [String: Any] = [
        "id": id,
        "x": position.x,
        "y": position.y,
        "uptime": ProcessInfo.processInfo.systemUptime,
        "frontmostPid": workspace.frontmostApplication?.processIdentifier ?? 0,
        "hidMoves": CGEventSource.counterForEventType(.hidSystemState, eventType: .mouseMoved),
        "hidDrags": CGEventSource.counterForEventType(.hidSystemState, eventType: .leftMouseDragged)
    ]
    if let data = try? JSONSerialization.data(withJSONObject: sample, options: [.sortedKeys]) {
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data([10]))
    }
}
