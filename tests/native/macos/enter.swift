import AppKit
import WebKit

// Deliver native Return or split Space events to this WKWebView only, without sending
// global keystrokes or changing the foreground application.
final class Bridge: NSObject, WKScriptMessageHandler {
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "done" {
            guard var trace = message.body as? [String: Any] else { exit(5) }
            trace["webkit"] = Bundle(for: WKWebView.self).object(forInfoDictionaryKey: "CFBundleVersion") ?? "unknown"
            guard let data = try? JSONSerialization.data(withJSONObject: trace) else { exit(6) }
            print(String(decoding: data, as: UTF8.self))
            exit(0)
        }
        guard let web = message.webView, let window = web.window else { exit(4) }
        let space = message.name == "space"
        let events: [NSEvent.EventType] = space
            ? [message.body as? String == "down" ? .keyDown : .keyUp]
            : [.keyDown, .keyUp]
        let text = space ? " " : "\r"
        for type in events {
            let event = NSEvent.keyEvent(
                with: type, location: .zero, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                context: nil, characters: text, charactersIgnoringModifiers: text,
                isARepeat: false, keyCode: space ? 49 : 36)!
            if type == .keyDown { web.keyDown(with: event) } else { web.keyUp(with: event) }
        }
    }
}

let app = NSApplication.shared
let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
let bridge = Bridge()
for name in ["press", "space", "done"] {
    config.userContentController.add(bridge, name: name)
}
let script = try String(contentsOfFile: CommandLine.arguments[1], encoding: .utf8)
config.userContentController.addUserScript(
    WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true))
let rect = NSRect(x: 0, y: 0, width: 1120, height: 800)
let window = NSWindow(contentRect: rect, styleMask: .titled, backing: .buffered, defer: false)
let web = WKWebView(frame: rect, configuration: config)
window.contentView = web
window.makeFirstResponder(web)
web.load(URLRequest(url: URL(string: CommandLine.arguments[2])!))
DispatchQueue.main.asyncAfter(deadline: .now() + 30) { exit(3) }
app.run()
