use anyhow::Result;
use listcove_core::Workspace;
use listcove_host::local_command;
use serde_json::json;

#[test]
fn labels_guard_the_first_write_but_do_not_replace_an_existing_receipt() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut db = Workspace::open(root.path())?;
    let list = db.command("create_list", json!({"name":"Project"}))?;
    let id = list["id"].as_str().unwrap();
    let create = json!({
        "expected_workspace_id":db.workspace_id()?,
        "expected_writer_id":db.writer_id(),
        "idempotency_key":"original", "task":{"title":"Check","list_id":id},
        "expected_lists":{"lang":"en","items":{id:{"name":"Project"}}},
    });
    let save = |db: &mut Workspace, input| local_command(db, root.path(), "save_task", input);
    let receipt = save(&mut db, create.clone())?;
    db.command("create_list", json!({"name":"Project"}))?;
    drop(db);
    let mut db = Workspace::open(root.path())?;
    let before = db.sync_heads()?;
    assert_eq!(save(&mut db, create.clone())?, receipt);
    let mut wrong = create.clone();
    wrong["expected_writer_id"] = json!("other");
    assert_eq!(
        save(&mut db, wrong).unwrap_err().to_string(),
        "workspace_changed"
    );
    let mut next = create;
    next["idempotency_key"] = json!("new");
    assert_eq!(
        save(&mut db, next.clone()).unwrap_err().to_string(),
        "stale_version"
    );
    let mut unrelated = next.clone();
    let inbox = db.command("list_lists", json!({}))?["lists"]
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["id"] == "inbox")
        .unwrap()
        .clone();
    unrelated["expected_lists"]["items"] = json!({"inbox":{"name":inbox["name"]}});
    assert_eq!(
        save(&mut db, unrelated).unwrap_err().to_string(),
        "stale_version"
    );
    let mut wrong_lang = next.clone();
    wrong_lang["expected_lists"]["lang"] = json!("unknown");
    assert_eq!(
        save(&mut db, wrong_lang).unwrap_err().to_string(),
        "invalid_field: expected_lists"
    );
    assert_eq!(db.sync_heads()?, before);
    let task = db.command("get_task", json!({"id":receipt["id"],"include_list":true}))?;
    let label = &task["active_list"]["qualifiers"]["en"];
    assert_eq!(
        label["label"],
        format!("Ungrouped / Project · {}", &id[..8])
    );
    next["expected_lists"]["items"][id]["qualifier"] = label.clone();
    let added = save(&mut db, next.clone())?;
    assert_ne!(added["id"], receipt["id"]);
    assert_eq!(save(&mut db, next)?, added);
    assert_eq!(db.command("search_tasks", json!({}))?["total"], 2);
    Ok(())
}

#[test]
fn extension_tolerates_only_a_proven_group_move() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut db = Workspace::open(root.path())?;
    let one = db.command("create_group", json!({"name":"One"}))?;
    let two = db.command("create_group", json!({"name":"Two"}))?;
    let list = db.command("create_list", json!({"name":"Project"}))?;
    let id = list["id"].as_str().unwrap();
    let list = db.command("rename_list", json!({"id":id,"group_id":one["id"]}))?;
    let task = db.command("save_task", json!({"task":{"title":"Review","list_id":id}}))?;
    let request = json!({
        "id":task["id"], "title":"follow-up", "expected_version":task["version"],
        "expected_list_version":list["version"],
        "expected_lists":{"lang":"zh-CN","items":{id:{"name":"Project"}},"observed_at":db.sync_heads()?}
    });
    let peer_dir = tempfile::tempdir()?;
    let mut peer = Workspace::open(peer_dir.path())?;
    peer.join_workspace(&db.workspace_id()?, &db.sync_snapshot()?)?;
    peer.command("rename_list", json!({"id":id,"group_id":two["id"]}))?;
    db.command("create_tag", json!({"name":"unrelated"}))?;
    db.sync_merge(&peer.sync_snapshot()?)?;
    let add = |db: &mut Workspace, req| local_command(db, root.path(), "add_step", req);
    let before = db.sync_heads()?;
    for variant in ["wrong", "missing", "unknown", "newer"] {
        let mut bad = request.clone();
        match variant {
            "wrong" => bad["expected_list_version"] = json!("wrong version"),
            "missing" => bad["expected_lists"]["observed_at"] = json!(null),
            "unknown" => bad["expected_lists"]["observed_at"] = json!("a".repeat(64)),
            _ => bad["expected_lists"]["observed_at"] = json!(before),
        }
        assert_eq!(add(&mut db, bad).unwrap_err().to_string(), "stale_version");
        assert_eq!(db.sync_heads()?, before);
    }
    let saved = add(&mut db, request.clone())?;
    assert_eq!(saved["steps"].as_array().unwrap().len(), 1);
    // Current text and ID match, but a name register also changed.
    let mut next = request;
    next["expected_version"] = saved["version"].clone();
    db.command("rename_list", json!({"id":id,"name":"Changed"}))?;
    db.command("rename_list", json!({"id":id,"name":"Project"}))?;
    let before = db.sync_heads()?;
    assert_eq!(add(&mut db, next).unwrap_err().to_string(), "stale_version");
    assert_eq!(db.sync_heads()?, before);
    drop(db);
    let mut db = Workspace::open(root.path())?;
    assert_eq!(
        db.command("get_task", json!({"id":task["id"]}))?["steps"],
        saved["steps"]
    );
    Ok(())
}

#[test]
fn explicit_group_must_match_the_choice_only_on_first_execution() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut db = Workspace::open(root.path())?;
    let target = db.command("create_group", json!({"name":"Ungrouped"}))?;
    let other = db.command("create_group", json!({"name":"Work"}))?;
    let group = target["id"].as_str().unwrap();
    let mut input = json!({
        "name":"Projects", "group_id":group, "idempotency_key":"create-once",
        "expected_lists":{"lang":"en","items":{},"group":{"id":group,"label":"Ungrouped"}}
    });
    let create = |db: &mut Workspace, args| local_command(db, root.path(), "create_list", args);
    let before = db.sync_heads()?;
    assert_eq!(
        create(&mut db, input.clone()).unwrap_err().to_string(),
        "stale_version"
    );
    let mut wrong = input.clone();
    wrong["expected_lists"]["group"] = json!({"id":other["id"],"label":"Work"});
    assert_eq!(
        create(&mut db, wrong).unwrap_err().to_string(),
        "stale_version"
    );
    assert_eq!(db.sync_heads()?, before);
    input["expected_lists"]["group"]["label"] = json!(format!("Ungrouped · {}", &group[..8]));
    let receipt = create(&mut db, input.clone())?;
    assert_eq!(receipt["group_id"], group);
    db.command("rename_group", json!({"id":group,"name":"Home"}))?;
    let changed = db.sync_heads()?;
    drop(db);
    let mut db = Workspace::open(root.path())?;
    assert_eq!(create(&mut db, input.clone())?, receipt);
    input["idempotency_key"] = json!("fresh");
    assert_eq!(
        create(&mut db, input).unwrap_err().to_string(),
        "stale_version"
    );
    assert_eq!(db.sync_heads()?, changed);
    Ok(())
}
