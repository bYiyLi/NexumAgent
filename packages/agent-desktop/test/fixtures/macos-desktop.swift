import AppKit

// The oracle reads native control state. Command files are used only for setup
// and restoration, never to manufacture a desktop action's expected result.
let arguments = CommandLine.arguments
let stateURL = URL(fileURLWithPath: arguments[1])
let commandURL = URL(fileURLWithPath: arguments[2])

final class PointerView: NSView {
    var events: [[String: Any]] = []
    override var acceptsFirstResponder: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.systemBlue.withAlphaComponent(0.15).setFill()
        bounds.fill()
        let text = "Pointer target"
        text.draw(at: NSPoint(x: 16, y: 24), withAttributes: [.font: NSFont.systemFont(ofSize: 16)])
    }
    func record(_ name: String, _ event: NSEvent) {
        events.append(["type": name, "clickCount": event.clickCount,
                       "x": event.locationInWindow.x, "y": event.locationInWindow.y])
        if events.count > 100 { events.removeFirst() }
    }
    override func mouseDown(with event: NSEvent) { window?.makeFirstResponder(self); record("down", event) }
    override func mouseUp(with event: NSEvent) { record("up", event) }
    override func rightMouseDown(with event: NSEvent) { record("rightDown", event); super.rightMouseDown(with: event) }
    override func rightMouseUp(with event: NSEvent) { record("rightUp", event) }
    override func mouseDragged(with event: NSEvent) { record("drag", event) }
    override func scrollWheel(with event: NSEvent) {
        events.append(["type": "wheel", "dx": event.scrollingDeltaX, "dy": event.scrollingDeltaY])
    }
    override func keyDown(with event: NSEvent) { events.append(["type": "keyDown", "keyCode": event.keyCode]) }
    override func keyUp(with event: NSEvent) { events.append(["type": "keyUp", "keyCode": event.keyCode]) }
}

final class Branch: NSObject {
    let name: String
    let children: [Branch]
    init(_ name: String, _ children: [Branch] = []) { self.name = name; self.children = children }
}

final class Fixture: NSObject, NSApplicationDelegate, NSWindowDelegate, NSOutlineViewDataSource, NSOutlineViewDelegate {
    let window = NSWindow(contentRect: NSRect(x: 120, y: 120, width: 660, height: 560),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    let button = NSButton(title: "Run fixture action", target: nil, action: nil)
    let field = NSTextField(string: "Fixture initial text")
    let checkbox = NSButton(checkboxWithTitle: "Fixture checkbox", target: nil, action: nil)
    let popup = NSPopUpButton()
    let label = NSTextField(labelWithString: "Fixture ready")
    let pointer = PointerView()
    let outline = NSOutlineView()
    let scroll = NSScrollView()
    let rows = [Branch("Expandable group", [Branch("Child one"), Branch("Child two")])]
    var clickCount = 0
    var lastCommandId = ""
    var commandError: String? = nil
    var imageEvidence: [String: Any] = [:]
    var sequence = 0
    var timer: Timer?
    var originalClipboard: [[NSPasteboard.PasteboardType: Data]]?
    var originalApplication: NSRunningApplication?
    var initialClipboardChange = 0

    func applicationDidFinishLaunching(_ notification: Notification) {
        originalApplication = NSWorkspace.shared.frontmostApplication
        window.title = "Nexum Desktop Fixture"
        window.identifier = NSUserInterfaceItemIdentifier("nexum-fixture-window")
        window.delegate = self
        window.setFrameAutosaveName("")
        let content = window.contentView!
        func place(_ view: NSView, _ frame: NSRect, _ identifier: String, _ label: String? = nil) {
            view.frame = frame
            view.setAccessibilityIdentifier(identifier)
            if let label { view.setAccessibilityLabel(label) }
            content.addSubview(view)
        }
        button.target = self; button.action = #selector(runAction)
        place(button, NSRect(x: 20, y: 500, width: 220, height: 30), "fixture-button")
        place(label, NSRect(x: 260, y: 505, width: 360, height: 22), "fixture-status")
        place(field, NSRect(x: 20, y: 450, width: 400, height: 28), "fixture-text", "Fixture text")
        place(checkbox, NSRect(x: 20, y: 410, width: 230, height: 28), "fixture-check")
        popup.addItems(withTitles: ["Alpha", "Beta", "Gamma"])
        place(popup, NSRect(x: 270, y: 410, width: 170, height: 28), "fixture-choice", "Fixture choice")
        place(pointer, NSRect(x: 20, y: 305, width: 580, height: 80), "fixture-pointer", "Pointer target")
        pointer.setAccessibilityElement(true)
        pointer.setAccessibilityRole(.group)
        outline.addTableColumn(NSTableColumn(identifier: NSUserInterfaceItemIdentifier("fixture-column")))
        outline.outlineTableColumn = outline.tableColumns[0]
        outline.headerView = nil
        outline.dataSource = self; outline.delegate = self
        outline.setAccessibilityIdentifier("fixture-tree")
        scroll.documentView = outline; scroll.hasVerticalScroller = true
        place(scroll, NSRect(x: 20, y: 190, width: 260, height: 90), "fixture-tree-scroll", "Fixture tree")
        outline.reloadData()
        let text = NSTextView(frame: NSRect(x: 0, y: 0, width: 280, height: 1200))
        text.string = (1...60).map { "Scrollable row \($0)" }.joined(separator: "\n")
        text.isEditable = false
        text.setAccessibilityIdentifier("fixture-scroll-text")
        let longScroll = NSScrollView(frame: NSRect(x: 310, y: 20, width: 290, height: 250))
        longScroll.hasVerticalScroller = true; longScroll.documentView = text
        longScroll.setAccessibilityIdentifier("fixture-scroll")
        longScroll.setAccessibilityLabel("Fixture scroll")
        content.addSubview(longScroll)
        let menu = NSMenu(title: "Fixture")
        menu.addItem(withTitle: "Fixture menu action", action: #selector(runAction), keyEquivalent: "")
        pointer.menu = menu
        field.menu = menu
        if arguments.contains("--headed") {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        } else {
            window.orderBack(nil)
        }
        window.contentView?.display()
        window.displayIfNeeded()
        timer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in self?.tick() }
        tick()
    }

    @objc func runAction(_ sender: Any?) { clickCount += 1; label.stringValue = "Fixture action verified \(clickCount)"; tick() }
    func outlineView(_ outlineView: NSOutlineView, numberOfChildrenOfItem item: Any?) -> Int {
        (item as? Branch)?.children.count ?? rows.count
    }
    func outlineView(_ outlineView: NSOutlineView, child index: Int, ofItem item: Any?) -> Any {
        ((item as? Branch)?.children ?? rows)[index]
    }
    func outlineView(_ outlineView: NSOutlineView, isItemExpandable item: Any) -> Bool { !(item as! Branch).children.isEmpty }
    func outlineView(_ outlineView: NSOutlineView, objectValueFor tableColumn: NSTableColumn?, byItem item: Any?) -> Any? { (item as? Branch)?.name }
    func windowWillClose(_ notification: Notification) { NSApp.terminate(nil) }

    func saveClipboard() {
        let pasteboard = NSPasteboard.general
        originalClipboard = pasteboard.pasteboardItems?.map { item in
            Dictionary(uniqueKeysWithValues: item.types.compactMap { type in item.data(forType: type).map { (type, $0) } })
        } ?? []
        initialClipboardChange = pasteboard.changeCount
    }
    func restoreClipboard() {
        guard let originalClipboard else { return }
        let pasteboard = NSPasteboard.general
        let items = originalClipboard.map { values -> NSPasteboardItem in
            let item = NSPasteboardItem()
            for (type, data) in values { item.setData(data, forType: type) }
            return item
        }
        pasteboard.clearContents(); pasteboard.writeObjects(items)
        self.originalClipboard = nil
    }
    func processCommand() {
        guard let bytes = try? Data(contentsOf: commandURL),
              let command = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any],
              let id = command["id"] as? String, id != lastCommandId else { return }
        lastCommandId = id; commandError = nil
        switch command["action"] as? String {
        case "query": break
        case "reset":
            clickCount = 0; field.stringValue = "Fixture initial text"; checkbox.state = .off
            popup.selectItem(at: 0); outline.collapseItem(nil, collapseChildren: true)
            pointer.events = []; label.stringValue = "Fixture ready"
        case "clipboardBackup": saveClipboard()
        case "clipboardRestore": restoreClipboard()
        case "inspectImage":
            guard let path = command["path"] as? String,
                  let bytes = try? Data(contentsOf: URL(fileURLWithPath: path)),
                  let image = NSBitmapImageRep(data: bytes),
                  let region = command["region"] as? [String: Int],
                  let expected = command["rgb"] as? [Int], expected.count == 3 else {
                commandError = "Invalid pixel oracle input"; return
            }
            let minX = max(0, region["x"] ?? 0)
            let minY = max(0, region["y"] ?? 0)
            let maxX = min(image.pixelsWide, minX + (region["width"] ?? 0))
            let maxY = min(image.pixelsHigh, minY + (region["height"] ?? 0))
            var matching = 0
            if maxX > minX && maxY > minY {
                for y in minY..<maxY {
                    for x in minX..<maxX {
                        guard let color = image.colorAt(x: x, y: y)?.usingColorSpace(.sRGB) else { continue }
                        let values = [color.redComponent, color.greenComponent, color.blueComponent].map { Int(($0 * 255).rounded()) }
                        if zip(values, expected).allSatisfy({ abs($0 - $1) <= 5 }) { matching += 1 }
                    }
                }
            }
            imageEvidence = ["matchingPixels": matching, "width": image.pixelsWide, "height": image.pixelsHigh]
        case "close": window.close()
        default: commandError = "Unknown fixture setup action"
        }
    }
    func tick() {
        processCommand()
        sequence += 1
        let bounds = window.frame
        let first = window.firstResponder
        let editor = first as? NSTextView
        let selectedRange = editor?.selectedRange() ?? NSRange(location: 0, length: 0)
        let state: [String: Any] = [
            "ready": true, "pid": ProcessInfo.processInfo.processIdentifier,
            "windowTitle": window.title, "sequence": sequence, "lastCommandId": lastCommandId,
            "commandError": commandError as Any? ?? NSNull(), "clickCount": clickCount,
            "text": field.stringValue, "checked": checkbox.state == .on,
            "selected": popup.titleOfSelectedItem ?? "", "expanded": outline.isItemExpanded(rows[0]),
            "selectionStart": selectedRange.location, "selectionLength": selectedRange.length,
            "mouseEvents": pointer.events, "keyEvents": pointer.events.filter { ($0["type"] as? String)?.hasPrefix("key") == true },
            "width": bounds.width, "height": bounds.height, "x": bounds.minX, "y": bounds.minY,
            "windowState": window.isMiniaturized ? "minimized" : window.isZoomed ? "maximized" : "normal",
            "imageEvidence": imageEvidence,
            "frontmostPid": NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0,
            "physicalPointer": ["x": NSEvent.mouseLocation.x, "y": NSEvent.mouseLocation.y],
            "shiftHeld": CGEventSource.flagsState(.combinedSessionState).contains(.maskShift),
            "leftMouseHeld": NSEvent.pressedMouseButtons & 1 != 0,
            "clipboardSaved": originalClipboard != nil
        ]
        if let data = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]) { try? data.write(to: stateURL, options: .atomic) }
    }
    func applicationWillTerminate(_ notification: Notification) {
        timer?.invalidate(); restoreClipboard()
        if NSWorkspace.shared.frontmostApplication?.processIdentifier == ProcessInfo.processInfo.processIdentifier {
            originalApplication?.activate(options: [])
        }
    }
}
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let fixture = Fixture()
app.delegate = fixture
app.run()
