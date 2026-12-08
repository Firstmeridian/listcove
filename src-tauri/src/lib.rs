use anyhow::{Context, Result, bail, ensure};
use listcove_core::Workspace;
use listcove_host::{access, ipc, reminders};
use listcove_lan::{Lan, Replica, SnapshotFormat};
use serde_json::{Value, json};
use std::{
    io::Read,
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, State};
mod notifications;
pub use notifications::permission as notification_permission;

struct Local {
    db: Mutex<Workspace>,
    app: AppHandle,
    root: PathBuf,
    wake: std::sync::mpsc::SyncSender<()>,
    reminder_error: Mutex<Option<String>>,
}
impl Local {
    fn lock(&self) -> Result<MutexGuard<'_, Workspace>> {
        self.db
            .lock()
            .map_err(|_| anyhow::anyhow!("restart the workspace host"))
    }
    fn changed(&self) {
        let _ = self.wake.try_send(());
        let _ = self.app.emit("workspace-changed", ());
    }
}
impl Replica for Local {
    fn workspace_id(&self) -> Result<String> {
        self.lock()?.workspace_id()
    }
    fn heads(&self) -> Result<String> {
        self.lock()?.sync_heads()
    }
    fn snapshot(&self, format: SnapshotFormat, output: &mut std::fs::File) -> Result<String> {
        let ws = self.lock()?;
        match format {
            SnapshotFormat::Archive => ws.write_sync_archive(output)?,
            SnapshotFormat::Legacy => ws.write_legacy_snapshot(output)?,
        }
        ws.sync_heads()
    }
    fn merge(&self, input: &mut dyn Read) -> Result<()> {
        let mut ws = self.lock()?;
        let old = ws.sync_heads()?;
        ws.merge_sync_archive(input)?;
        let changed = ws.sync_heads()? != old;
        drop(ws);
        if changed {
            self.changed();
        }
        Ok(())
    }
    fn join(&self, wid: &str, input: &mut dyn Read) -> Result<()> {
        self.lock()?.join_sync_archive(wid, input)?;
        self.changed();
        Ok(())
    }
}
struct Desktop {
    _ipc: ipc::LocalServer,
    local: Arc<Local>,
    lan: Result<Lan, String>,
}
fn handle(state: &Desktop, op: &str, input: Value) -> Result<Value> {
    if op.starts_with("sync_") {
        return state
            .lan
            .as_ref()
            .map_err(|s| anyhow::anyhow!("{s}"))?
            .command(op, input);
    }
    if op == "reminder_set" && input["enabled"] == true {
        notifications::authorize()?;
    }
    let mut db = state.local.lock()?;
    let wid = db.workspace_id()?;
    if op.starts_with("ai_") {
        return access::settings(&mut db, op, input);
    }
    if op.starts_with("reminder_") {
        let conn = db.connection();
        // The desktop OS ultimately decides whether to present a submitted notification.
        let permission = notifications::permission();
        match op {
            "reminder_state" => {
                let mut result = reminders::state(conn, &wid, permission)?;
                result["last_error"] = json!(
                    state
                        .local
                        .reminder_error
                        .lock()
                        .ok()
                        .and_then(|e| e.clone())
                );
                return Ok(result);
            }
            "reminder_set" => {
                let enabled = input["enabled"].as_bool().context("enabled is required")?;
                reminders::set(conn, &wid, enabled)?;
                let _ = state.local.wake.try_send(());
                return reminders::state(conn, &wid, permission);
            }
            "reminder_test" => {
                ensure!(reminders::enabled(conn, &wid)?, "enable reminders first");
                notifications::deliver(&["ListCove · ✓".to_owned()])?;
                return Ok(json!({}));
            }
            _ => bail!("unknown reminder command"),
        }
    }
    let before = db.sync_heads()?;
    let result = listcove_host::local_command(&mut db, &state.local.root, op, input)?;
    let changed = db.sync_heads()? != before;
    drop(db);
    if changed {
        state.local.changed();
    }
    Ok(result)
}
#[tauri::command]
async fn dispatch(
    state: State<'_, Arc<Desktop>>,
    op: String,
    input: Value,
) -> Result<Value, String> {
    let desktop = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        handle(&desktop, &op, input).map_err(|e| format!("{e:#}"))
    })
    .await
    .map_err(|e| e.to_string())?
}
fn start(app: &mut tauri::App) -> Result<()> {
    notifications::setup();
    let root = listcove_host::directory()?;
    let mut directory = std::fs::DirBuilder::new();
    directory.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        directory.mode(0o700);
    }
    directory.create(&root)?;
    let ws = Workspace::open(&root)?;
    access::init(ws.connection())?;
    reminders::init(ws.connection())?;
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    let local = Arc::new(Local {
        db: Mutex::new(ws),
        app: app.handle().clone(),
        root: root.clone(),
        wake: tx,
        reminder_error: Mutex::default(),
    });
    let mcp = local.clone();
    let ipc = ipc::listen(
        &root,
        Arc::new(move |token, method, params| {
            let mut ws = mcp.lock()?;
            let before = ws.sync_heads()?;
            let result = access::mcp(&mut ws, token, method, params);
            let changed = ws.sync_heads()? != before;
            drop(ws);
            if changed {
                mcp.changed();
            }
            result
        }),
    )?;
    let lan = Lan::start(&root.join("device"), "0.0.0.0:0".parse()?, local.clone())
        .map_err(|e| format!("{e:#}"));
    let timer = local.clone();
    std::thread::spawn(move || {
        loop {
            let next = (|| -> Result<Option<i64>> {
                let ws = timer.lock()?;
                let wid = ws.workspace_id()?;
                let db = ws.connection();
                if !reminders::enabled(db, &wid)? {
                    return Ok(None);
                }
                reminders::tick(db, &wid, chrono::Utc::now(), notifications::deliver)?;
                reminders::next_deadline(db, &wid)
            })();
            if let Ok(mut status) = timer.reminder_error.lock() {
                let error = next.as_ref().err().map(|error| format!("{error:#}"));
                if error != *status
                    && let Some(message) = &error
                {
                    eprintln!("ListCove reminder: {message}");
                }
                *status = error;
            }
            let next =
                next.unwrap_or_else(|_| Some(chrono::Utc::now().timestamp_millis() + 60_000));
            match next {
                None => {
                    if rx.recv().is_err() {
                        break;
                    }
                }
                Some(at) => loop {
                    let remaining = at - chrono::Utc::now().timestamp_millis();
                    if remaining <= 0 {
                        break;
                    }
                    // Recheck the wall clock across sleep and clock adjustments without querying SQLite.
                    match rx.recv_timeout(Duration::from_millis(remaining.min(30_000) as u64)) {
                        Ok(()) => break,
                        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return,
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                    }
                },
            }
        }
    });
    app.manage(Arc::new(Desktop {
        local,
        lan,
        _ipc: ipc,
    }));
    Ok(())
}
pub fn desktop() -> tauri::Builder<tauri::Wry> {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| start(app).map_err(Into::into))
        .invoke_handler(tauri::generate_handler![dispatch])
}
