//! The coordinator is owned by the process. Both local writes and committed
//! remote merges wake it. Timers reference the current projected intent.
use anyhow::{Context, Result, bail, ensure};
use chrono::{DateTime, Utc};
use listcove_core::Workspace;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::sync::Mutex;

const ELIGIBLE: &str = "kind='task' AND json_extract(body,'$.reminder_due_ms') IS NOT NULL
    AND json_extract(body,'$.state')='open' AND json_extract(body,'$.deleted') IS NOT 1";
const DUE: &str = "json_extract(body,'$.reminder_due_ms')";
const UNSENT: &str = "NOT EXISTS(SELECT 1 FROM reminder_sent WHERE workspace=?1 AND task=object.id
    AND intent=json_extract(object.body,'$.reminder_revision'))";
pub fn init(db: &Connection) -> Result<()> {
    // Desktop commands cannot outlive the single write host. Keep a
    // per-workspace revision only on its connection, out of backups and sync.
    db.execute_batch("CREATE TEMP TABLE IF NOT EXISTS reminder_pref_version(workspace TEXT PRIMARY KEY, revision INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS reminder_pref(workspace TEXT PRIMARY KEY, enabled INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS reminder_sent(workspace TEXT,task TEXT,intent TEXT, PRIMARY KEY(workspace,task,intent));")?;
    db.execute_batch(&format!(
        "CREATE INDEX IF NOT EXISTS host_due_reminder_v2 ON object({DUE}) WHERE {ELIGIBLE}"
    ))?;
    Ok(())
}
pub fn enabled(db: &Connection, workspace: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT COALESCE((SELECT enabled FROM reminder_pref WHERE workspace=?),0)",
        [workspace],
        |row| row.get(0),
    )?)
}
fn revision(db: &Connection, wid: &str) -> Result<i64> {
    Ok(db.query_row(
        "SELECT COALESCE((SELECT revision FROM reminder_pref_version WHERE workspace=?),0)",
        [wid],
        |row| row.get(0),
    )?)
}
pub fn set(db: &Connection, workspace: &str, enabled: bool) -> Result<()> {
    let tx = db.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO reminder_pref VALUES(?,?) ON CONFLICT(workspace) DO UPDATE SET enabled=excluded.enabled",
        params![workspace,enabled],
    )?;
    tx.execute(
        "INSERT INTO reminder_pref_version VALUES(?,1) ON CONFLICT(workspace) DO UPDATE SET revision=revision+1",
        [workspace],
    )?;
    tx.commit()?;
    Ok(())
}

/// Check the displayed workspace before any OS operation. A permission
/// dialog may stay open while this host adopts a different workspace.
pub fn settings(
    db: &Mutex<Workspace>,
    op: &str,
    input: &Value,
    authorize: impl FnOnce() -> Result<()>,
    permission: impl FnOnce() -> &'static str,
    test_notification: impl FnOnce() -> Result<()>,
) -> Result<Value> {
    let lock = || {
        db.lock()
            .map_err(|_| anyhow::anyhow!("restart the workspace host"))
    };
    let ws = lock()?;
    let wid = ws.workspace_id()?;
    if let Some(expected) = input.get("expected_workspace_id") {
        ensure!(expected == &wid, "workspace_changed");
    }
    let check = |ws: &Workspace| -> Result<()> {
        crate::check_writer(ws.writer_id(), input)?;
        if op == "reminder_set" || op == "reminder_test" {
            ensure!(
                input["expected_revision"].as_i64() == Some(revision(ws.connection(), &wid)?),
                "reminder_changed"
            );
        }
        Ok(())
    };
    check(&ws)?;
    let update = match op {
        "reminder_state" => None,
        "reminder_set" => Some(input["enabled"].as_bool().context("enabled is required")?),
        "reminder_test" => {
            ensure!(enabled(ws.connection(), &wid)?, "enable reminders first");
            test_notification()?;
            return Ok(json!({}));
        }
        _ => bail!("unknown reminder command"),
    };
    drop(ws);
    if update == Some(true) {
        authorize()?;
    }
    let permission = permission();
    let ws = lock()?;
    ensure!(ws.workspace_id()? == wid, "workspace_changed");
    check(&ws)?;
    if let Some(value) = update {
        set(ws.connection(), &wid, value)?;
    }
    state(ws.connection(), &wid, permission)
}

pub fn next_deadline(db: &Connection, workspace: &str) -> Result<Option<i64>> {
    Ok(db
        .query_row(
            &format!(
                "SELECT {DUE} FROM object
        WHERE {ELIGIBLE} AND {UNSENT} ORDER BY {DUE} LIMIT 1"
            ),
            [workspace],
            |r| r.get(0),
        )
        .optional()?)
}
pub fn tick(
    db: &Connection,
    workspace: &str,
    now: DateTime<Utc>,
    deliver: impl FnOnce(&[String]) -> Result<()>,
) -> Result<usize> {
    if !enabled(db, workspace)? {
        return Ok(0);
    }
    let mut stmt = db.prepare_cached(&format!(
        "SELECT id,json_extract(body,'$.title'),json_extract(body,'$.reminder_revision')
        FROM object WHERE {ELIGIBLE} AND {DUE} <= ?2 AND {UNSENT} ORDER BY {DUE}, id"
    ))?;
    let rows = stmt
        .query_map(params![workspace, now.timestamp_millis()], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if rows.is_empty() {
        return Ok(0);
    }
    let titles = rows.iter().map(|r| r.1.clone()).collect::<Vec<_>>();
    deliver(&titles)?;
    let tx = db.unchecked_transaction()?;
    for (id, _, intent) in &rows {
        tx.execute(
            "INSERT OR IGNORE INTO reminder_sent VALUES(?,?,?)",
            params![workspace, id, intent],
        )?;
    }
    tx.commit()?;
    Ok(rows.len())
}
pub fn state(db: &Connection, wid: &str, perm: &str) -> Result<Value> {
    Ok(
        json!({"revision":revision(db,wid)?,"enabled":enabled(db,wid)?,"platform":std::env::consts::OS,"permission":perm,"lifecycle":"while_running"}),
    )
}
