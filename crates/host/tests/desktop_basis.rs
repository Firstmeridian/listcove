use anyhow::Result;
use listcove_core::Workspace;
use listcove_host::{desktop_command, local_command};
use serde_json::{Value, json};

#[test]
fn desktop_saves_require_source_and_all_changed_tags_only_on_first_execution() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut db = Workspace::open(root.path())?;
    let list = db.command("create_list", json!({"name":"Accounts"}))?["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let a = db.command("create_tag", json!({"name":"A"}))?["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let b = db.command("create_tag", json!({"name":"B"}))?["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let task = local_command(
        &mut db,
        root.path(),
        "save_task",
        json!({"task":{"title":"Fees","list_id":list,"tag_ids":[a]}}),
    )?;
    let save = |db: &mut Workspace, req| desktop_command(db, root.path(), "save_task", req);
    let input = json!({
        "expected_workspace_id":db.workspace_id()?, "expected_writer_id":db.writer_id(),
        "expected_lists":{"lang":"en","items":{&list:{"name":"Accounts"}}},
        "id":task["id"],"expected_version":task["version"],"idempotency_key":"charge",
        "task":{"notes":"Cleared", "remove_tags":[a], "add_tags":[b]},
        "expected_tags":{&a:{"name":"A","label":"A"},&b:{"name":"B","label":"B"}}
    });
    let before = db.sync_heads()?;
    for key in [
        "expected_workspace_id",
        "expected_writer_id",
        "expected_version",
        "expected_lists",
        "idempotency_key",
        "expected_tags",
    ] {
        let mut incomplete = input.clone();
        incomplete.as_object_mut().unwrap().remove(key);
        assert!(save(&mut db, incomplete).is_err(), "{key}");
    }
    for key in [&a, &b] {
        let mut partial = input.clone();
        partial["expected_tags"]
            .as_object_mut()
            .unwrap()
            .remove(key);
        assert!(save(&mut db, partial).is_err());
        let mut different = input.clone();
        different["expected_tags"][key]["label"] = json!("Elsewhere");
        assert_eq!(
            save(&mut db, different).unwrap_err().to_string(),
            "stale_version"
        );
    }
    let mut only_note = input.clone();
    only_note["task"] = json!({"notes":"Cleared"});
    for key in ["expected_lists", "expected_tags"] {
        only_note.as_object_mut().unwrap().remove(key);
    }
    assert!(save(&mut db, only_note).is_err());
    assert_eq!(before, db.sync_heads()?);
    let receipt = save(&mut db, input.clone())?;
    assert_eq!(receipt["tag_ids"], json!([b]));
    db.command("rename_list", json!({"id":list,"name":"Other"}))?;
    db.command("rename_tag", json!({"id":a,"name":"Other"}))?;
    drop(db);
    let mut db = Workspace::open(root.path())?;
    let before = db.sync_heads()?;
    assert_eq!(save(&mut db, input.clone())?, receipt);
    let mut legacy = input.clone();
    for key in ["expected_lists", "expected_tags"] {
        legacy.as_object_mut().unwrap().remove(key);
    }
    assert_eq!(save(&mut db, legacy)?, receipt);
    let mut changed = input.clone();
    changed["task"]["notes"] = json!("Changed");
    assert_eq!(
        save(&mut db, changed).unwrap_err().to_string(),
        "idempotency_key_reused"
    );
    let mut wrong = input.clone();
    wrong["expected_writer_id"] = json!("another");
    assert_eq!(
        save(&mut db, wrong).unwrap_err().to_string(),
        "workspace_changed"
    );
    assert_eq!(db.sync_heads()?, before);
    let mut next = input;
    next["expected_version"] = receipt["version"].clone();
    next["task"] = json!({"notes":"Next"});
    next["idempotency_key"] = json!("next");
    next.as_object_mut().unwrap().remove("expected_tags");
    assert_eq!(
        save(&mut db, next.clone()).unwrap_err().to_string(),
        "stale_version"
    );
    db.command("delete_list", json!({"id":list}))?;
    next["expected_lists"]["items"][&list] = Value::Null;
    assert_eq!(save(&mut db, next)?["notes"], "Next");
    Ok(())
}

#[test]
fn desktop_cannot_switch_to_id_only_commands_by_omitting_a_decision() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut db = Workspace::open(root.path())?;
    let g = db.command("create_group", json!({"name":"Group"}))?;
    let l = db.command("create_list", json!({"name":"List"}))?;
    let t = db.command(
        "save_task",
        json!({"task":{"list_id":l["id"],"title":"One"}}),
    )?;
    let u = db.command(
        "save_task",
        json!({"task":{"list_id":l["id"],"title":"Two"}}),
    )?;
    let heads = db.sync_heads()?;
    let label = json!({"lang":"en","items":{l["id"].as_str().unwrap():{"name":"List"}}});
    for (op, mut args) in [
        (
            "delete_group",
            json!({"id":g["id"],"expected_version":g["version"]}),
        ),
        (
            "create_list",
            json!({"name":"New","group_id":g["id"],"idempotency_key":"create"}),
        ),
        (
            "rename_list",
            json!({"id":l["id"],"name":"List","group_id":g["id"],"expected_version":l["version"],"expected_lists":label}),
        ),
        (
            "delete_list",
            json!({"id":l["id"],"expected_version":l["version"]}),
        ),
        (
            "save_view",
            json!({"list_id":l["id"],"sort":"manual","expected_lists":label}),
        ),
        (
            "reorder",
            json!({"list_id":l["id"],"order":[u["id"],t["id"]],"expected_version":null,"expected_lists":label,"expected_titles":{t["id"].as_str().unwrap():"One",u["id"].as_str().unwrap():"Two"}}),
        ),
        (
            "set_task_completed",
            json!({"id":t["id"],"completed":true,"expected_version":t["version"],"expected_lists":label}),
        ),
        (
            "add_step",
            json!({"id":t["id"],"title":"N","expected_version":t["version"],"expected_list_version":l["version"]}),
        ),
        (
            "save_task",
            json!({"task":{"title":"Other"},"idempotency_key":"new"}),
        ),
    ] {
        args["expected_workspace_id"] = db.workspace_id()?.into();
        args["expected_writer_id"] = db.writer_id().into();
        assert!(
            desktop_command(&mut db, root.path(), op, args).is_err(),
            "{op}"
        );
        assert_eq!(db.sync_heads()?, heads, "{op}");
    }
    let mut old = json!({"list_id":l["id"],"order":[u["id"],t["id"]]});
    local_command(&mut db, root.path(), "reorder", old.take())?;
    Ok(())
}

#[test]
fn a_nested_list_uses_the_same_group_proof_as_a_standalone_list() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut db = Workspace::open(root.path())?;
    let group = db.command("create_group", json!({"name":"Client"}))?;
    let owner =
        json!({"expected_workspace_id":db.workspace_id()?,"expected_writer_id":db.writer_id()});
    let mut args = owner.clone();
    args["task"] = json!({"title":"Refund"});
    args["idempotency_key"] = json!("create-with");
    args["new_list"] = json!({"name":"Fees","group_id":group["id"]});
    let submit = |db: &mut Workspace, input| desktop_command(db, root.path(), "save_task", input);
    db.command("rename_group", json!({"id":group["id"],"name":"Personal"}))?;
    let before = db.sync_heads()?;
    let legacy = args.clone();
    assert_eq!(
        submit(&mut db, args.clone()).unwrap_err().to_string(),
        "invalid_field: expected_lists.group"
    );
    args["expected_lists"] =
        json!({"lang":"en","items":{},"group":{"id":group["id"],"name":"Client","label":"Client"}});
    assert_eq!(
        submit(&mut db, args.clone()).unwrap_err().to_string(),
        "stale_version"
    );
    for (op, field, value) in [
        ("create_tasks", "tasks", json!([{"title":"New"}])),
        (
            "import_json",
            "document",
            db.command("export_json", json!({}))?,
        ),
    ] {
        let mut req = owner.clone();
        req[field] = value;
        if op == "import_json" {
            req["job_id"] = json!("separate");
        }
        assert_eq!(
            desktop_command(&mut db, root.path(), op, req)
                .unwrap_err()
                .to_string(),
            "invalid_desktop_operation"
        );
    }
    assert_eq!(db.sync_heads()?, before);
    args["expected_lists"]["group"] =
        json!({"id":group["id"],"name":"Personal","label":"Personal"});
    let result = submit(&mut db, args.clone())?;
    db.command(
        "rename_group",
        json!({"id":group["id"],"name":"Renamed again"}),
    )?;
    drop(db);
    let mut db = Workspace::open(root.path())?;
    let after = db.sync_heads()?;
    assert_eq!(submit(&mut db, args)?, result);
    assert_eq!(submit(&mut db, legacy)?, result);
    assert_eq!(db.sync_heads()?, after);
    let rows = db.command("snapshot", json!({}))?;
    assert_eq!(rows["tasks"].as_array().unwrap().len(), 1);
    let list = rows["lists"]
        .as_array()
        .unwrap()
        .iter()
        .find(|l| l["id"] == result["list_id"])
        .unwrap();
    assert_eq!(list["group_id"], group["id"]);
    let explicit = local_command(
        &mut db,
        root.path(),
        "save_task",
        json!({"new_list":{"name":"Next","group_id":group["id"]},"task":{"title":"Other"}}),
    )?;
    assert_ne!(explicit["list_id"], list["id"]);
    Ok(())
}

#[test]
fn group_candidates_require_the_reviewed_version_even_when_the_name_returns() -> Result<()> {
    let root = tempfile::tempdir()?;
    let path = root.path().join("local");
    let mut db = Workspace::open(&path)?;
    let a = db.command("create_group", json!({"name":"Internal"}))?;
    let b = db.command("create_group", json!({"name":"External"}))?;
    let list = db.command("create_list", json!({"name":"Books"}))?;
    let id = list["id"].as_str().unwrap();
    let mut peer = Workspace::open(&root.path().join("peer"))?;
    peer.join_workspace(&db.workspace_id()?, &db.sync_snapshot()?)?;
    peer.command("rename_list", json!({"id":id,"group_id":b["id"]}))?;
    db.command("rename_list", json!({"id":id,"group_id":a["id"]}))?;
    db.sync_merge(&peer.sync_snapshot()?)?;
    db.command("rename_group", json!({"id":b["id"],"name":"Old"}))?;
    let next = db.command("rename_group", json!({"id":b["id"],"name":"External"}))?;
    let before = db.command("workspace_meta", json!({}))?;
    let row = before["lists"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["id"] == id)
        .unwrap();
    assert_eq!(row["conflicts"]["group_id"].as_array().unwrap().len(), 2);
    let mut input = json!({
        "id":id,"kind":"list","field":"group_id","candidate":b["id"],
        "expected_workspace_id":db.workspace_id()?,"expected_writer_id":db.writer_id(),
        "expected_lists":{"lang":"en","items":{id:{"name":"Books"}},"group":{"id":b["id"],"label":"External","name":"External"}},
        "expected_version":row["version"]
    });
    let resolve = |db: &mut Workspace, args| desktop_command(db, &path, "resolve_category", args);
    assert_eq!(
        resolve(&mut db, input.clone()).unwrap_err().to_string(),
        "invalid_field: expected_group_version"
    );
    input["expected_group_version"] = b["version"].clone();
    assert_eq!(
        resolve(&mut db, input.clone()).unwrap_err().to_string(),
        "stale_version"
    );
    drop(db);
    let mut db = Workspace::open(&path)?;
    assert_eq!(db.command("workspace_meta", json!({}))?, before);
    input["expected_group_version"] = next["version"].clone();
    let after = resolve(&mut db, input)?;
    assert_eq!(after["group_id"], b["id"]);
    assert!(after["conflicts"]["group_id"].is_null());
    peer.sync_merge(&db.sync_snapshot()?)?;
    assert_eq!(
        peer.command("workspace_meta", json!({}))?["lists"],
        db.command("workspace_meta", json!({}))?["lists"]
    );
    Ok(())
}

#[test]
fn desktop_tag_restore_checks_both_columns_and_only_active_memberships() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut db = Workspace::open(root.path())?;
    let list = db.command("create_list", json!({"name":"Desk"}))?;
    let a = db.command("create_tag", json!({"name":"A"}))?;
    let b = db.command("create_tag", json!({"name":"B"}))?;
    let hidden = db.command("create_tag", json!({"name":"Deleted"}))?;
    let a = a["id"].as_str().unwrap();
    let b = b["id"].as_str().unwrap();
    let task = db.command(
        "save_task",
        json!({"task":{"title":"History","list_id":list["id"],"tag_ids":[a]}}),
    )?;
    let target = json!({"id":task["id"]});
    let history = db.command("history", target.clone())?;
    let now = db.command(
        "update_task",
        json!({"id":task["id"],"remove_tags":[a],"add_tags":[b,hidden["id"]],"notes":"keep"}),
    )?;
    db.command("delete_tag", json!({"id":hidden["id"]}))?;
    let mut request = json!({
        "expected_workspace_id":db.workspace_id()?, "expected_writer_id":db.writer_id(),
        "id":task["id"], "event_id":history["events"][0]["id"], "field":"tag_ids",
        "expected_version":now["version"], "expected_list_name":"Desk",
        "expected_lists":{"lang":"en","items":{list["id"].as_str().unwrap():{"name":"Desk"}}},
        "expected_names":{a:"A"},
        "expected_tags":{a:{"name":"A","label":"A"},b:{"name":"B","label":"B"}}
    });
    let submit = |db: &mut Workspace, req| desktop_command(db, root.path(), "restore_field", req);
    let heads = db.sync_heads()?;
    let mut missing = request.clone();
    missing.as_object_mut().unwrap().remove("expected_tags");
    assert!(submit(&mut db, missing).is_err());
    for id in [a, b] {
        let mut incomplete = request.clone();
        incomplete["expected_tags"]
            .as_object_mut()
            .unwrap()
            .remove(id);
        assert!(submit(&mut db, incomplete).is_err());
        let mut forged = request.clone();
        forged["expected_tags"][id]["label"] = json!("unseen");
        assert_eq!(
            submit(&mut db, forged).unwrap_err().to_string(),
            "stale_version"
        );
    }
    let mut extra = request.clone();
    extra["expected_tags"]["another"] = json!({"name":"A","label":"A"});
    assert!(submit(&mut db, extra).is_err());
    assert_eq!(db.sync_heads()?, heads);
    db.command("create_tag", json!({"name":"B"}))?;
    let heads = db.sync_heads()?;
    assert_eq!(
        submit(&mut db, request.clone()).unwrap_err().to_string(),
        "stale_version"
    );
    assert_eq!(db.sync_heads()?, heads);
    let meta = db.command("workspace_meta", json!({}))?;
    request["expected_tags"][b]["label"] = meta["category_labels"]["tags"][b].clone();
    db.command("create_tag", json!({"name":"Unrelated"}))?;
    submit(&mut db, request)?;
    drop(db);
    let mut db = Workspace::open(root.path())?;
    let after = db.command("get_task", target.clone())?;
    assert_eq!(after["tag_ids"], json!([a]));
    assert_eq!(after["notes"], "keep");
    assert_eq!(
        db.command("history", target)?["events"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    Ok(())
}
