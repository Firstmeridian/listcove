use anyhow::Result;
use listcove_core::Workspace;
use listcove_host::{desktop_command, local_command};
use serde_json::{Value, json};

fn request(db: &Workspace, task: &Value, row: Value) -> Result<Value> {
    let list = task["list_id"].as_str().unwrap();
    Ok(json!({
        "expected_workspace_id":db.workspace_id()?, "expected_writer_id":db.writer_id(),
        "id":task["id"], "expected_version":task["version"],
        "expected_lists":{"lang":"en","items":{list:{"name":"Orders"}}},
        "expected_list_name":"Orders", "expected_row":row,
        "expected_query":{"view":"all","timezone":"UTC","today":"2027-04-01"}
    }))
}

#[test]
fn peer_changed_while_the_action_was_in_flight() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut db = Workspace::open(root.path())?;
    let list = db.command("create_list", json!({"name":"Orders"}))?;
    let a = db.command(
        "save_task",
        json!({"task":{"title":"Café","list_id":list["id"],"planned_date":"2027-04-02"}}),
    )?;
    let b = db.command(
        "save_task",
        json!({"task":{
            "title":"\u{feff}Cafe\u{301}","list_id":list["id"],"planned_date":"2027-04-03"
        }}),
    )?;
    let selected = request(
        &db,
        &a,
        json!({"planned_date":"2027-04-02","due_day":null,"due_minute":null}),
    )?;
    let run = |db: &mut Workspace, op, args| desktop_command(db, root.path(), op, args);
    let check = "check_task_selection";
    run(&mut db, check, selected.clone())?;
    local_command(
        &mut db,
        root.path(),
        "update_task",
        json!({"id":b["id"],"planned_date":"2027-04-02"}),
    )?;
    let revision = db.sync_heads()?;
    let target = json!({"id":a["id"]});
    let history = db.command("history", target.clone())?;
    for op in [check, "update_task", "set_task_completed"] {
        let mut args = selected.clone();
        match op {
            "update_task" => args["priority"] = json!("important"),
            "set_task_completed" => args["completed"] = json!(true),
            _ => (),
        }
        assert_eq!(
            run(&mut db, op, args).unwrap_err().to_string(),
            "stale_version"
        );
        assert_eq!(db.sync_heads()?, revision);
    }
    drop(db);
    let mut db = Workspace::open(root.path())?;
    assert_eq!(db.sync_heads()?, revision);
    assert_eq!(db.command("history", target.clone())?, history);
    assert_eq!(db.command("get_task", target)?["version"], a["version"]);
    local_command(
        &mut db,
        root.path(),
        "update_task",
        json!({"id":b["id"],"planned_date":"2027-04-05"}),
    )?;
    let mut done = selected;
    done["completed"] = json!(true);
    assert_eq!(
        run(&mut db, "set_task_completed", done)?["state"],
        "completed"
    );
    Ok(())
}

#[test]
fn desktop_requires_each_row_and_still_checks_the_target_version() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut db = Workspace::open(root.path())?;
    let list = db.command("create_list", json!({"name":"Orders"}))?;
    let a = db.command(
        "save_task",
        json!({"task":{"title":"One","list_id":list["id"]}}),
    )?;
    let selected = request(&db, &a, Value::Null)?;
    let run = |db: &mut Workspace, op, args| desktop_command(db, root.path(), op, args);
    let revision = db.sync_heads()?;
    for op in ["update_task", "set_task_completed", "check_task_selection"] {
        let mut args = selected.clone();
        match op {
            "update_task" => args["priority"] = json!("important"),
            "set_task_completed" => args["completed"] = json!(true),
            _ => (),
        }
        args.as_object_mut().unwrap().remove("expected_row");
        assert_eq!(
            run(&mut db, op, args.clone()).unwrap_err().to_string(),
            "invalid_field: expected_row"
        );
        args["expected_row"] = json!({});
        assert_eq!(
            run(&mut db, op, args).unwrap_err().to_string(),
            "stale_version"
        );
        assert_eq!(db.sync_heads()?, revision);
    }
    let mut bad_filter = selected.clone();
    bad_filter["expected_query"] = json!([]);
    assert_eq!(
        run(&mut db, "check_task_selection", bad_filter)
            .unwrap_err()
            .to_string(),
        "invalid_field: expected_query"
    );
    run(&mut db, "check_task_selection", selected.clone())?;
    local_command(
        &mut db,
        root.path(),
        "update_task",
        json!({"id":a["id"], "notes":"Peer"}),
    )?;
    let revision = db.sync_heads()?;
    let mut star = selected;
    star["priority"] = json!("important");
    assert_eq!(
        run(&mut db, "update_task", star.clone())
            .unwrap_err()
            .to_string(),
        "stale_version"
    );
    assert_eq!(db.sync_heads()?, revision);
    star["expected_version"] = db.command("get_task", json!({"id":a["id"]}))?["version"].take();
    assert_eq!(run(&mut db, "update_task", star)?["priority"], "important");
    Ok(())
}

#[test]
fn trash_identity_uses_deleted_peers_and_ignores_live_tasks() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut db = Workspace::open(root.path())?;
    let list = db.command("create_list", json!({"name":"Orders"}))?;
    let task = json!({"task":{"title":"One","list_id":list["id"]}});
    let a = db.command("save_task", task.clone())?;
    let b = db.command("save_task", task)?;
    let deleted = db.command("delete_task", json!({"id":a["id"]}))?;
    let mut restore = request(&db, &deleted, Value::Null)?;
    restore["expected_query"]["view"] = json!("trash");
    let run = |db: &mut Workspace, op, args| desktop_command(db, root.path(), op, args);
    run(&mut db, "check_task_selection", restore.clone())?;
    db.command("delete_task", json!({"id":b["id"]}))?;
    let revision = db.sync_heads()?;
    let mut missing = restore.clone();
    missing.as_object_mut().unwrap().remove("expected_row");
    assert_eq!(
        run(&mut db, "restore_task", missing)
            .unwrap_err()
            .to_string(),
        "invalid_field: expected_row"
    );
    assert_eq!(
        run(&mut db, "restore_task", restore.clone())
            .unwrap_err()
            .to_string(),
        "stale_version"
    );
    assert_eq!(db.sync_heads()?, revision);
    let id = a["id"].as_str().unwrap();
    let short = &id[id.len() - 8..];
    let shown = if b["id"].as_str().unwrap().ends_with(short) {
        id
    } else {
        short
    };
    restore["expected_row"] = json!({"code":format!("#{shown}")});
    assert_eq!(run(&mut db, "restore_task", restore)?["deleted"], false);
    drop(db);
    let mut db = Workspace::open(root.path())?;
    assert_eq!(
        db.command("get_task", json!({"id":a["id"]}))?["deleted"],
        false
    );
    assert_eq!(
        db.command("get_task", json!({"id":b["id"]}))?["deleted"],
        true
    );
    Ok(())
}

#[test]
fn filter_before_grouping_but_group_before_pagination_and_use_local_minutes() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut db = Workspace::open(root.path())?;
    let list = db.command("create_list", json!({"name":"Orders"}))?;
    let tag = db.command("create_tag", json!({"name":"Home"}))?;
    let due = |at| json!({"at":at,"timezone":"UTC"});
    let a = db.command(
        "save_task",
        json!({"task":{
            "title":"Billing","list_id":list["id"],"tag_ids":[tag["id"]],
            "due":due("2027-04-02T01:23:30Z")
        }}),
    )?;
    let b = db.command(
        "save_task",
        json!({"task":{
            "title":"Billing","list_id":list["id"],"due":due("2027-04-02T01:24:30Z")
        }}),
    )?;
    let mut selected = request(&db, &a, Value::Null)?;
    let check = |db: &mut Workspace, args: &Value| {
        desktop_command(db, root.path(), "check_task_selection", args.clone())
    };
    selected["expected_query"]["tag_ids"] = json!([tag["id"]]);
    check(&mut db, &selected)?;
    selected["expected_query"] = json!({
        "timezone":"America/Los_Angeles","dimension":"due",
        "from":"2027-04-01","to":"2027-04-01","limit":1
    });
    let mut search = selected["expected_query"].clone();
    search["expected_revision"] = db.sync_heads()?.into();
    let page = db.command("search_tasks", search)?;
    assert_eq!(page["total"], 2);
    assert_eq!(page["tasks"].as_array().unwrap().len(), 1);
    assert_eq!(
        check(&mut db, &selected).unwrap_err().to_string(),
        "stale_version"
    );
    selected["expected_row"] =
        json!({"planned_date":null,"due_day":"2027-04-01","due_minute":"18:23"});
    check(&mut db, &selected)?;
    let mut unfiltered = selected.clone();
    unfiltered["expected_query"] = json!({"timezone":"UTC"});
    assert_eq!(
        check(&mut db, &unfiltered).unwrap_err().to_string(),
        "stale_version"
    );
    unfiltered["expected_row"] =
        json!({"planned_date":null, "due_day":"2027-04-02", "due_minute":"01:23"});
    check(&mut db, &unfiltered)?;
    check(&mut db, &selected)?;
    // Neither the seconds nor the stored timezone distinguish these rows.
    let other = tempfile::tempdir()?;
    let mut peer = Workspace::open(other.path())?;
    peer.join_workspace(&db.workspace_id()?, &db.sync_snapshot()?)?;
    peer.command(
        "update_task",
        json!({"id":b["id"],"due":due("2027-04-02T01:23:59Z")}),
    )?;
    db.sync_merge(&peer.sync_snapshot()?)?;
    assert_eq!(
        check(&mut db, &selected).unwrap_err().to_string(),
        "stale_version"
    );
    selected["expected_query"]["tag_ids"] = json!([tag["id"]]);
    selected["expected_row"] = Value::Null;
    check(&mut db, &selected)?;
    db.command("delete_tag", json!({"id":tag["id"]}))?;
    assert_eq!(
        check(&mut db, &selected).unwrap_err().to_string(),
        "task_left_query"
    );
    Ok(())
}

#[test]
fn deleting_another_list_can_create_an_unassigned_namesake() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut db = Workspace::open(root.path())?;
    let first = db.command("create_list", json!({"name":"Orders"}))?;
    let second = db.command("create_list", json!({"name":"Invoices"}))?;
    let a = db.command(
        "save_task",
        json!({"task":{"title":"One","list_id":first["id"]}}),
    )?;
    db.command(
        "save_task",
        json!({"task":{
            "title":"One","list_id":second["id"],"planned_date":"2027-01-11"
        }}),
    )?;
    let mut selected = request(&db, &a, Value::Null)?;
    let check = |db: &mut Workspace, args: &Value| {
        desktop_command(db, root.path(), "check_task_selection", args.clone())
    };
    check(&mut db, &selected)?;
    db.command("delete_list", json!({"id":first["id"]}))?;
    selected["expected_lists"]["items"][first["id"].as_str().unwrap()] = Value::Null;
    selected["expected_list_name"] = Value::Null;
    selected["expected_query"]["view"] = json!("unassigned");
    check(&mut db, &selected)?;
    db.command("delete_list", json!({"id":second["id"]}))?;
    assert_eq!(
        check(&mut db, &selected).unwrap_err().to_string(),
        "stale_version"
    );
    selected["expected_row"] = json!({"planned_date":null,"due_day":null,"due_minute":null});
    check(&mut db, &selected)?;
    Ok(())
}
