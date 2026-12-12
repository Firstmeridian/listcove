use anyhow::Result;
use listcove_core::Workspace;
use serde_json::json;

#[test]
fn group_export_uses_live_members_and_rejects_stale_scopes() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut ws = Workspace::open(dir.path())?;
    let group = ws.command("create_group", json!({"name":"Group"}))?;
    let add_list = |name: &str| json!({"name":name,"group_id":group["id"]});
    let former = ws.command("create_list", add_list("Former"))?;
    let active = ws.command("create_list", add_list("Current"))?;
    let created = ws.command(
        "create_tasks",
        json!({"tasks":[
            {"title":"Same title","list_id":former["id"]},
            {"title":"Same title","list_id":active["id"]},
            {"title":"Trash","list_id":active["id"]}
        ]}),
    )?;
    let rows = &created["tasks"];
    ws.command("delete_task", json!({"id":rows[2]["id"]}))?;
    ws.command("delete_list", json!({"id":former["id"]}))?;
    let scope = json!({"scope":"group","group_id":group["id"]});
    for trash in [false, true] {
        let mut options = scope.clone();
        options["include_deleted"] = json!(trash);
        let preview = ws.command("preview_export", options.clone())?;
        let doc = ws.command("export_json", options)?;
        let exported = doc["tasks"].as_array().unwrap();
        assert_eq!(preview["tasks"], exported.len());
        assert_eq!(exported.len(), if trash { 2 } else { 1 });
        assert!(exported.iter().all(|t| t["list_id"] == active["id"]));
        assert!(exported.iter().any(|t| t["id"] == rows[1]["id"]));
        assert_eq!(exported.iter().any(|t| t["id"] == rows[2]["id"]), trash);
        let fresh = tempfile::tempdir()?;
        let mut copy = Workspace::open(fresh.path())?;
        let imports = copy.command("import_json", json!({"job_id":"group","document":doc}))?;
        assert_eq!(imports["tasks"], preview["tasks"]);
        for id in imports["ids"].as_array().unwrap() {
            let task = copy.command("get_task", json!({"id":id}))?;
            assert!(exported.iter().any(|t| t["id"] == task["source"]["id"]));
            assert_ne!(task["unassigned"], true);
        }
    }
    for options in [
        json!({"scope":"all"}),
        json!({"scope":"selected","ids":[rows[0]["id"]]}),
        json!({"scope":"filter","query":{"view":"unassigned"}}),
    ] {
        let doc = ws.command("export_json", options)?;
        assert!(
            doc["tasks"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["id"] == rows[0]["id"])
        );
        assert!(
            doc["lists"]
                .as_array()
                .unwrap()
                .iter()
                .any(|l| l["id"] == former["id"])
        );
        ws.command("preview_import", json!({"document":doc}))?;
    }
    ws.command("delete_group", json!({"id":group["id"]}))?;
    for op in ["preview_export", "export_json"] {
        for options in [
            json!({"scope":"list","list_id":former["id"],"include_deleted":true}),
            json!({"scope":"filter","query":{"list_ids":["inbox",former["id"]]}}),
            scope.clone(),
            json!({"scope":null}),
            json!({"list_id":active["id"]}),
            json!({"scope":"all","ids":[rows[1]["id"]]}),
        ] {
            assert!(ws.command(op, options).is_err());
        }
    }
    Ok(())
}

#[test]
fn preview_validates_unique_tags_and_counts_actual_content() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut ws = Workspace::open(&dir.path().join("ws"))?;
    let tag = ws.command("create_tag", json!({"name":"Common"}))?;
    let created = ws.command(
        "create_tasks",
        json!({"tasks":[
            {"title":"One","tag_ids":[tag["id"]]}, {"title":"Two","tag_ids":[tag["id"]]}
        ]}),
    )?;
    let rows = &created["tasks"];
    let path = dir.path().join("document.txt");
    std::fs::write(&path, "Same file")?;
    for task in rows.as_array().unwrap() {
        ws.command("add_attachment", json!({"id":task["id"],"path":path}))?;
    }
    ws.command(
        "set_task_completed",
        json!({"id":rows[0]["id"],"completed":true}),
    )?;
    ws.command("delete_task", json!({"id":rows[0]["id"]}))?;
    let mut doc = ws.command(
        "export_json",
        json!({"include_deleted":true,"include_attachments":true}),
    )?;
    let before = ws.sync_heads()?;
    // Optional export flags and warning strings do not determine what a copy will contain.
    doc["options"] = json!({});
    doc["warnings"] = json!([]);
    let preview = ws.command("preview_import", json!({"document":doc}))?;
    for (key, expected) in [
        ("tasks", 2),
        ("completed", 1),
        ("deleted", 1),
        ("attachments", 2),
        ("files", 1),
        ("series_rules", 0),
    ] {
        assert_eq!(preview[key], expected, "{key}");
    }
    assert_eq!(ws.sync_heads()?, before);
    let mut input = json!({"job_id":"retry","document":doc});
    input["document"]["options"]["conflicts"] = json!(true);
    for op in ["preview_import", "import_json"] {
        let error = ws.command(op, input.clone()).unwrap_err();
        assert!(error.to_string().contains("unsupported snapshot options"));
        assert_eq!(ws.sync_heads()?, before);
    }
    input["document"]["options"]["conflicts"] = json!(false);
    let tags = input["document"]["tasks"][1]["tag_ids"].clone();
    input["document"]["tasks"][1]["tag_ids"] = json!([tag["id"], tag["id"]]);
    for op in ["preview_import", "import_json"] {
        let error = ws.command(op, input.clone()).unwrap_err();
        assert!(error.to_string().contains("duplicate_tag"), "{error}");
        assert_eq!(ws.sync_heads()?, before);
    }
    input["document"]["tasks"][1]["tag_ids"] = tags;
    let result = ws.command("import_json", input.clone())?;
    assert_eq!(result["tasks"], 2);
    assert_eq!(ws.command("import_json", input)?, result);
    let copied = ws.command(
        "export_json",
        json!({
            "scope":"selected", "ids":result["ids"],
            "include_deleted":true, "include_attachments":true
        }),
    )?;
    assert_eq!(copied["files"], doc["files"]);
    let res = ws.command("preview_import", json!({"document":copied}))?;
    for key in ["tasks", "completed", "deleted", "attachments", "files"] {
        assert_eq!(res[key], preview[key]);
    }
    Ok(())
}
