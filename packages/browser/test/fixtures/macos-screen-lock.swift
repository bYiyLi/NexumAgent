import CoreGraphics
import Foundation

// Read-only diagnostic signals, not a public macOS lock-state API. Notifications
// are corroboration only; never post one and never invoke a lock/unlock action.
final class ScreenLockObserver: NSObject {
    var lockedEvents = 0
    var unlockedEvents = 0
    var stopped = false

    func consoleLocked() -> Bool? {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/sbin/ioreg")
        process.arguments = ["-n", "Root", "-d1", "-a"]
        let output = Pipe()
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
            let bytes = output.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            guard process.terminationStatus == 0,
                  let value = try PropertyListSerialization.propertyList(from: bytes, options: [], format: nil) as? [String: Any]
            else { return nil }
            return value["IOConsoleLocked"] as? Bool
        } catch { return nil }
    }

    func emit(id: Int? = nil, event: String? = nil) {
        let session = CGSessionCopyCurrentDictionary() as? [String: Any]
        var facts: [String: Any] = [
            "uptime": ProcessInfo.processInfo.systemUptime,
            "ioConsoleLocked": consoleLocked() as Any? ?? NSNull(),
            "sessionLocked": session?["CGSSessionScreenIsLocked"] as? Bool as Any? ?? NSNull(),
            "lockedEvents": lockedEvents,
            "unlockedEvents": unlockedEvents
        ]
        if let id = id { facts["id"] = id }
        if let event = event { facts["event"] = event }
        if let data = try? JSONSerialization.data(withJSONObject: facts, options: [.sortedKeys]) {
            FileHandle.standardOutput.write(data)
            FileHandle.standardOutput.write(Data([10]))
        }
    }

    @objc func locked(_ notification: Notification) { lockedEvents += 1; emit(event: "screenIsLocked") }
    @objc func unlocked(_ notification: Notification) { unlockedEvents += 1; emit(event: "screenIsUnlocked") }
}

let observer = ScreenLockObserver()
let center = DistributedNotificationCenter.default()
center.addObserver(observer, selector: #selector(ScreenLockObserver.locked(_:)), name: NSNotification.Name("com.apple.screenIsLocked"), object: nil, suspensionBehavior: .deliverImmediately)
center.addObserver(observer, selector: #selector(ScreenLockObserver.unlocked(_:)), name: NSNotification.Name("com.apple.screenIsUnlocked"), object: nil, suspensionBehavior: .deliverImmediately)
let timer = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { _ in observer.emit() }
DispatchQueue.global().async {
    while let command = readLine() {
        if command == "stop" { DispatchQueue.main.async { observer.stopped = true }; return }
        let parts = command.split(separator: " ")
        if parts.count == 2, parts[0] == "sample", let id = Int(parts[1]) {
            DispatchQueue.main.async { observer.emit(id: id) }
        }
    }
    DispatchQueue.main.async { observer.stopped = true }
}
observer.emit(event: "observerReady")
while !observer.stopped { RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.1)) }
timer.invalidate()
center.removeObserver(observer)
