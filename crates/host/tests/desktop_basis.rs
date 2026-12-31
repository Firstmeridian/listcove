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
