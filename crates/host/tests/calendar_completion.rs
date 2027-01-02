use anyhow::Result;
use listcove_core::Workspace;
use listcove_host::desktop_command;
use serde_json::{Value, json};

#[test]
fn calendar_day_uses_actual_visible_peers_and_current_membership() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut db = Workspace::open(root.path())?;
    let list = db.command("create_list", json!({"name":"Work"}))?;
    let list_id = &list["id"];
    let mut task = json!({"title":"Visit","list_id":list_id,
        "due":{"at":"2027-02-28T20:10:03Z","timezone":"UTC"}});
    let first = db.command("save_task", json!({"task":task}))?;
    let owner =
        json!({"expected_workspace_id":db.workspace_id()?, "expected_writer_id":db.writer_id()});
    let search = |db: &mut Workspace| -> Result<Value> {
        let mut read = owner.clone();
        read["view"] = json!("all");
        read["timezone"] = json!("Asia/Hong_Kong");
        read["dimension"] = json!("due");
        read["calendar_lang"] = json!("en");
        read["from"] = json!("2027-03-01");
        read["to"] = json!("2027-03-31");
        read["expected_revision"] = json!(db.sync_heads()?);
        desktop_command(db, root.path(), "search_tasks", read)
    };
    let check =
        |db: &mut Workspace, args| desktop_command(db, root.path(), "set_task_completed", args);
    let mut args = owner.clone();
    args["expected_lists"] =
        json!({"lang":"en","items":{list_id.as_str().unwrap():{"name":"Work"}}});
    args["expected_list_name"] = json!("Work");
    args["expected_query"] = json!({"view":"all","timezone":"Asia/Hong_Kong","dimension":"due",
        "from":"2027-03-01","to":"2027-03-01"});
    args["expected_row"] = json!({"calendar":"en","day":"2027-03-01","minute":"04:10","hint":null});
    args["expected_version"] = first["version"].clone();
    args["id"] = first["id"].clone();
    args["completed"] = json!(true);
    let projection = search(&mut db)?;
    assert_eq!(projection["tasks"][0]["calendar_hint"], Value::Null);
    assert_eq!(projection["tasks"][0]["due_minute"], "04:10");
    let rev = db.sync_heads()?;
    for (field, name, value) in [
        ("expected_row", "day", json!("2027-03-02")),
        ("expected_row", "minute", json!("20:10")),
        ("expected_row", "calendar", json!("zh-CN")),
        ("expected_query", "timezone", json!("UTC")),
        ("expected_query", "dimension", json!("planned")),
        ("expected_query", "to", json!("2027-03-31")),
        ("expected_query", "state", json!("completed")),
    ] {
        let mut wrong = args.clone();
        wrong[field][name] = value;
        assert!(check(&mut db, wrong).is_err(), "{name}");
        assert_eq!(db.sync_heads()?, rev);
    }
    // The target version is unchanged, but another minute-alike now
    // requires an ID. A peer on another day or minute need not block us.
    task["due"]["at"] = json!("2027-02-28T20:10:59Z");
    let peer = db.command("save_task", json!({"task":task}))?;
    assert_eq!(
        check(&mut db, args.clone()).unwrap_err().to_string(),
        "stale_version"
    );
    let projection = search(&mut db)?;
    let rows = projection["tasks"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_ne!(rows[0]["calendar_hint"], rows[1]["calendar_hint"]);
    assert!(
        rows.iter()
            .all(|r| r["calendar_hint"].as_str().unwrap().starts_with("Work · #"))
    );
    db.command(
        "update_task",
        json!({"id":peer["id"],"due":{"at":"2027-02-28T20:11:00Z","timezone":"UTC"}}),
    )?;
    db.command("save_task",json!({"task":{"title":"Visit","list_id":list_id,"due":{"at":"2027-03-01T20:10:59Z","timezone":"UTC"}}}))?;
    let updated = check(&mut db, args)?;
    assert_eq!(updated["state"], "completed");
    assert!(updated.get("calendar_hint").is_none());
    drop(db);
    let mut db = Workspace::open(root.path())?;
    let ordinary = db.command("search_tasks", json!({}))?;
    for row in ordinary["tasks"].as_array().unwrap() {
        assert!(row.get("calendar_hint").is_none());
        assert_eq!(row["state"] == "completed", row["id"] == first["id"]);
    }
    Ok(())
}
