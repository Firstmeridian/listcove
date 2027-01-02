use anyhow::Result;
use listcove_core::Workspace;
use listcove_host::files;
use serde_json::{Value, json};
use std::fs;

#[test]
fn old_126th_snapshot_imports_once_and_the_next_file_has_flat_provenance() -> Result<()> {
    let folder = tempfile::tempdir()?;
    let root = folder.path().join("workspace");
    let file = folder.path().join("copy.json");
    let mut ws = Workspace::open(&root)?;
    ws.command(
        "save_task",
        json!({"task":{"title":"Original","notes":"Keep me"}}),
    )?;
    let mut doc = ws.command("export_json", json!({}))?;
    let original = doc["tasks"][0]["id"].clone();
    // Recreate the exact v1 nesting produced by 125 older import jobs.
    let time = &doc["tasks"][0]["created_at"];
    let entry = |n: u32| json!({"id":n.to_string(),"created_at":time,"updated_at":time});
    let mut source = entry(0);
    for n in 1..125 {
        let mut newer = entry(n);
        newer["source"] = source;
        source = newer;
    }
    doc["tasks"][0]["source"] = source;
    let raw = serde_json::to_vec_pretty(&doc)?;
    assert!(serde_json::from_slice::<Value>(&raw).is_err());
    fs::write(&file, &raw)?;
    let preview = files::dispatch(&mut ws, &root, "file_preview", json!({"path":file}))?;
    assert_eq!(preview["tasks"], 1);
    let input = json!({"path":file,"job_id":"old","digest":preview["digest"]});
    let copy = files::dispatch(&mut ws, &root, "file_import", input.clone())?;
    drop(ws);
    let mut ws = Workspace::open(&root)?;
    assert_eq!(files::dispatch(&mut ws, &root, "file_import", input)?, copy);
    let revision = ws.sync_heads()?;
    files::dispatch(
        &mut ws,
        &root,
        "file_export",
        json!({
            "path":file,"expected_revision":revision,"scope":"selected","ids":copy["ids"]
        }),
    )?;
    let normalized: Value = serde_json::from_slice(&fs::read(&file)?)?;
    let task = &normalized["tasks"][0];
    assert_eq!(task["notes"], "Keep me");
    assert_eq!(task["source"]["id"], original);
    let ancestors = task["source"]["ancestors"].as_array().unwrap();
    assert_eq!(ancestors.len(), 125);
    for (i, item) in ancestors.iter().rev().enumerate() {
        assert_eq!(item["id"], i.to_string());
    }
    files::dispatch(&mut ws, &root, "file_preview", json!({"path":file}))?;

    // One more wrapper than a legacy export still hits the parser limit.
    let deepest = doc["tasks"][0]["source"].take();
    doc["tasks"][0]["source"] = json!({"id":"extra"});
    doc["tasks"][0]["source"]["source"] = deepest;
    fs::write(&file, serde_json::to_vec(&doc)?)?;
    assert!(files::dispatch(&mut ws, &root, "file_preview", json!({"path":file})).is_err());
    assert_eq!(ws.sync_heads()?, revision);
    Ok(())
}

#[test]
fn backup_preview_and_adoption_enforce_the_same_owner_and_file_boundary() -> Result<()> {
    use listcove_host::{backup::Checks, desktop_command};
    use sha2::{Digest, Sha256};
    use std::sync::Mutex;

    let dir = tempfile::tempdir()?;
    let root = dir.path().join("fresh");
    let mut source = Workspace::open(&dir.path().join("source"))?;
    let task = source.command("save_task", json!({"task":{"title":"Keep this"}}))?;
    let selected = dir.path().join("selected.lcb");
    let saved = source.command("backup", json!({"path":selected}))?;
    let ws = Workspace::open(&root)?;
    let owner =
        json!({"expected_workspace_id":ws.workspace_id()?,"expected_writer_id":ws.writer_id()});
    let db = Mutex::new(ws);
    let checks = Checks::default();
    let preview = |args: &Value| checks.dispatch(&db, &root, "preview_backup", args);
    let restore = |args| desktop_command(&mut db.lock().unwrap(), &root, "restore_backup", args);
    for key in ["expected_workspace_id", "expected_writer_id"] {
        let mut stale = owner.clone();
        stale[key] = json!("different");
        // No path, check ID or digest. Identity must fail before file access.
        assert_eq!(
            preview(&stale).unwrap_err().to_string(),
            "workspace_changed"
        );
        assert_eq!(restore(stale).unwrap_err().to_string(), "workspace_changed");
    }

    let mut request = owner.clone();
    request["path"] = json!(selected);
    assert_eq!(
        restore(request.clone()).unwrap_err().to_string(),
        "invalid_field: expected_backup_sha256"
    );
    request["expected_backup_sha256"] = saved["sha256"].clone();
    let mut check = owner.clone();
    check["check_id"] = json!(uuid::Uuid::new_v4());
    let inside = root.join("internal");
    fs::copy(&selected, &inside)?;
    for (path, reason) in [
        (
            inside.as_path(),
            "choose a file outside the active workspace",
        ),
        (dir.path(), "expected_regular_file"),
    ] {
        check["path"] = json!(path);
        request["path"] = json!(path);
        assert_eq!(preview(&check).unwrap_err().to_string(), reason);
        assert_eq!(restore(request.clone()).unwrap_err().to_string(), reason);
    }
    check["path"] = json!(selected);
    request["path"] = json!(selected);
    let info = preview(&check)?;
    assert_eq!(info["bytes"], saved["bytes"]);
    assert_eq!(info["declared_workspace_id"], source.workspace_id()?);
    assert_eq!(info["sha256"], saved["sha256"]);
    let original = fs::read(&selected)?;
    fs::write(&selected, b"incomplete snapshot")?;
    assert_eq!(
        restore(request.clone()).unwrap_err().to_string(),
        "backup_changed"
    );
    let invalid = preview(&check)?;
    assert!(invalid.get("declared_workspace_id").is_none());
    assert_eq!(
        invalid["sha256"],
        format!("{:x}", Sha256::digest(b"incomplete snapshot"))
    );
    let mut damaged = request.clone();
    damaged["expected_backup_sha256"] = invalid["sha256"].clone();
    let err = restore(damaged).unwrap_err().to_string();
    assert!(err.contains("expected value"), "{err}");
    db.lock().unwrap().require_fresh()?;
    fs::write(&selected, original)?;
    assert_eq!(preview(&check)?, info);
    restore(request)?;
    drop(db);
    let mut reopened = Workspace::open(&root)?;
    assert_eq!(
        reopened.command("get_task", json!({"id":task["id"]}))?,
        task
    );
    Ok(())
}
