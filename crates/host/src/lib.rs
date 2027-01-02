//! Local desktop host facilities. Only the desktop process opens a workspace.
pub mod access;
pub mod backup;
pub mod decisions;
mod desktop;
pub mod files;
mod imports;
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

// The writer belongs to the local directory. Restoring a snapshot keeps
// its workspace UUID and heads but never adopts the other writer's identity.
pub fn check_writer(writer: &str, input: &serde_json::Value) -> Result<()> {
    if let Some(expected) = input.get("expected_writer_id") {
        ensure!(expected == writer, "workspace_changed");
    }
    Ok(())
}

pub fn local_command(
    db: &mut listcove_core::Workspace,
    root: &std::path::Path,
    op: &str,
    input: serde_json::Value,
) -> Result<serde_json::Value> {
    dispatch_local(db, root, op, input, false, chrono::Utc::now)
}

/// The actual WebView always enters here. Never infer this boundary from
/// fields in a request: dropping a field must not opt out of a check.
pub fn desktop_command(
    db: &mut listcove_core::Workspace,
    root: &std::path::Path,
    op: &str,
    input: serde_json::Value,
) -> Result<serde_json::Value> {
    desktop_command_with_clock(db, root, op, input, chrono::Utc::now)
}

/// Injected by the host, never read from the desktop command payload.
/// A second reading guards against midnight during file serialization.
pub fn desktop_command_with_clock(
    db: &mut listcove_core::Workspace,
    root: &std::path::Path,
    op: &str,
    input: serde_json::Value,
    now: impl FnMut() -> chrono::DateTime<chrono::Utc>,
) -> Result<serde_json::Value> {
    dispatch_local(db, root, op, input, true, now)
}

fn dispatch_local(
    db: &mut listcove_core::Workspace,
    root: &std::path::Path,
    op: &str,
    mut input: serde_json::Value,
    desktop: bool,
    now: impl FnMut() -> chrono::DateTime<chrono::Utc>,
) -> Result<serde_json::Value> {
    // A local host may adopt another workspace while a request is in flight.
    // Check the original target before file I/O or looking up a receipt.
    let ui_receipt = matches!(
        op,
        "save_task" | "create_list" | "create_tag" | "create_group"
    );
    // The desktop envelope is common to reads and writes. Strip it before
    // domain validation or idempotency hashing. Core and MCP calls don't use it.
    let bound = desktop
        && !matches!(
            op,
            "workspace_meta" | "list_timezones" | "desktop_clock" | "resolve_editor_time"
        );
    if bound
        || ui_receipt
        || matches!(
            op,
            "stats" | "preview_export" | "file_export" | "file_import" | "backup" | "save_view"
        )
        || input.get("expected_workspace_id").is_some()
        || input.get("expected_writer_id").is_some()
        || input.get("expected_lists").is_some()
        || input.get("expected_tags").is_some()
        || input.get("expected_category").is_some()
    {
        if bound {
            ensure!(
                input.get("expected_workspace_id").is_some()
                    && input.get("expected_writer_id").is_some(),
                "workspace_changed"
            );
        }
        check_writer(db.writer_id(), &input)?;
        let fields = input.as_object_mut().context("invalid_object")?;
        fields.remove("expected_writer_id");
        if let Some(expected) = fields.remove("expected_workspace_id") {
            ensure!(expected == db.workspace_id()?, "workspace_changed");
        }
        if op == "stats"
            && let Some(expected) = fields.remove("expected_revision")
        {
            ensure!(expected == db.sync_heads()?, "stale_version");
        }
        let evidence = desktop::Evidence::extract(fields, desktop);
        if desktop && ui_receipt {
            ensure!(
                fields.contains_key("idempotency_key"),
                "invalid_field: idempotency_key"
            );
        }
        // Replaying an existing receipt must not depend on a later rename.
        if ui_receipt && let Some(key) = fields.remove("idempotency_key") {
            return db.command_idempotent_checked(
                op,
                input,
                "ui",
                key.as_str().context("idempotency key")?,
                |db, args| evidence.check(db, op, args).map(|_| ()),
            );
        }
        if let Some(version) = evidence.check(db, op, &input)? {
            input["expected_list_version"] = version.into();
        }
    }
    if desktop {
        match op {
            "preview_export" | "file_export" if input["scope"] == "filter" => {
                ensure!(input["automatic_day"].is_boolean(), "export_scope_changed");
            }
            "prepare_import" | "check_import" | "finish_import" => {
                return imports::dispatch(db, op, &input);
            }
            "file_import" => {
                imports::dispatch(db, op, &input)?;
            }
            "restore_backup" => ensure!(
                input.get("expected_backup_sha256").is_some(),
                "invalid_field: expected_backup_sha256"
            ),
            _ => {}
        }
    }
    if matches!(op, "backup" | "restore_backup" | "add_attachment") {
        files::outside_workspace(
            std::path::Path::new(input["path"].as_str().context("choose a file")?),
            root,
        )?;
    }
    if op.starts_with("file_") {
        files::dispatch_with_clock(db, root, op, input, now)
    } else if op == "preview_export" {
        files::preview_export(db, input, now)
    } else if op == "stats" {
        files::stats(db, input)
    } else {
        db.command(op, input)
    }
}
