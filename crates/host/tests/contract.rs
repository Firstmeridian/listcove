use anyhow::Result;
use listcove_core::Workspace;
use listcove_host::{access, files, reminders};
use serde_json::{Value, json};

fn call(ws: &mut Workspace, token: &str, name: &str, args: Value) -> Result<Value> {
    access::mcp(
        ws,
        token,
        "tools/call",
        &json!({"name":name,"arguments":args}),
    )
}

#[test]
fn mcp_task_detail_and_search_hide_deleted_tags() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut ws = Workspace::open(dir.path())?;
    access::init(ws.connection())?;
    let auth = access::settings(&mut ws, "ai_create", json!({"name":"Inbox reader"}))?;
    let token = auth["token"].as_str().unwrap();
    access::settings(
        &mut ws,
        "ai_grant",
        json!({"id":auth["id"],"tools":[],"list_ids":["inbox"]}),
    )?;
    let keep = ws.command("create_tag", json!({"name":"Visible"}))?["id"].clone();
    let remove = ws.command("create_tag", json!({"name":"Retired"}))?["id"].clone();
    let task = ws.command(
        "save_task",
        json!({"task":{"title":"Tagged","tag_ids":[keep,remove]}}),
    )?;
    let id = json!({"id":task["id"]});
    let before = call(&mut ws, token, "get_task", id.clone())?;
    let original_tags = before["structuredContent"]["tag_ids"].as_array().unwrap();
    assert_eq!(original_tags.len(), 2);
    assert!(original_tags.contains(&remove));
    ws.command("delete_tag", json!({"id":remove}))?;
    let core = ws.command("get_task", id.clone())?;
    let detail = call(&mut ws, token, "get_task", id)?;
    let result = call(&mut ws, token, "search_tasks", json!({}))?;
    let tags = call(&mut ws, token, "list_tags", json!({}))?;
    assert_eq!(result["structuredContent"]["tasks"][0]["id"], task["id"]);
    assert_eq!(core["tag_ids"], json!([keep]));
    assert_eq!(detail["structuredContent"]["tag_ids"], core["tag_ids"]);
    assert_eq!(
        result["structuredContent"]["tasks"][0]["tag_ids"],
        core["tag_ids"]
    );
    assert_eq!(
        tags["structuredContent"]["tags"],
        json!([{"id":keep,"name":"Visible"}])
    );
    Ok(())
}

#[test]
fn lowercase_rfc3339_reminder_reaches_delivery_at_its_deadline() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut ws = Workspace::open(dir.path())?;
    let wid = ws.workspace_id()?;
    access::init(ws.connection())?;
    reminders::init(ws.connection())?;
    reminders::set(ws.connection(), &wid, true)?;
    let auth = access::settings(&mut ws, "ai_create", json!({"name":"Scheduler"}))?;
    access::settings(
        &mut ws,
        "ai_grant",
        json!({"id":auth["id"],"tools":["create_tasks"],"list_ids":["inbox"]}),
    )?;
    let added = call(
        &mut ws,
        auth["token"].as_str().unwrap(),
        "create_tasks",
        json!({
            "tasks":[
                {"title":"Lowercase","list_id":"inbox","reminder":{"at":"2026-12-07t09:00:01.123z","timezone":"UTC"}},
                {"title":"Next","list_id":"inbox","reminder":{"at":"2026-12-07T17:00:01.124+08:00","timezone":"Asia/Hong_Kong"}}
            ],
            "idempotency_key":"two-instants"
        }),
    )?;
    assert_eq!(added["isError"], false, "{added}");
    let due = chrono::DateTime::parse_from_rfc3339("2026-12-07T09:00:01.123Z")?.to_utc();
    let millisecond = chrono::TimeDelta::milliseconds(1);
    assert_eq!(
        reminders::next_deadline(ws.connection(), &wid)?,
        Some(due.timestamp_millis())
    );
    assert_eq!(
        reminders::tick(ws.connection(), &wid, due - millisecond, |_| panic!(
            "too early"
        ))?,
        0
    );
    assert_eq!(
        reminders::tick(ws.connection(), &wid, due, |titles| {
            assert_eq!(titles, ["Lowercase"]);
            Ok(())
        })?,
        1
    );
    drop(ws);
    let ws = Workspace::open(dir.path())?;
    let next = due + millisecond;
    assert_eq!(
        reminders::next_deadline(ws.connection(), &wid)?,
        Some(next.timestamp_millis())
    );
    assert_eq!(
        reminders::tick(ws.connection(), &wid, next, |titles| {
            assert_eq!(titles, ["Next"]);
            Ok(())
        })?,
        1
    );
    assert_eq!(reminders::next_deadline(ws.connection(), &wid)?, None);
    assert_eq!(
        reminders::tick(ws.connection(), &wid, next, |_| panic!(
            "duplicate delivery"
        ))?,
        0
    );
    Ok(())
}

#[test]
fn credential_scope_and_lost_response_replay() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut ws = Workspace::open(dir.path())?;
    access::init(ws.connection())?;
    let secret = ws.command("create_list", json!({"name":"Private"}))?["id"].clone();
    let hidden = ws.command(
        "create_tasks",
        json!({"tasks":[{"title":"Hidden","list_id":secret}]}),
    )?["tasks"][0]["id"]
        .clone();
    let auth = access::settings(&mut ws, "ai_create", json!({"name":"Editor"}))?;
    let token = auth["token"].as_str().unwrap();
    let denied = call(
        &mut ws,
        token,
        "create_tasks",
        json!({"tasks":[{"title":"Only once","list_id":"inbox"}],"idempotency_key":"batch"}),
    )?;
    assert_eq!(denied["isError"], true);
    access::settings(
        &mut ws,
        "ai_grant",
        json!({"id":auth["id"],"tools":["create_tasks","update_task","set_task_completed"],"list_ids":["inbox"]}),
    )?;
    let create =
        json!({"tasks":[{"title":"Only once","list_id":"inbox"}],"idempotency_key":"batch"});
    let a = call(&mut ws, token, "create_tasks", create.clone())?;
    assert_eq!(a["isError"], false, "{a}");
    drop(ws);
    let mut ws = Workspace::open(dir.path())?;
    let b = call(&mut ws, token, "create_tasks", create.clone())?;
    assert_eq!(a, b);
    let tid = &a["structuredContent"]["object_ids"][0];
    let scope = call(&mut ws, token, "search_tasks", json!({}))?;
    assert_eq!(scope["structuredContent"]["total"], 1);
    assert_eq!(
        call(&mut ws, token, "get_task", json!({"id":hidden}))?["isError"],
        true
    );
    assert_eq!(
        call(
            &mut ws,
            token,
            "update_task",
            json!({"id":tid,"list_id":secret,"idempotency_key":"move"})
        )?["isError"],
        true
    );
    assert_eq!(
        call(
            &mut ws,
            token,
            "update_task",
            json!({"id":tid,"state":"completed","idempotency_key":"state"})
        )?["isError"],
        true
    );
    assert_eq!(
        call(
            &mut ws,
            token,
            "create_tasks",
            json!({"tasks":[{"title":"Different","list_id":"inbox"}],"idempotency_key":"batch"})
        )?["isError"],
        true
    );
    let invalid = json!({"tasks":[{"title":"Must roll back","list_id":"inbox"},{"title":" ","list_id":"inbox"}],"idempotency_key":"broken"});
    assert_eq!(
        call(&mut ws, token, "create_tasks", invalid)?["isError"],
        true
    );
    assert_eq!(
        call(&mut ws, token, "search_tasks", json!({}))?["structuredContent"]["total"],
        1
    );
    access::settings(
        &mut ws,
        "ai_grant",
        json!({"id":auth["id"],"tools":[],"list_ids":["inbox"]}),
    )?;
    assert_eq!(
        call(&mut ws, token, "create_tasks", create.clone())?["isError"],
        true
    );
    access::settings(&mut ws, "ai_revoke", json!({"id":auth["id"]}))?;
    assert!(call(&mut ws, token, "create_tasks", create).is_err());
    assert!(
        !access::settings(&mut ws, "ai_state", json!({}))?
            .to_string()
            .contains("Only once")
    );
    Ok(())
}
#[test]
fn due_reminders_follow_committed_remote_state_and_restart() -> Result<()> {
    let a = tempfile::tempdir()?;
    let b = tempfile::tempdir()?;
    let mut ws = Workspace::open(a.path())?;
    reminders::init(ws.connection())?;
    let wid = ws.workspace_id()?;
    let now = chrono::Utc::now();
    let reminder = json!({"at":"2024-03-10T12:00:00Z","timezone":"America/New_York"});
    let created=ws.command("create_tasks",json!({"tasks":[{"title":"One","reminder":reminder},{"title":"Two","reminder":reminder},{"title":"Three","reminder":reminder}]}))?;
    assert_eq!(
        reminders::tick(ws.connection(), &wid, now, |_| panic!("disabled"))?,
        0
    );
    let mut peer = Workspace::open(b.path())?;
    peer.join_workspace(&wid, &ws.sync_snapshot()?)?;
    peer.command(
        "set_task_completed",
        json!({"id":created["tasks"][0]["id"],"completed":true}),
    )?;
    peer.command("update_task",json!({"id":created["tasks"][1]["id"],"reminder":{"at":"2099-12-31T00:00:00Z","timezone":"UTC"}}))?;
    ws.sync_merge(&peer.sync_snapshot()?)?;
    reminders::set(ws.connection(), &wid, true)?;
    drop(ws);
    let mut ws = Workspace::open(a.path())?;
    assert!(
        reminders::tick(ws.connection(), &wid, now, |_| anyhow::bail!(
            "system unavailable"
        ))
        .is_err()
    );
    assert_eq!(
        reminders::tick(ws.connection(), &wid, now, |titles| {
            assert_eq!(titles, ["Three"]);
            Ok(())
        })?,
        1
    );
    assert_eq!(
        reminders::tick(ws.connection(), &wid, now, |_| panic!("duplicate"))?,
        0
    );
    let id = &created["tasks"][2]["id"];
    ws.command("update_task", json!({"id":id,"notes":"Unrelated edit"}))?;
    assert_eq!(
        reminders::tick(ws.connection(), &wid, now, |_| panic!(
            "unrelated edit repeated notification"
        ))?,
        0
    );
    ws.command("update_task", json!({"id":id,"reminder":null}))?;
    ws.command("update_task", json!({"id":id,"reminder":reminder}))?;
    assert_eq!(
        reminders::tick(ws.connection(), &wid, now, |titles| {
            assert_eq!(titles, ["Three"]);
            Ok(())
        })?,
        1
    );
    let stats = files::stats(&mut ws, json!({"timezone":"Asia/Hong_Kong"}))?;
    assert_eq!(
        (
            stats["total"].as_u64(),
            stats["completion_actions"].as_u64()
        ),
        (Some(3), Some(1))
    );
    ws.command(
        "set_task_completed",
        json!({"id":created["tasks"][0]["id"],"completed":false}),
    )?;
    let stats = files::stats(&mut ws, json!({}))?;
    assert_eq!(stats["completed"], 0);
    assert_eq!(stats["completion_actions"], 1);
    Ok(())
}
