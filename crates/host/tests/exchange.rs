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
