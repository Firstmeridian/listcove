use anyhow::Result;
use listcove_core::Workspace;
use serde_json::{Value, json};

fn member<'a>(report: &'a Value, id: &Value) -> &'a Value {
    let rows = report["members"].as_array().expect("export member details");
    rows.iter()
        .find(|row| row["id"] == *id)
        .expect("requested member")
}

#[test]
fn same_count_changes_identify_the_actual_members_and_both_exclusion_reasons() -> Result<()> {
    for reasons in [
        json!(["completed"]),
        json!(["deleted"]),
        json!(["deleted", "completed"]),
    ] {
        let dir = tempfile::tempdir()?;
        let mut ws = Workspace::open(dir.path())?;
        let tasks = ws.command(
            "create_tasks",
            json!({"tasks":[
                {"title":"Red","notes":"body-red","planned_date":"2026-12-04"},
                {"title":"Blue","notes":"body-blue","due":{"date":"2026-12-05"}},
                {"title":"Outside","notes":"body-outside"}
            ]}),
        )?;
        let rows = tasks["tasks"].as_array().unwrap();
        let options = json!({"scope":"selected","ids":[rows[1]["id"],rows[0]["id"]],"include_completed":false});
        let mut previous = Value::Null;
        for (selected, excluded) in [(&rows[0], &rows[1]), (&rows[1], &rows[0])] {
            let hide = |key: &str| reasons.as_array().unwrap().iter().any(|r| r == key);
            if !previous.is_null() && hide("deleted") {
                ws.command("restore_task", json!({"id":selected["id"]}))?;
            }
            if hide("completed") {
                if !previous.is_null() {
                    ws.command(
                        "set_task_completed",
                        json!({"id":selected["id"],"completed":false}),
                    )?;
                }
                ws.command(
                    "set_task_completed",
                    json!({"id":excluded["id"],"completed":true}),
                )?;
            }
            if hide("deleted") {
                ws.command("delete_task", json!({"id":excluded["id"]}))?;
            }
            let heads = ws.sync_heads()?;
            let preview = ws.command("preview_export", options.clone())?;
            assert_eq!(preview["revision"], heads);
            assert_ne!(previous, heads);
            previous = json!(heads);
            let doc = ws.command("export_json", options.clone())?;
            assert_eq!(doc["scope"], options);
            assert_eq!(preview["member_count"], 2);
            assert_eq!(preview["tasks"], 1);
            assert_eq!(doc["tasks"].as_array().unwrap().len(), 1);
            assert_eq!(doc["tasks"][0]["id"], selected["id"]);
            assert_eq!(doc["tasks"][0]["notes"], selected["notes"]);
            let packed = doc.to_string();
            assert!(!packed.contains(excluded["title"].as_str().unwrap()));
            assert!(!packed.contains(excluded["notes"].as_str().unwrap()));
            assert!(!preview.to_string().contains("Outside"));
            assert!(!preview.to_string().contains("body-"));
            let included = member(&preview, &selected["id"]);
            assert_eq!(preview["members"].as_array().unwrap().len(), 2);
            assert_eq!(included["excluded"], json!([]));
            assert_eq!(member(&preview, &excluded["id"])["excluded"], reasons);
            for key in [
                "title",
                "list_id",
                "planned_date",
                "due",
                "deleted",
                "state",
                "completed_at",
                "tag_ids",
                "attachments",
            ] {
                assert_eq!(included[key], doc["tasks"][0][key], "{key}");
            }
            assert_eq!(
                included["version"],
                ws.command("get_task", json!({"id":selected["id"]}))?["version"]
            );
            assert_eq!(ws.sync_heads()?, heads);
        }
    }
    Ok(())
}

#[test]
fn invalid_selections_and_stale_tag_filters_cannot_shrink_into_partial_exports() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut ws = Workspace::open(dir.path())?;
    let a = ws.command("create_tag", json!({"name":"A"}))?;
    let b = ws.command("create_tag", json!({"name":"B"}))?;
    let row = ws.command(
        "save_task",
        json!({"task":{"title":"Tagged","tag_ids":[a["id"],b["id"]]}}),
    )?;
    ws.command("delete_tag", json!({"id":b["id"]}))?;
    let heads = ws.sync_heads()?;
    for op in ["preview_export", "export_json"] {
        for ids in [
            json!([]),
            json!(null),
            json!([false]),
            json!("not an array"),
            json!({"0":row["id"]}),
            json!([row["id"], 1]),
            json!([row["id"], "bad\u{0000}id"]),
            json!([""]),
            json!([row["id"], row["id"]]),
            json!(["unknown", row["id"]]),
        ] {
            let err = ws
                .command(op, json!({"scope":"selected","ids":ids}))
                .unwrap_err();
            assert_eq!(err.to_string(), "invalid_selection");
        }
        let invalid =
            json!({"scope":"filter","query":{"tag_ids":[a["id"],b["id"]],"tag_mode":"any"}});
        assert_eq!(
            ws.command(op, invalid).unwrap_err().to_string(),
            "tag_not_found"
        );
        let valid = json!({"scope":"filter","query":{"tag_ids":[a["id"]]}});
        ws.command(op, valid)?;
        assert_eq!(ws.sync_heads()?, heads);
    }
    Ok(())
}

#[test]
fn filtered_members_use_the_query_day_and_remain_distinct_from_export_options() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut ws = Workspace::open(dir.path())?;
    let list = ws.command("create_list", json!({"name":"Archive"}))?;
    let tasks=ws.command("create_tasks",json!({"tasks":[
        {"title":"Same","list_id":list["id"],"due":{"at":"2027-01-01T00:30:11Z","timezone":"UTC"}},
        {"title":"Same","due":{"date":"2027-01-01"}},
        {"title":"Undated"}
    ]}))?;
    let rows = &tasks["tasks"];
    let id = &rows[0]["id"];
    ws.command("delete_list", json!({"id":list["id"]}))?;
    let options = json!({"scope":"filter","query":{"view":"unassigned","dimension":"due",
        "from":"2026-12-31","to":"2026-12-31","timezone":"America/New_York"}});
    let report = ws.command("preview_export", options.clone())?;
    let current = member(&report, id);
    assert_eq!(current["unassigned"], true);
    assert_eq!(current["list_id"], list["id"]);
    assert_eq!(current["due"], rows[0]["due"]);
    assert_eq!(current["due_day"], "2026-12-31");
    assert_eq!(current["due_minute"], "19:30");
    let utc = ws.command(
        "preview_export",
        json!({"scope":"filter","query":{"view":"unassigned","dimension":"due","timezone":"UTC"}}),
    )?;
    let original = member(&utc, id);
    assert_eq!(original["due_day"], "2027-01-01");
    assert!(current["content_digest"].is_string());
    assert_eq!(current["content_digest"], original["content_digest"]);
    assert_eq!(report["members"].as_array().unwrap().len(), 1);
    let doc = ws.command("export_json", options)?;
    assert_eq!(doc["tasks"][0]["id"], *id);
    assert_eq!(doc["tasks"][0]["due"], rows[0]["due"]);
    assert!(doc["tasks"][0].get("due_day").is_none());
    assert!(doc["tasks"][0].get("due_minute").is_none());
    assert!(doc["tasks"][0].get("excluded").is_none());
    assert!(doc["tasks"][0].get("unassigned").is_none());
    assert!(doc["tasks"][0].get("content_digest").is_none());
    assert!(doc["tasks"][0].get("rule_digest").is_none());
    ws.command("delete_task", json!({"id":id}))?;
    for include in [false, true] {
        let query = json!({"scope":"filter","query":{"view":"trash"},"include_deleted":include});
        let view = ws.command("preview_export", query.clone())?;
        let doc = ws.command("export_json", query)?;
        assert_eq!(view["tasks"], usize::from(include));
        assert_eq!(view["members"].as_array().unwrap().len(), 1);
        assert_eq!(
            member(&view, id)["excluded"],
            if include {
                json!([])
            } else {
                json!(["deleted"])
            }
        );
        assert_eq!(doc["tasks"].as_array().unwrap().len(), usize::from(include));
    }
    Ok(())
}

#[test]
fn preview_compares_task_content_independently_of_related_objects_and_rule_options() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut ws = Workspace::open(dir.path())?;
    let tag = ws.command("create_tag", json!({"name":"Initial"}))?;
    let task = ws.command(
        "save_task",
        json!({"task":{"title":"Report","tag_ids":[tag["id"]],"notes":"private text"}}),
    )?;
    let id = &task["id"];
    let preview = |ws: &mut Workspace, rules| {
        ws.command(
            "preview_export",
            json!({"scope":"all","include_series":rules}),
        )
    };
    let first = preview(&mut ws, true)?;
    let original = member(&first, id);
    assert_eq!(original["tag_ids"], json!([tag["id"]]));
    assert!(original["content_digest"].is_string());
    assert_eq!(original.get("rule_digest"), Some(&Value::Null));
    let mut rule = Value::Null;
    for interval in [1, 2] {
        ws.command(
            "set_recurrence",
            json!({"id":id,"frequency":"daily","interval":interval,"start":"2027-01-01","timezone":"UTC"}),
        )?;
        let next = preview(&mut ws, true)?;
        let row = member(&next, id);
        assert_eq!(row["content_digest"], original["content_digest"]);
        assert_ne!(row["rule_digest"], rule);
        rule = row["rule_digest"].clone();
    }
    ws.command("delete_tag", json!({"id":tag["id"]}))?;
    let omitted = preview(&mut ws, false)?;
    let row = member(&omitted, id);
    assert_eq!(row["tag_ids"], json!([]));
    assert_eq!(row.get("rule_digest"), Some(&Value::Null));
    assert_eq!(row["content_digest"], original["content_digest"]);
    ws.command("add_step", json!({"id":id,"title":"private step"}))?;
    let final_preview = preview(&mut ws, true)?;
    let changed = member(&final_preview, id);
    assert_ne!(changed["content_digest"], original["content_digest"]);
    assert_eq!(changed["rule_digest"], rule);
    assert!(!final_preview.to_string().contains("private"));
    Ok(())
}

#[test]
fn only_included_references_count_and_changed_bytes_are_visible_without_opening_blobs() -> Result<()>
{
    use base64::{Engine, engine::general_purpose::STANDARD};
    use sha2::{Digest, Sha256};
    use std::fs;

    let dir = tempfile::tempdir()?;
    let root = dir.path().join("ws");
    let path = dir.path().join("same.bin");
    let mut ws = Workspace::open(&root)?;
    let rows = ws.command(
        "create_tasks",
        json!({"tasks":[
            {"title":"Same"},{"title":"Same"},{"title":"Excluded"},{"title":"Outside"}
        ]}),
    )?;
    let ids: Vec<_> = rows["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| &t["id"])
        .collect();
    for (id, bytes) in ids.iter().zip([b"red", b"red", b"bad", b"out"]) {
        fs::write(&path, bytes)?;
        ws.command("add_attachment", json!({"id":id,"path":path}))?;
    }
    for id in [ids[0], ids[2]] {
        ws.command(
            "set_recurrence",
            json!({"id":id,"frequency":"daily","start":"2026-12-01","timezone":"UTC"}),
        )?;
    }
    ws.command("delete_task", json!({"id":ids[2]}))?;
    let mut scope = json!({"scope":"selected","ids":&ids[..3]});
    let omitted = ws.command("preview_export", scope.clone())?;
    assert_eq!(omitted["attachments"], 0);
    assert_eq!(omitted["files"], 0);
    for id in &ids[..3] {
        let row = member(&omitted, id);
        assert_eq!(row["attachments"], json!([]));
        assert_eq!(row["series_rule"], false);
    }
    scope["include_series"] = json!(true);
    scope["include_attachments"] = json!(true);
    let first = ws.command("preview_export", scope.clone())?;
    assert_eq!(first["attachments"], 2);
    assert_eq!(first["files"], 1);
    assert_eq!(first["tasks"], 2);
    assert_eq!(member(&first, ids[0])["series_rule"], true);
    assert_eq!(member(&first, ids[2])["series_rule"], false);
    assert_eq!(member(&first, ids[2])["attachments"], json!([]));
    let reference = &member(&first, ids[0])["attachments"][0];
    ws.command(
        "remove_attachment",
        json!({"id":ids[0],"attachment_id":reference["id"]}),
    )?;
    fs::write(&path, b"new")?;
    ws.command("add_attachment", json!({"id":ids[0],"path":path}))?;
    let hash = |bytes: &[u8]| format!("{:x}", Sha256::digest(bytes));
    let stored = root.join("attachments").join(hash(b"new"));
    fs::write(&stored, b"old")?;
    let second = ws.command("preview_export", scope.clone())?;
    let replaced = &member(&second, ids[0])["attachments"][0];
    assert_eq!(second["attachments"], 2);
    assert_eq!(second["files"], 2);
    assert_eq!(replaced["name"], reference["name"]);
    assert_eq!(replaced["size"], reference["size"]);
    assert_eq!(reference["sha256"], hash(b"red"));
    assert_eq!(replaced["sha256"], hash(b"new"));
    let error = ws.command("export_json", scope.clone()).unwrap_err();
    assert!(error.to_string().contains("attachment_digest_mismatch"));
    fs::write(stored, b"new")?;
    assert_eq!(ws.command("preview_export", scope.clone())?, second);
    let doc = ws.command("export_json", scope.clone())?;
    assert_eq!(doc["scope"], scope);
    assert_eq!(
        doc["files"],
        json!({(hash(b"red")):STANDARD.encode(b"red"),(hash(b"new")):STANDARD.encode(b"new")})
    );
    for task in doc["tasks"].as_array().unwrap() {
        let details = member(&second, &task["id"]);
        assert_eq!(task["attachments"], details["attachments"]);
        assert_eq!(details["series_rule"], task["recurrence"].is_object());
    }
    let verified = ws.command("preview_import", json!({"document":doc}))?;
    for key in ["tasks", "files", "attachments"] {
        assert_eq!(verified[key], second[key]);
    }
    assert_eq!(verified["series_rules"], 1);
    Ok(())
}
