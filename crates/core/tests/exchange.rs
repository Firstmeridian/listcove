use anyhow::Result;
use listcove_core::Workspace;
use serde_json::{Value, json};

fn fixture(ws: &mut Workspace) -> Result<Value> {
    ws.command(
        "save_task",
        json!({"task":{"title":"Original","notes":"Keep me"}}),
    )?;
    ws.command("export_json", json!({}))
}

#[test]
fn warnings_must_be_strings_and_a_failed_job_can_be_corrected() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut ws = Workspace::open(dir.path())?;
    let mut doc = fixture(&mut ws)?;
    let before = ws.sync_heads()?;
    for warnings in [
        json!("one note"),
        json!({}),
        Value::Null,
        json!([1]),
        json!(["ok", {}]),
    ] {
        doc["warnings"] = warnings;
        for op in ["preview_import", "import_json"] {
            let error = ws
                .command(op, json!({"document":doc,"job_id":"copy"}))
                .unwrap_err();
            assert!(error.to_string().contains("warnings"), "{error}");
            assert_eq!(before, ws.sync_heads()?);
        }
    }
    doc.as_object_mut().unwrap().remove("warnings");
    assert_eq!(
        ws.command("preview_import", json!({"document":doc}))?["warnings"],
        json!([])
    );
    doc["warnings"] = json!(["warning with spaces", "保留"]);
    let input = json!({"document":doc,"job_id":"copy"});
    assert_eq!(
        ws.command("preview_import", input.clone())?["warnings"],
        doc["warnings"]
    );
    let result = ws.command("import_json", input.clone())?;
    assert_eq!(result["tasks"], 1);
    assert_eq!(ws.command("import_json", input)?, result);
    Ok(())
}

#[test]
fn legacy_extensions_survive_copy_export_and_reopen() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut ws = Workspace::open(dir.path())?;
    let mut doc = fixture(&mut ws)?;
    let extension = json!({"id":"from-elsewhere","extra":{"key":[1,2,{"text":"嵌套"}]}});
    let mut deep = json!("end");
    for _ in 0..120 {
        deep = Value::Array(vec![deep]);
    }
    let time = &doc["tasks"][0]["created_at"];
    doc["tasks"][0]["source"] = json!({
        "id":"from-legacy", "created_at":time, "updated_at":time,
        "source":{"id":"from-newer", "created_at":time, "updated_at":time,
            "ancestors":[extension,null,deep]}
    });
    let mut last = doc["tasks"][0]["id"].clone();
    for n in 0..3 {
        let mut input = json!({"job_id":format!("copy-{n}")});
        input["document"] = doc;
        ws.command("preview_import", input.clone())?;
        let copy = ws.command("import_json", input)?;
        let tid = &copy["ids"][0];
        let snap = ws.command("export_json", json!({"scope":"selected","ids":[tid]}))?;
        doc = serde_json::from_slice(&serde_json::to_vec(&snap)?)?;
        let source = &doc["tasks"][0]["source"];
        assert_eq!(source["id"], last);
        assert!(source.get("source").is_none());
        let ancestors = source["ancestors"].as_array().unwrap();
        assert_eq!(ancestors.len(), 5 + n);
        assert_eq!(ancestors[n]["id"], "from-legacy");
        assert_eq!(ancestors[n + 1]["id"], "from-newer");
        assert_eq!(ancestors[n + 2], extension);
        assert_eq!(ancestors[n + 3], Value::Null);
        assert_eq!(
            serde_json::from_str::<Value>(
                ancestors[n + 4]["legacy_source_json"].as_str().unwrap()
            )?,
            deep
        );
        last = tid.clone();
    }
    drop(ws);
    let mut reopened = Workspace::open(dir.path())?;
    assert_eq!(
        reopened.command("get_task", json!({"id":last}))?["source"],
        doc["tasks"][0]["source"]
    );
    let events = reopened.command("history", json!({"id":last}))?;
    assert!(
        events["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["fields"]["source"] == doc["tasks"][0]["source"])
    );
    Ok(())
}

#[test]
fn null_source_is_accepted_but_invalid_copy_fields_are_atomic() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut ws = Workspace::open(dir.path())?;
    let mut doc = fixture(&mut ws)?;
    let heads = ws.sync_heads()?;
    for key in ["created_at", "updated_at", "series_id", "original_date"] {
        let mut bad = doc.clone();
        bad["tasks"][0][key] = json!({"bad":[]});
        for op in ["preview_import", "import_json"] {
            assert!(
                ws.command(op, json!({"job_id":"retry","document":bad}))
                    .is_err()
            );
            assert_eq!(heads, ws.sync_heads()?);
        }
    }
    let other = json!({"id":"external", "source":null, "ancestors":["parent"], "extra":{"a":[1]}});
    doc["tasks"][0]["source"] = other.clone();
    let external = ws.command("import_json", json!({"job_id":"external","document":doc}))?;
    let task = ws.command("get_task", json!({"id":external["ids"][0]}))?;
    assert_eq!(task["source"]["ancestors"], json!([other]));
    doc["tasks"][0]["source"] = Value::Null;
    let copy = ws.command("import_json", json!({"job_id":"retry","document":doc}))?;
    let snap = ws.command("export_json", json!({"scope":"selected","ids":copy["ids"]}))?;
    assert_eq!(snap["tasks"][0]["source"]["ancestors"], json!([null]));
    assert_eq!(
        ws.command("import_json", json!({"job_id":"again","document":snap}))?["tasks"],
        1
    );
    Ok(())
}
