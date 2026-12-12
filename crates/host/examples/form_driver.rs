//! Test-only stdio transport for browser integration tests. Never bundled.
use anyhow::{Context, Result};
use listcove_core::Workspace;
use listcove_host::{access, ipc, local_command, reminders};
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, Write},
    path::PathBuf,
    sync::{Arc, Mutex},
};
fn main() -> Result<()> {
    let root = PathBuf::from(
        std::env::args_os()
            .nth(1)
            .context("isolated test workspace path required")?,
    );
    if root.as_os_str() == "--mcp" {
        return ipc::stdio(&listcove_host::directory()?);
    }
    let ws = Workspace::open(&root)?;
    access::init(ws.connection())?;
    reminders::init(ws.connection())?;
    let state = Arc::new(Mutex::new(ws));
    let mut mcp_server = None;
    let mut offline_snapshot = None;
    let mut stdout = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let request: Value = serde_json::from_str(&line?)?;
        let op = request["op"].as_str().context("missing op")?;
        let input = request["input"].clone();
        let mut ws = state.lock().unwrap();
        let result = match op {
            "test_prepare_peer" => {
                let tmp = tempfile::tempdir()?;
                let mut peer = Workspace::open(tmp.path())?;
                peer.join_workspace(&ws.workspace_id()?, &ws.sync_snapshot()?)?;
                for edit in input.as_array().context("expected peer edits")? {
                    peer.command(
                        edit["op"].as_str().context("missing op")?,
                        edit["input"].clone(),
                    )?;
                }
                offline_snapshot = Some(peer.sync_snapshot()?);
                Ok(json!({}))
            }
            "test_merge_peer" => {
                ws.sync_merge(offline_snapshot.as_deref().context("missing peer")?)?;
                Ok(json!({}))
            }
            "test_start_mcp" => {
                if mcp_server.is_none() {
                    let state = Arc::clone(&state);
                    mcp_server = Some(ipc::listen(
                        &root,
                        Arc::new(move |token, method, params| {
                            access::mcp(&mut state.lock().unwrap(), token, method, params)
                        }),
                    )?);
                }
                Ok(json!({}))
            }
            "reminder_state" => {
                reminders::state(ws.connection(), &ws.workspace_id()?, "unavailable")
            }
            "test_enable_local_reminders" => {
                let enabled = match input.get("enabled") {
                    Some(value) => value.as_bool().context("enabled must be a boolean")?,
                    None => true,
                };
                reminders::set(ws.connection(), &ws.workspace_id()?, enabled).map(|_| json!({}))
            }
            "test_delivery_receipt" => {
                let count: i64 = ws.connection().query_row(
                    "SELECT count(*) FROM reminder_sent WHERE workspace=? AND task=?",
                    [
                        ws.workspace_id()?,
                        input["id"].as_str().context("missing task ID")?.to_owned(),
                    ],
                    |r| r.get(0),
                )?;
                Ok(json!({"issued":count}))
            }
            _ if op.starts_with("ai_") => access::settings(&mut ws, op, input),
            _ => local_command(&mut ws, &root, op, input),
        };
        let reply = match result {
            Ok(v) => json!({"ok":v}),
            Err(e) => json!({"error":format!("{e:#}")}),
        };
        writeln!(stdout, "{reply}")?;
        stdout.flush()?;
    }
    Ok(())
}
