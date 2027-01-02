use anyhow::Result;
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
mod about;
mod notifications;
pub use about::version_line;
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
    checks: listcove_host::backup::Checks,
    decisions: listcove_host::decisions::Decisions,
    _ipc: ipc::LocalServer,
    local: Arc<Local>,
    // Immutable for this host, including across a join. Check it without
    // holding the database lock while entering the LAN service.
    writer: String,
    lan: Result<Lan, String>,
}
fn handle(
    state: &Desktop,
    window: &str,
    op: &str,
    input: Value,
    ticket: Option<&str>,
) -> Result<Value> {
    if matches!(op, "preview_backup" | "cancel_backup_preview") {
        return state
            .checks
            .dispatch(&state.local.db, &state.local.root, op, &input);
    }
    if op.starts_with("sync_") {
        listcove_host::check_writer(&state.writer, &input)?;
        return state
            .lan
            .as_ref()
            .map_err(|s| anyhow::anyhow!("{s}"))?
            .command(op, input);
    }
    if op.starts_with("reminder_") {
        let mut result = reminders::settings(
            &state.local.db,
            op,
            &input,
            notifications::authorize,
            notifications::permission,
            || notifications::deliver(&["ListCove · ✓".to_owned()]),
        )?;
        if op == "reminder_state" {
            result["last_error"] = json!(
                state
                    .local
                    .reminder_error
                    .lock()
                    .ok()
                    .and_then(|e| e.clone())
            );
        } else if op == "reminder_set" {
            let _ = state.local.wake.try_send(());
        }
        return Ok(result);
    }
    let restore = state
        .lan
        .as_ref()
        .ok()
        .filter(|_| op == "restore_backup")
        .map(Lan::guard_restore);
    let mut db = state.local.lock()?;
    if op.starts_with("ai_") {
        return access::settings(&mut db, op, input);
    }
    // Pure projection reads already sample heads under this lock. They
    // cannot cause a workspace notification.
    if matches!(op, "workspace_meta" | "search_tasks" | "stats") {
        return listcove_host::desktop_command(&mut db, &state.local.root, op, input);
    }
    // Permit bookkeeping under this same lock cannot change the document.
    if matches!(
        op,
        "window_checkpoint"
            | "output_checkpoint"
            | "acknowledge_action"
            | "begin_window"
            | "reserve_action"
            | "retire_action"
    ) {
        return state
            .decisions
            .dispatch(&mut db, window, op, input, ticket, |_, _| {
                anyhow::bail!("invalid_action")
            });
    }
    let before = db.sync_heads()?;
    let result = state
        .decisions
        .dispatch(&mut db, window, op, input, ticket, |db, input| {
            listcove_host::desktop_command(db, &state.local.root, op, input)
        })?;
    // The operation has already returned a committed receipt. A notification
    // probe failure cannot turn that receipt into a pre-commit refusal.
    let changed = !matches!(db.sync_heads(), Ok(h) if h == before);
    drop(db);
    drop(restore);
    if changed {
        state.local.changed();
    }
    Ok(result)
}
#[tauri::command]
async fn dispatch(
    window: tauri::WebviewWindow,
    state: State<'_, Arc<Desktop>>,
    op: String,
    input: Value,
    origin: Option<String>,
    ticket: Option<String>,
) -> Result<Value, Value> {
    let desktop = state.inner().clone();
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let result = handle(&desktop, &label, &op, input, ticket.as_deref())
            .map_err(|e| json!({"kind":"refused","message":format!("{e:#}")}))?;
        if matches!(op.as_str(), "ai_create" | "ai_grant" | "ai_revoke") {
            // Invalidate other views after commit, even if the issuing
            // view never receives its reply. Never broadcast credentials.
            let _ = desktop.local.app.emit("access-changed", origin);
        } else if op == "reminder_set" {
            let _ = desktop.local.app.emit("reminders-changed", origin);
        } else if matches!(
            op.as_str(),
            "sync_invite" | "sync_confirm" | "sync_remove" | "sync_join" | "restore_backup"
        ) {
            // Only identify the originating view, never send a ticket or QR.
            let _ = desktop.local.app.emit("invitation-changed", origin);
        }
        Ok(result)
    })
    .await
    .map_err(|e| json!({"kind":"unknown","message":e.to_string()}))?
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
    let writer = ws.writer_id().to_owned();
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
        checks: Default::default(),
        decisions: Default::default(),
        local,
        writer,
        lan,
        _ipc: ipc,
    }));
    Ok(())
}
pub fn desktop() -> tauri::Builder<tauri::Wry> {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = about::install_menu(builder);
    builder
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| start(app).map_err(Into::into))
        .invoke_handler(tauri::generate_handler![dispatch, about::build_info])
}
