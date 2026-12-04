import AppKit
import ApplicationServices
import CoreGraphics
import CoreFoundation
import Foundation

// Read-only sampling. This process creates no NSApplication, window or event.
let workspace = NSWorkspace.shared
var baselineWindow: CFTypeRef?
let targetPid = CommandLine.arguments.count == 3 ? Int32(CommandLine.arguments[1]) : nil
let targetTitle = CommandLine.arguments.count == 3 ? CommandLine.arguments[2] : nil

func targetWindowSample() -> [String: Any] {
    guard let pid = targetPid, let title = targetTitle, AXIsProcessTrusted() else {
        return ["targetWindowStatus": "unavailable"]
    }
    let application = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(application, 0.25)
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(application, kAXWindowsAttribute as CFString, &value) == .success,
          let windows = value as? [AXUIElement] else { return ["targetWindowStatus": "unavailable"] }
    var matches: [AXUIElement] = []
    for window in windows {
        var actualTitle: CFTypeRef?
        if AXUIElementCopyAttributeValue(window, kAXTitleAttribute as CFString, &actualTitle) == .success,
           let text = actualTitle as? String,
           // Chrome may append its application name to the page title. The
           // unique test title and the owned process must still match once.
           text.contains(title) { matches.append(window) }
    }
    guard matches.count == 1 else { return ["targetWindowStatus": "unconfirmed", "targetMatches": matches.count] }
    var minimized: CFTypeRef?
    guard AXUIElementCopyAttributeValue(matches[0], kAXMinimizedAttribute as CFString, &minimized) == .success,
          let actual = minimized as? NSNumber else { return ["targetWindowStatus": "unavailable"] }
    return ["targetWindowStatus": "observed", "targetPid": pid, "targetMinimized": actual.boolValue]
}

func focusedWindowSample(pid: pid_t) -> [String: Any] {
    guard pid > 0, AXIsProcessTrusted() else {
        return ["focusedWindowStatus": "unavailable", "focusedWindowMatchesBaseline": NSNull()]
    }
    let application = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(application, 0.25)
    var value: CFTypeRef?
    let error = AXUIElementCopyAttributeValue(application, kAXFocusedWindowAttribute as CFString, &value)
    guard error == .success, let window = value,
          CFGetTypeID(window) == AXUIElementGetTypeID() else {
        return ["focusedWindowStatus": "unavailable", "focusedWindowMatchesBaseline": NSNull(),
                "focusedWindowError": error.rawValue]
    }
    // Keep the actual AX object alive and compare native element identity. No
    // window title, document text, synthetic window ID or input is collected.
    if baselineWindow == nil { baselineWindow = window }
    return ["focusedWindowStatus": "observed", "focusedWindowPid": pid,
            "focusedWindowMatchesBaseline": CFEqual(baselineWindow, window)]
}

while let command = readLine() {
    if command == "stop" { break }
    let fields = command.split(separator: " ")
    guard fields.count == 2, fields[0] == "sample" || fields[0] == "reset", let id = Int(fields[1]) else { continue }
    if fields[0] == "reset" { baselineWindow = nil }
    // readLine blocks the main run loop. Service workspace activation updates
    // before reading its cached frontmostApplication in this long-lived process.
    CFRunLoopRunInMode(.defaultMode, 0.002, false)
    let position = NSEvent.mouseLocation
    let frontmostPid = workspace.frontmostApplication?.processIdentifier ?? 0
    var sample: [String: Any] = [
        "id": id,
        "x": position.x,
        "y": position.y,
        "uptime": ProcessInfo.processInfo.systemUptime,
        "frontmostPid": frontmostPid,
        "hidMoves": CGEventSource.counterForEventType(.hidSystemState, eventType: .mouseMoved),
        "hidDrags": CGEventSource.counterForEventType(.hidSystemState, eventType: .leftMouseDragged)
    ]
    sample.merge(focusedWindowSample(pid: frontmostPid)) { _, current in current }
    if targetPid != nil { sample.merge(targetWindowSample()) { _, current in current } }
    if let data = try? JSONSerialization.data(withJSONObject: sample, options: [.sortedKeys]) {
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data([10]))
    }
}
