//! Installed-source WKWebView integration probe. The production binary contains no test commands.
use anyhow::{Context, Result, ensure};
use listcove_core::Workspace;
use listcove_host::access;
use serde_json::{Value, json};
use std::{
    io::Write,
    process::{Command, Stdio},
    sync::Arc,
    time::Duration,
};
use tauri::{Listener, webview::PageLoadEvent};

fn adapter(exe: &std::path::Path, token: &str, id: &str) -> Result<()> {
    let mut child = Command::new(exe)
        .arg("--mcp")
        .env("LISTCOVE_TOKEN", token)
        .stdout(Stdio::piped())
        .stdin(Stdio::piped())
        .spawn()?;
    let mut pipe = child.stdin.take().unwrap();
    let inputs = [
        json!({"id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"Window acceptance","version":"1"}}}),
        json!({"method":"notifications/initialized"}),
        json!({"id":2,"method":"tools/call","params":{"name":"get_task","arguments":{"id":id}}}),
        json!({"id":3,"method":"tools/call","params":{"name":"create_tasks","arguments":{"tasks":[{"title":"ListCove MCP to window","list_id":"inbox"}],"idempotency_key":"window-roundtrip"}}}),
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
            && rows[1]["result"]["structuredContent"]["title"] == "ListCove from native window"
            && rows[2]["result"]["structuredContent"]["object_ids"]
                .as_array()
                .is_some_and(|ids| ids.len() == 1),
        "MCP responses failed"
    );
    Ok(())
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
    let token = Arc::new(client["token"].as_str().unwrap().to_owned());
    drop(ws);
    let ctx = tauri::generate_context!();
    let app = listcove::desktop()
        .on_page_load(|view, event| {
            if event.event() == PageLoadEvent::Finished && view.label() == "main" {
                if let Err(e) = view.eval(include_str!("native_forms.js")) {
                    eprintln!("window probe: {e}");
                }
            }
        })
        .build(ctx)?;
    let handle = app.handle().clone();
    app.once("qc-form-created", move |e| {
        let tid = serde_json::from_str::<String>(e.payload());
        std::thread::spawn(move || {
            let r = tid
                .context("missing task id")
                .and_then(|id| adapter(&exe, &token, &id));
            if let Err(e) = r {
                eprintln!("native MCP: {e:#}");
                handle.exit(1);
            }
        });
    });
    let handle = app.handle().clone();
    app.once("qc-native-result", move |e| {
        let v: Value = serde_json::from_str(e.payload()).unwrap_or_default();
        println!("native_forms {v}");
        handle.exit(if v["passed"] == true { 0 } else { 1 });
    });
    let timeout = app.handle().clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(60));
        eprintln!("native forms timed out");
        timeout.exit(1);
    });
    app.run(|_, _| {});
    Ok(())
}
