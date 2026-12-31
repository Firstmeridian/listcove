//! Exercise the writer's actual desktop boundary. Dropping a receipt here
//! cannot manufacture or undo a task, history event or initialization slot.
use anyhow::Result;
use listcove_core::Workspace;
use listcove_host::desktop_command;
use serde_json::{Value, json};
use std::{fs, path::Path};

fn owner(ws: &Workspace) -> Result<Value> {
    Ok(json!({"expected_workspace_id":ws.workspace_id()?,"expected_writer_id":ws.writer_id()}))
}

fn job(ws: &Workspace, bytes: &[u8]) -> Result<Value> {
    use sha2::{Digest, Sha256};
    let mut args = owner(ws)?;
    args["digest"] = json!(format!("{:x}", Sha256::digest(bytes)));
    Ok(args)
}

fn fixture(folder: &Path) -> Result<Vec<u8>> {
    let mut source = Workspace::open(&folder.join("source"))?;
    source.command(
        "save_task",
        json!({"task":{"title":"First","notes":"original"}}),
    )?;
    Ok(serde_json::to_vec_pretty(
        &source.command("export_json", json!({"scope":"all"}))?,
    )?)
}

#[test]
fn a_completed_import_is_locally_recoverable_even_after_the_source_disappears() -> Result<()> {
    let folder = tempfile::tempdir()?;
    let root = folder.path().join("destination");
    let bytes = fixture(folder.path())?;
    let path = folder.path().join("private title.json");
    fs::write(&path, &bytes)?;
    let mut ws = Workspace::open(&root)?;
    let call = |ws: &mut Workspace, op, args| desktop_command(ws, &root, op, args);
    let owner = owner(&ws)?;
    let mut args = job(&ws, &bytes)?;
    let mut other = job(&ws, &bytes)?;
    let before = ws.sync_heads()?;
    let pending = call(&mut ws, "prepare_import", args.clone())?;
    args["job_id"] = pending["job_id"].clone();
    assert_eq!(call(&mut ws, "prepare_import", args.clone())?, pending);
    assert!(pending["result"].is_null());
    assert!(!pending.to_string().contains("private title"));
    assert_eq!(
        call(&mut ws, "prepare_import", other.clone())
            .unwrap_err()
            .to_string(),
        "import_job_changed"
    );
    args["path"] = json!(path);
    fs::write(&path, b"not JSON")?;
    assert_eq!(
        call(&mut ws, "file_import", args.clone())
            .unwrap_err()
            .to_string(),
        "file changed since preview"
    );
    fs::write(&path, &bytes)?;
    let mut stale = args.clone();
    stale["digest"] = json!("0".repeat(64));
    assert!(call(&mut ws, "file_import", stale).is_err());
    assert_eq!(ws.sync_heads()?, before);
    ws.require_fresh()?;
    // Both receipt and recovery fingerprint roll back with the task.
    ws.connection().execute_batch("CREATE TEMP TRIGGER stop_receipt BEFORE INSERT ON command_receipt BEGIN SELECT RAISE(ABORT,'no space'); END;")?;
    assert!(call(&mut ws, "file_import", args.clone()).is_err());
    assert_eq!(call(&mut ws, "check_import", owner.clone())?, pending);
    assert_eq!(ws.sync_heads()?, before);
    ws.connection().execute_batch("DROP TRIGGER stop_receipt")?;
    let receipt = call(&mut ws, "file_import", args.clone())?;
    let first = ws.sync_heads()?;
    assert_eq!(receipt["tasks"], 1);
    fs::remove_file(&path)?;
    drop(ws);
    let mut ws = Workspace::open(&root)?;
    let actual = call(&mut ws, "check_import", owner.clone())?;
    assert_eq!(actual["result"], receipt);
    assert_eq!(actual["digest"], args["digest"]);
    assert_eq!(actual["job_id"], args["job_id"]);
    assert!(!actual.to_string().contains("private title"));
    let (canonical, raw): (String, String) =
        ws.connection()
            .query_row("SELECT fingerprint,digest FROM pending_import", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })?;
    assert_ne!(canonical, raw);
    for key in ["expected_workspace_id", "expected_writer_id"] {
        let mut wrong = args.clone();
        wrong[key] = json!("other");
        for op in [
            "prepare_import",
            "check_import",
            "file_import",
            "finish_import",
        ] {
            assert_eq!(
                call(&mut ws, op, wrong.clone()).unwrap_err().to_string(),
                "workspace_changed"
            );
        }
    }
    let same = folder.path().join("elsewhere.json");
    fs::write(&same, &bytes)?;
    args["path"] = json!(same);
    assert_eq!(call(&mut ws, "file_import", args.clone())?, receipt);
    assert_eq!(ws.sync_heads()?, first);
    let id = &receipt["ids"][0];
    assert_eq!(
        ws.command("history", json!({"id":id}))?["events"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let mut close = args.clone();
    close["action"] = json!("abandon");
    assert!(call(&mut ws, "finish_import", close.clone()).is_err());
    close["action"] = json!("acknowledge");
    call(&mut ws, "finish_import", close.clone())?;
    assert!(call(&mut ws, "check_import", owner.clone())?.is_null());
    assert!(call(&mut ws, "prepare_import", args.clone()).is_err());
    other["job_id"] = call(&mut ws, "prepare_import", other.clone())?["job_id"].clone();
    assert!(call(&mut ws, "finish_import", close).is_err());
    assert!(call(&mut ws, "file_import", args).is_err());
    let mut second = other;
    second["path"] = json!(same);
    let another = call(&mut ws, "file_import", second)?;
    assert_ne!(another["ids"][0], *id);
    assert_eq!(
        ws.command("snapshot", json!({}))?["tasks"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    Ok(())
}

#[test]
fn setup_failure_abandonment_and_adoption_each_prevent_late_writes() -> Result<()> {
    let folder = tempfile::tempdir()?;
    let root = folder.path().join("destination");
    let bytes = fixture(folder.path())?;
    let path = folder.path().join("selected.json");
    fs::write(&path, &bytes)?;
    let mut ws = Workspace::open(&root)?;
    let call = |ws: &mut Workspace, op, args| desktop_command(ws, &root, op, args);
    let mut args = job(&ws, &bytes)?;
    let from = owner(&ws)?;
    args["path"] = json!(path);
    let before = ws.sync_heads()?;
    ws.connection().execute_batch("CREATE TEMP TRIGGER no_setup BEFORE INSERT ON pending_import BEGIN SELECT RAISE(ABORT,'no space'); END;")?;
    assert!(call(&mut ws, "prepare_import", args.clone()).is_err());
    ws.connection().execute_batch("DROP TRIGGER no_setup")?;
    assert!(call(&mut ws, "file_import", args.clone()).is_err());
    args["job_id"] = call(&mut ws, "prepare_import", args.clone())?["job_id"].clone();
    let mut abandon = args.clone();
    abandon["action"] = json!("abandon");
    call(&mut ws, "finish_import", abandon)?;
    assert_eq!(
        call(&mut ws, "file_import", args.clone())
            .unwrap_err()
            .to_string(),
        "import_job_closed"
    );
    assert_eq!(ws.sync_heads()?, before);
    assert_eq!(
        call(&mut ws, "prepare_import", args.clone())
            .unwrap_err()
            .to_string(),
        "import_job_closed"
    );
    drop(ws);
    let mut ws = Workspace::open(&root)?;
    assert!(call(&mut ws, "prepare_import", args.clone()).is_err());
    let mut second = job(&ws, &bytes)?;
    second["job_id"] = call(&mut ws, "prepare_import", second.clone())?["job_id"].clone();
    assert_ne!(second["job_id"], args["job_id"]);
    let mut other = Workspace::open(&folder.path().join("source"))?;
    let backup = folder.path().join("source.lcb");
    other.command("backup", json!({"path":backup}))?;
    ws.command("restore_backup", json!({"path":backup}))?;
    assert_eq!(
        call(&mut ws, "check_import", from).unwrap_err().to_string(),
        "workspace_changed"
    );
    assert_eq!(
        call(&mut ws, "file_import", second)
            .unwrap_err()
            .to_string(),
        "workspace_changed"
    );
    let to = owner(&ws)?;
    assert!(call(&mut ws, "check_import", to)?.is_null());
    let next = job(&ws, &bytes)?;
    call(&mut ws, "prepare_import", next)?;
    assert_eq!(
        ws.command("snapshot", json!({}))?["tasks"][0]["title"],
        "First"
    );
    Ok(())
}

#[test]
fn a_legacy_receipt_for_another_document_cannot_confirm_a_pending_file() -> Result<()> {
    let folder = tempfile::tempdir()?;
    let root = folder.path().join("destination");
    let bytes = fixture(folder.path())?;
    let mut ws = Workspace::open(&root)?;
    let mut args = job(&ws, &bytes)?;
    args["job_id"] =
        desktop_command(&mut ws, &root, "prepare_import", args.clone())?["job_id"].clone();
    let mut other: Value = serde_json::from_slice(&bytes)?;
    other["tasks"][0]["title"] = json!("Different document");
    ws.command(
        "import_json",
        json!({"job_id":args["job_id"],"document":other}),
    )?;
    let before = ws.sync_heads()?;
    let check = |ws: &mut Workspace, input| desktop_command(ws, &root, "check_import", input);
    assert!(check(&mut ws, args.clone())?["result"].is_null());
    let path = folder.path().join("document.json");
    fs::write(&path, &bytes)?;
    args["path"] = json!(path);
    assert_eq!(
        desktop_command(&mut ws, &root, "file_import", args.clone())
            .unwrap_err()
            .to_string(),
        "idempotency_key_reused"
    );
    assert!(check(&mut ws, args)?["result"].is_null());
    assert_eq!(ws.sync_heads()?, before);
    Ok(())
}
