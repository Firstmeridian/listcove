//! Local desktop host facilities. Only the desktop process opens a workspace.
pub mod access;
pub mod files;
pub mod ipc;
pub mod reminders;
mod schema;
use anyhow::{Context, Result, ensure};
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
    // A local host may adopt another workspace while a request is in flight.
    // Check the original target before file I/O or looking up a receipt.
    let ui_receipt = matches!(
        op,
        "save_task" | "create_list" | "create_tag" | "create_group"
    );
    let scoped = matches!(op, "stats" | "preview_export" | "file_export");
    if ui_receipt || scoped || matches!(op, "file_import" | "backup" | "save_view") {
        let fields = input.as_object_mut().context("invalid_object")?;
        if let Some(expected) = fields.remove("expected_workspace_id") {
            ensure!(expected == db.workspace_id()?, "workspace_changed");
        }
        // Restoring the same snapshot into a new installation retains the
        // workspace UUID and document heads, but not this local writer.
        if scoped && let Some(expected) = fields.remove("expected_writer_id") {
            ensure!(expected == db.writer_id(), "workspace_changed");
        }
        if op == "stats"
            && let Some(expected) = fields.remove("expected_revision")
        {
            ensure!(expected == db.sync_heads()?, "stale_version");
        }
        if ui_receipt && let Some(key) = fields.remove("idempotency_key") {
            return db.command_idempotent(
                op,
                input,
                "ui",
                key.as_str().context("idempotency key")?,
            );
        }
    }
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
    } else {
        db.command(op, input)
    }
}
