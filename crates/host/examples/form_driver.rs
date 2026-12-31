//! Test-only stdio transport for browser integration tests. Never bundled.
use anyhow::{Context, Result};
use listcove_core::Workspace;
use listcove_host::{access, ipc, local_command, reminders};
use listcove_lan::{Lan, Replica, SnapshotFormat};
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, Read, Write},
    path::PathBuf,
    sync::{Arc, Mutex},
};

// Only sync tests start sockets. As on the desktop, one lock protects the
// shared workspace whether a request came from the UI, MCP or a peer.
struct Local(Arc<Mutex<Workspace>>);

impl Replica for Local {
    fn workspace_id(&self) -> Result<String> {
        self.0.lock().unwrap().workspace_id()
    }
    fn heads(&self) -> Result<String> {
        self.0.lock().unwrap().sync_heads()
    }
    fn snapshot(&self, format: SnapshotFormat, out: &mut std::fs::File) -> Result<String> {
        let ws = self.0.lock().unwrap();
        match format {
            SnapshotFormat::Archive => ws.write_sync_archive(out)?,
            SnapshotFormat::Legacy => ws.write_legacy_snapshot(out)?,
        }
        ws.sync_heads()
    }
    fn merge(&self, input: &mut dyn Read) -> Result<()> {
        self.0.lock().unwrap().merge_sync_archive(input)
    }
    fn join(&self, wid: &str, input: &mut dyn Read) -> Result<()> {
        self.0.lock().unwrap().join_sync_archive(wid, input)
    }
}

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
    let decisions = listcove_host::decisions::Decisions::default();
    let checks = listcove_host::backup::Checks::default();
    let mut lan = None;
    let mut mcp_server = None;
    let mut offline_snapshot = None;
    let mut stdout = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let request: Value = serde_json::from_str(&line?)?;
        let op = request["op"].as_str().context("missing op")?;
        let input = request["input"].clone();
        let restore = lan
            .as_ref()
            .filter(|_| op == "restore_backup")
            .map(Lan::guard_restore);
        let mut ws = state.lock().unwrap();
        let result = match op {
            _ if op.starts_with("sync_") => {
                let checked = listcove_host::check_writer(ws.writer_id(), &input);
                drop(ws);
                drop(restore);
                checked.and_then(|()| {
                    if lan.is_none() {
                        lan = Some(Lan::start(
                            &root.join("device"),
                            "127.0.0.1:0".parse()?,
                            Arc::new(Local(state.clone())),
                        )?);
                    }
                    lan.as_ref().unwrap().command(op, input)
                })
            }
            _ if op.starts_with("reminder_") => {
                drop(ws);
                reminders::settings(
                    &state,
                    op,
                    &input,
                    || Ok(()),
                    || "unavailable",
                    || anyhow::bail!("no notification service in the form driver"),
                )
            }
            // Age only the synthetic pending job. The real desktop command,
            // receipt lookup and wall clock continue to enforce the expiry.
            "test_age_pending_import" if request["desktop"] != true => {
                let count = ws.connection().execute(
                    "UPDATE pending_import SET created=created-8*86400 WHERE job=?",
                    [input["job_id"].as_str().context("missing job ID")?],
                )?;
                Ok(json!({"aged":count}))
            }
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
            "preview_backup" | "cancel_backup_preview" => {
                drop(ws);
                checks.dispatch(&state, &root, op, &input)
            }
            _ if request["desktop"] == true => decisions.dispatch(
                &mut ws,
                request["window"].as_str().unwrap_or("main"),
                op,
                input,
                request["ticket"].as_str(),
                |ws, input| {
                    if let Some(instant) = request["test_now"].as_str() {
                        let now = instant.parse()?;
                        listcove_host::desktop_command_with_clock(ws, &root, op, input, || now)
                    } else {
                        listcove_host::desktop_command(ws, &root, op, input)
                    }
                },
            ),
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
