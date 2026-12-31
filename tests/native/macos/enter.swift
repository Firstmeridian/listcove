import AppKit
import WebKit

// Deliver keyboard and mouse events to this WKWebView only. No global input.
final class Bridge: NSObject, WKScriptMessageHandler {
    private var latest: [String: Any] = [:]

    func timeout() {
        finish(["events": latest, "timeout": true], status: 3)
    }

    private func finish(_ result: [String: Any], status: Int32) -> Never {
        var trace = result
        trace["webkit"] = Bundle(for: WKWebView.self).object(forInfoDictionaryKey: "CFBundleVersion") ?? "unknown"
        guard let data = try? JSONSerialization.data(withJSONObject: trace) else { exit(6) }
        print(String(decoding: data, as: UTF8.self))
        exit(status)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "progress" {
            guard let events = message.body as? [String: Any] else { exit(5) }
            latest = events
            return
        }
        if message.name == "done" {
            guard let trace = message.body as? [String: Any] else { exit(5) }
            finish(trace, status: 0)
        }
        guard let web = message.webView, let window = web.window else { exit(4) }
        if message.name.hasPrefix("mouse") {
            guard let pos = message.body as? [Double], pos.count == 2 else { exit(6) }
            let point = NSPoint(x: pos[0], y: web.bounds.height - pos[1])
            for type in [NSEvent.EventType.leftMouseDown, NSEvent.EventType.leftMouseUp] {
                if message.name == "mouseDown" && type == .leftMouseUp { continue }
                if message.name == "mouseUp" && type == .leftMouseDown { continue }
                let event = NSEvent.mouseEvent(
                    with: type, location: point, modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                    context: nil, eventNumber: 1, clickCount: 1, pressure: 1)!
                if type == .leftMouseDown { web.mouseDown(with: event) } else { web.mouseUp(with: event) }
            }
            return
        }
        if message.name == "mark" {
            guard let client = web as? NSTextInputClient else { exit(7) }
            client.setMarkedText("候選", selectedRange: NSMakeRange(2, 0),
                                 replacementRange: NSMakeRange(NSNotFound, 0))
            return
        }
        let phase = message.body as? String
        let space = message.name == "space"
        let escape = message.name == "escape"
        let events: [NSEvent.EventType]
        switch phase {
        case "up": events = [.keyUp]
        case "down", "repeat": events = [.keyDown]
        default: events = [.keyDown, .keyUp]
        }
        let codes: [String: UInt16] = ["1": 18, "2": 19, "3": 20, "0": 29, "e": 14, "x": 7, "\u{7f}": 51]
        let code = codes[phase ?? ""]
        let text = code != nil ? phase! : space ? " " : escape ? "\u{1b}" : "\r"
        for type in events {
            let event = NSEvent.keyEvent(
                with: type, location: .zero, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                context: nil, characters: text, charactersIgnoringModifiers: text,
                isARepeat: phase == "repeat", keyCode: code ?? (space ? 49 : escape ? 53 : 36))!
            if type == .keyDown { web.keyDown(with: event) } else { web.keyUp(with: event) }
        }
    }
}

let app = NSApplication.shared
let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
let bridge = Bridge()
for name in ["press", "space", "escape", "mouse", "mouseDown", "mouseUp", "mark", "progress", "done"] {
    config.userContentController.add(bridge, name: name)
}
let script = try String(contentsOfFile: CommandLine.arguments[1], encoding: .utf8)
config.userContentController.addUserScript(
    WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true))
let rect = NSRect(x: 0, y: 0, width: 1120, height: 800)
let window = NSWindow(contentRect: rect, styleMask: .titled, backing: .buffered, defer: false)
let web = WKWebView(frame: rect, configuration: config)
window.contentView = web
if CommandLine.arguments.contains("--focus") {
    // Only the list tests need a real key window. The application must not
    // resume a suspended gesture if the user has left the window.
    app.setActivationPolicy(.accessory)
    window.title = "ListCove · WKWebView keyboard test"
    window.center()
    window.makeKeyAndOrderFront(nil)
    if #available(macOS 14.0, *) { app.activate() }
    else { app.activate(ignoringOtherApps: true) }
}
window.makeFirstResponder(web)
web.load(URLRequest(url: URL(string: CommandLine.arguments[2])!))
DispatchQueue.main.asyncAfter(deadline: .now() + 30) { bridge.timeout() }
app.run()
