// WindowServer bounds and AppKit process state require no Accessibility or screen capture.
import AppKit
import CoreGraphics

let args = CommandLine.arguments
guard args.count >= 2, let pid = Int32(args[1]),
      let running = NSRunningApplication(processIdentifier: pid) else { exit(1) }
let action = args.count > 2 ? args[2] : "window"
if action == "foreground-helper" {
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 340, height: 100),
                          styleMask: [.titled], backing: .buffered, defer: false)
    window.title = "ListCove · 后台提醒验收"
    window.center()
    window.makeKeyAndOrderFront(nil)
    app.activate(ignoringOtherApps: true)
    app.run()
    exit(0)
}
if action == "quit" {
    exit(running.terminate() ? 0 : 1)
}
var result: [String: Any] = ["pid": pid, "hidden": running.isHidden, "active": running.isActive,
                             "frontmost_pid": NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1]
if action == "window" {
    let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                            kCGNullWindowID) as? [[String: Any]] ?? []
    guard let bounds = windows.compactMap({ window -> [String: Double]? in
        guard window[kCGWindowOwnerPID as String] as? Int32 == pid,
              window[kCGWindowLayer as String] as? Int == 0,
              let bounds = window[kCGWindowBounds as String] as? [String: Double],
              bounds["Width", default: 0] >= 300, bounds["Height", default: 0] >= 300
        else { return nil }
        return bounds
    }).first else { exit(1) }
    result["width"] = bounds["Width"]
    result["height"] = bounds["Height"]
} else if action != "state" {
    exit(2)
}
print(String(decoding: try JSONSerialization.data(withJSONObject: result), as: UTF8.self))
