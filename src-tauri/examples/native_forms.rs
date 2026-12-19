//! Installed-source WKWebView integration probe. The production binary contains no test commands.
use anyhow::{Context, Result, ensure};
use listcove_core::Workspace;
use listcove_host::access;
use serde_json::{Value, json};
use std::{
    io::Write,
    process::{Command, Stdio},
    sync::mpsc,
    time::{Duration, Instant},
};
use tauri::{Listener, webview::PageLoadEvent};

fn adapter(exe: &std::path::Path, token: &str, id: &str) -> Result<Value> {
    let mut child = Command::new(exe)
        .arg("--mcp")
        .env("LISTCOVE_TOKEN", token)
        .stdout(Stdio::piped())
        .stdin(Stdio::piped())
        .spawn()?;
    let mut pipe = child.stdin.take().unwrap();
    let leap = json!({"at":"2016-12-31T23:59:60Z","timezone":"UTC"});
    let inputs = [
        json!({"id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"Window acceptance","version":"1"}}}),
        json!({"method":"notifications/initialized"}),
        json!({"id":2,"method":"tools/call","params":{"name":"get_task","arguments":{"id":id}}}),
        json!({"id":3,"method":"tools/call","params":{"name":"create_tasks","arguments":{"tasks":[{"title":"ListCove MCP to window","notes":format!("MCP read native task {id}"),"list_id":"inbox","due":leap,"reminder":leap}],"idempotency_key":"window-roundtrip"}}}),
    ];
    for mut r in inputs {
        r["jsonrpc"] = json!("2.0");
        writeln!(pipe, "{r}")?;
    }
    drop(pipe);
    let out = child.wait_with_output()?;
    ensure!(out.status.success(), "stdio adapter failed");
    let rows: Vec<Value> = String::from_utf8(out.stdout)?
        .lines()
        .map(serde_json::from_str)
        .collect::<Result<_, _>>()?;
    ensure!(
        rows.len() == 3
            && rows[1]["result"]["structuredContent"]["id"] == id
            && rows[1]["result"]["structuredContent"]["title"] == "ListCove from native window"
            && rows[2]["result"]["structuredContent"]["object_ids"]
                .as_array()
                .is_some_and(|ids| ids.len() == 1),
        "MCP responses failed"
    );
    Ok(
        json!({"read_id":id,"read_title":rows[1]["result"]["structuredContent"]["title"],
        "created_id":rows[2]["result"]["structuredContent"]["object_ids"][0]}),
    )
}

enum Evidence {
    Mcp(Value),
    Webview(Value),
}

fn main() -> Result<()> {
    let root = listcove_host::directory()?;
    ensure!(
        std::env::var_os("LISTCOVE_WORKSPACE").is_some() && !root.exists(),
        "use a new isolated LISTCOVE_WORKSPACE path"
    );
    let exe = std::path::PathBuf::from(
        std::env::var_os("LISTCOVE_APP_BINARY").context("provide compiled listcove binary")?,
    );
    let mut ws = Workspace::open(&root)?;
    access::init(ws.connection())?;
    let client = access::settings(
        &mut ws,
        "ai_create",
        json!({"name":"native-window-acceptance"}),
    )?;
    access::settings(
        &mut ws,
        "ai_grant",
        json!({"id":client["id"],"tools":["create_tasks"],"list_ids":["inbox"]}),
    )?;
    let token = client["token"].as_str().unwrap().to_owned();
    drop(ws);
    let ctx = tauri::generate_context!();
    let app = listcove::desktop()
        .on_page_load(|view, event| {
            if event.event() == PageLoadEvent::Finished
                && view.label() == "main"
                && let Err(e) = view.eval(include_str!("native_forms.js"))
            {
                eprintln!("window probe: {e}");
            }
        })
        .build(ctx)?;
    let (send, receive) = mpsc::channel::<Result<Evidence>>();
    #[cfg(target_os = "macos")]
    {
        let handle = app.handle().clone();
        app.once("qc-open-about", move |event| {
            let lang = serde_json::from_str::<String>(event.payload()).unwrap();
            handle
                .run_on_main_thread(move || {
                    use objc2::MainThreadMarker;
                    use objc2_app_kit::NSApplication;
                    let app = NSApplication::sharedApplication(MainThreadMarker::new().unwrap());
                    let menu = app
                        .mainMenu()
                        .unwrap()
                        .itemAtIndex(0)
                        .unwrap()
                        .submenu()
                        .unwrap();
                    let title = menu.itemAtIndex(0).unwrap().title().to_string();
                    println!("Application menu: {title}");
                    assert_eq!(
                        title,
                        if lang == "zh-CN" {
                            "关于 ListCove"
                        } else {
                            "About ListCove"
                        }
                    );
                    menu.performActionForItemAtIndex(0);
                })
                .expect("open About from the macOS application menu");
        });
    }
    let adapter_send = send.clone();
    app.once("qc-form-created", move |event| {
        let id = serde_json::from_str::<String>(event.payload());
        std::thread::spawn(move || {
            let result = id
                .context("missing task ID")
                .and_then(|id| adapter(&exe, &token, &id))
                .map(Evidence::Mcp);
            let _ = adapter_send.send(result);
        });
    });
    app.once("qc-native-result", move |event| {
        let result = serde_json::from_str::<Value>(event.payload())
            .context("invalid DOM receipt")
            .and_then(|v| {
                ensure!(v["passed"] == true, "DOM action failed: {v}");
                Ok(Evidence::Webview(v))
            });
        let _ = send.send(result);
    });
    let handle = app.handle().clone();
    std::thread::spawn(move || {
        let run = (|| -> Result<Value> {
            let end = Instant::now() + Duration::from_secs(70);
            let mut webview = Value::Null;
            let mut mcp = Value::Null;
            while webview.is_null() || mcp.is_null() {
                match receive
                    .recv_timeout(end.saturating_duration_since(Instant::now()))
                    .context("desktop evidence timed out")??
                {
                    Evidence::Mcp(v) => mcp = v,
                    Evidence::Webview(v) => webview = v,
                }
            }
            ensure!(
                webview["form_task_id"] == mcp["read_id"]
                    && webview["mcp_task_id"] == mcp["created_id"],
                "DOM and MCP task identities differ"
            );
            Ok(json!({"passed":true,"webview":webview,"mcp":mcp}))
        })();
        let code = if run.is_ok() { 0 } else { 1 };
        let evidence = run.unwrap_or_else(|e| json!({"passed":false,"error":format!("{e:#}")}));
        println!("native_forms {evidence}");
        handle.exit(code);
    });
    app.run(|_, _| {});
    Ok(())
}
