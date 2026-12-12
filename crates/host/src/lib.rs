//! Local desktop host facilities. Only the desktop process opens a workspace.
pub mod access;
pub mod files;
pub mod ipc;
pub mod reminders;
mod schema;
use anyhow::{Context, Result};
use directories::ProjectDirs;
use std::path::PathBuf;

pub fn directory() -> Result<PathBuf> {
    if let Some(dir) = std::env::var_os("LISTCOVE_WORKSPACE") {
        return Ok(PathBuf::from(dir));
    }
    Ok(ProjectDirs::from("org", "ListCove", "ListCove")
        .context("no local application directory")?
        .data_local_dir()
        .join("workspace"))
}

pub fn local_command(
    db: &mut listcove_core::Workspace,
    root: &std::path::Path,
    op: &str,
    mut input: serde_json::Value,
) -> Result<serde_json::Value> {
    if matches!(op, "backup" | "restore_backup" | "add_attachment") {
        files::outside_workspace(
            std::path::Path::new(input["path"].as_str().context("choose a file")?),
            root,
        )?;
    }
    if op.starts_with("file_") {
        files::dispatch(db, root, op, input)
    } else if op == "stats" {
        files::stats(db, input)
    } else if op == "save_task" && input.get("idempotency_key").is_some() {
        let key = input
            .as_object_mut()
            .unwrap()
            .remove("idempotency_key")
            .unwrap();
        db.command_idempotent(op, input, "ui", key.as_str().context("idempotency key")?)
    } else {
        db.command(op, input)
    }
}
