use anyhow::Result;
use listcove_core::Workspace;
use listcove_host::{access, files, local_command, reminders};
use serde_json::{Value, json};

fn call(ws: &mut Workspace, token: &str, name: &str, args: Value) -> Result<Value> {
    access::mcp(
        ws,
        token,
        "tools/call",
        &json!({"name":name,"arguments":args}),
    )
}

fn tool_error(reply: &Value) -> Result<Value> {
    assert_eq!(reply["isError"], true);
    Ok(serde_json::from_str(
        reply["content"][0]["text"].as_str().unwrap(),
    )?)
}

#[test]
fn desktop_and_direct_replays_keep_their_own_receipts_and_later_edits() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut ws = Workspace::open(dir.path())?;
    let save = |ws: &mut Workspace, client: &str, args: Value| match client {
        "ui" => local_command(ws, dir.path(), "save_task", args),
        "ui/save" => ws.command("save_task", args),
        _ => unreachable!(),
    };
    // Both clients use identical creation requests and the same pair of keys.
    let create = json!({"idempotency_key":"create","task":{"title":"Check","notes":"A"}});
    let mut edits = Vec::new();
    for client in ["ui", "ui/save"] {
        let original = save(&mut ws, client, create.clone())?;
        let id = &original["id"];
        let request = json!({
            "id":id,"expected_version":original["version"],"idempotency_key":"edit",
            "task":{"notes":"B"}
        });
        let receipt = save(&mut ws, client, request.clone())?;
        let current = ws.command(
            "update_task",
            json!({"id":id,"expected_version":receipt["version"],"notes":"A"}),
        )?;
        assert_eq!(receipt["notes"], "B");
        assert_eq!(current["notes"], "A");
        assert_ne!(receipt["version"], original["version"]);
        assert_ne!(current["version"], receipt["version"]);
        assert_ne!(current["version"], original["version"]);
        let history = ws.command("history", json!({"id":id}))?;
        assert_eq!(history["events"].as_array().unwrap().len(), 3);
        edits.push((client, original, request, receipt, current, history));
    }
    assert_ne!(edits[0].1["id"], edits[1].1["id"]);
    let heads = ws.sync_heads()?;
    for restart in [false, true] {
        if restart {
            drop(ws);
            ws = Workspace::open(dir.path())?;
        }
        for (client, original, request, receipt, current, history) in &edits {
            let stored: String = ws.connection().query_row(
                "SELECT result FROM command_receipt WHERE client=? AND op='save_task' AND key='edit'",
                [client],
                |r| r.get(0),
            )?;
            assert_eq!(serde_json::from_str::<Value>(&stored)?, *receipt);
            assert_eq!(save(&mut ws, client, create.clone())?, *original);
            assert_eq!(save(&mut ws, client, request.clone())?, *receipt);
            let mut changed = request.clone();
            changed["expected_version"] = current["version"].clone();
            assert_eq!(
                save(&mut ws, client, changed).unwrap_err().to_string(),
                "idempotency_key_reused"
            );
            let task = json!({"id":original["id"]});
            assert_eq!(ws.command("get_task", task.clone())?, *current);
            assert_eq!(ws.command("history", task)?, *history);
        }
        assert_eq!(ws.sync_heads()?, heads);
        assert_eq!(ws.command("search_tasks", json!({}))?["total"], 2);
    }
    Ok(())
}

#[test]
fn desktop_creates_check_the_workspace_before_writes_and_replays() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut ws = Workspace::open(dir.path())?;
    let workspace = ws.workspace_id()?;
    let create = |ws: &mut Workspace, op, args| local_command(ws, dir.path(), op, args);
    let mut saved = vec![];
    for op in ["create_tag", "create_group", "create_list", "save_task"] {
        let mut input = if op == "save_task" {
            json!({"task":{"title":"A"}})
        } else {
            json!({"name":"A"})
        };
        input["idempotency_key"] = json!("shared-key");
        input["expected_workspace_id"] = json!("other");
        let heads = ws.sync_heads()?;
        assert_eq!(
            create(&mut ws, op, input.clone()).unwrap_err().to_string(),
            "workspace_changed"
        );
        assert_eq!(ws.sync_heads()?, heads);
        input["expected_workspace_id"] = json!(workspace);
        let receipt = create(&mut ws, op, input.clone())?;
        if let Some(kind) = op.strip_prefix("create_") {
            ws.command(
                &format!("rename_{kind}"),
                json!({"id":receipt["id"],"name":"B"}),
            )?;
        }
        saved.push((op, input, receipt));
    }
    let before = ws.command("snapshot", json!({}))?;
    drop(ws);
    let mut ws = Workspace::open(dir.path())?;
    let heads = ws.sync_heads()?;
    for (op, input, receipt) in saved {
        for wrong in [json!("other"), Value::Null, json!(1)] {
            let mut stale = input.clone();
            stale["expected_workspace_id"] = wrong;
            assert_eq!(
                create(&mut ws, op, stale).unwrap_err().to_string(),
                "workspace_changed"
            );
        }
        assert_eq!(create(&mut ws, op, input.clone())?, receipt);
        let mut changed = input;
        if op == "save_task" {
            changed["task"]["title"] = json!("B");
        } else {
            changed["name"] = json!("B");
        }
        assert_eq!(
            create(&mut ws, op, changed).unwrap_err().to_string(),
            "idempotency_key_reused"
        );
    }
    assert_eq!(ws.sync_heads()?, heads);
    assert_eq!(ws.command("snapshot", json!({}))?, before);
    Ok(())
}

#[test]
fn mcp_counts_unicode_key_characters_and_replays_the_exact_key() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut ws = Workspace::open(root.path())?;
    access::init(ws.connection())?;
    let client = access::settings(&mut ws, "ai_create", json!({"name":"Writer"}))?;
    let token = client["token"].as_str().unwrap();
    access::settings(
        &mut ws,
        "ai_grant",
        json!({"id":client["id"],"tools":["create_tasks"],"list_ids":["inbox"]}),
    )?;
    let args = |key: &str| {
        json!({
            "tasks":[{"title":"Once per key","list_id":"inbox"}],"idempotency_key":key
        })
    };
    let mut receipts = Vec::new();
    for key in [
        "保".repeat(86),
        "🪄".repeat(256),
        format!("{}a", "🪄".repeat(255)),
    ] {
        let saved = call(&mut ws, token, "create_tasks", args(&key))?;
        assert_eq!(saved["isError"], false, "{saved}");
        receipts.push((key, saved));
    }
    let heads = ws.sync_heads()?;
    drop(ws);
    let mut ws = Workspace::open(root.path())?;
    for (key, saved) in &receipts {
        assert_eq!(&call(&mut ws, token, "create_tasks", args(key))?, saved);
        let mut other = args(key);
        other["tasks"][0]["title"] = json!("Different");
        let conflict = call(&mut ws, token, "create_tasks", other)?;
        assert_eq!(tool_error(&conflict)?["code"], "idempotency_conflict");
    }
    for key in [
        "".to_string(),
        "保".repeat(257),
        "🪄".repeat(257),
        "a".repeat(257),
    ] {
        let rejected = call(&mut ws, token, "create_tasks", args(&key))?;
        let error = tool_error(&rejected)?;
        assert_eq!(error["code"], "invalid_input");
        assert_eq!(error["field"], "/idempotency_key");
        let direct = ws.command_idempotent("create_tasks", json!({}), "local", &key);
        assert_eq!(direct.unwrap_err().to_string(), "invalid_idempotency_key");
    }
    assert_eq!(heads, ws.sync_heads()?);
    let rows = call(&mut ws, token, "search_tasks", json!({}))?;
    assert_eq!(rows["structuredContent"]["total"], 3);
    Ok(())
}

#[test]
fn mcp_paginates_all_read_tools_with_json_schema_integers() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut ws = Workspace::open(root.path())?;
    access::init(ws.connection())?;
    let client = access::settings(&mut ws, "ai_create", json!({"name":"Reader"}))?;
    let token = client["token"].as_str().unwrap();
    let mut lists = Vec::new();
    for name in ["A", "B", "Private"] {
        let task = ws.command(
            "save_task",
            json!({
                "task":{"title":name},"new_list":{"name":name},"new_tags":[{"name":name}]
            }),
        )?;
        if name != "Private" {
            lists.push(task["list_id"].clone());
        }
    }
    access::settings(
        &mut ws,
        "ai_grant",
        json!({"id":client["id"],"tools":[],"list_ids":lists}),
    )?;
    for (name, field) in [
        ("list_lists", "lists"),
        ("list_tags", "tags"),
        ("search_tasks", "tasks"),
    ] {
        let all = call(&mut ws, token, name, json!({}))?;
        let results = &all["structuredContent"][field];
        assert_eq!(results.as_array().unwrap().len(), 2);
        for args in [r#"{"offset":1,"limit":1}"#, r#"{"offset":1.0,"limit":1e0}"#] {
            let page = call(&mut ws, token, name, serde_json::from_str(args)?)?;
            assert_eq!(
                page["structuredContent"],
                json!({(field):[results[1]],"total":2}),
                "{name}"
            );
        }
        for args in [
            json!({"offset":0.5}),
            json!({"limit":0.0}),
            json!({"limit":201.0}),
            json!({"offset":100000001.0}),
        ] {
            let rejected = call(&mut ws, token, name, args)?;
            assert_eq!(tool_error(&rejected)?["code"], "invalid_input", "{name}");
        }
    }
    Ok(())
}

#[test]
fn mcp_reads_complete_saved_task_against_its_advertised_output_schemas() -> Result<()> {
    use listcove_host::ipc;
    use std::sync::{Arc, Mutex};

    let root = tempfile::tempdir()?;
    let mut ws = Workspace::open(root.path())?;
    access::init(ws.connection())?;
    let client = access::settings(&mut ws, "ai_create", json!({"name":"Reader"}))?;
    let token = client["token"].as_str().unwrap();
    // The core's byte limit also permits characters that expand when JSON-escaped.
    let note = "\u{0001}".repeat(262_144);
    let tags: Vec<_> = (0..1025)
        .map(|n| json!({"name":format!("Tag {n}")}))
        .collect();
    let task = ws.command(
        "save_task",
        json!({"task":{"title":"Complete task","notes":note},"new_tags":tags}),
    )?;
    let ws = Mutex::new(ws);
    let _server = ipc::listen(
        root.path(),
        Arc::new(move |token, method, params| {
            access::mcp(&mut ws.lock().unwrap(), token, method, params)
        }),
    )?;
    let descriptor = ipc::request(root.path(), token, "tools/list", &json!({}))?;
    for (name, args) in [
        ("search_tasks", json!({})),
        ("get_task", json!({"id":task["id"]})),
    ] {
        let schema = descriptor["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["name"] == name)
            .unwrap();
        let reply = ipc::request(
            root.path(),
            token,
            "tools/call",
            &json!({"name":name,"arguments":args}),
        )?;
        assert_eq!(reply["isError"], false);
        let structured = &reply["structuredContent"];
        assert!(
            jsonschema::validator_for(&schema["outputSchema"])?.is_valid(structured),
            "{name} output schema"
        );
        let text: Value = serde_json::from_str(reply["content"][0]["text"].as_str().unwrap())?;
        assert!(text == *structured);
        let task = if name == "get_task" {
            assert!(structured["notes"].as_str() == Some(note.as_str()));
            structured
        } else {
            &structured["tasks"][0]
        };
        assert_eq!(task["tag_ids"].as_array().unwrap().len(), 1025);
    }
    Ok(())
}

#[test]
fn replay_after_removing_the_last_visible_tag_checks_current_grants() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let mut ws = Workspace::open(tmp.path())?;
    access::init(ws.connection())?;
    let client = access::settings(&mut ws, "ai_create", json!({"name":"Scoped editor"}))?;
    let token = client["token"].as_str().unwrap();
    let grant = json!({"id":client["id"],"tools":["update_task"],"list_ids":["inbox"]});
    access::settings(&mut ws, "ai_grant", grant.clone())?;
    let tag = ws.command("create_tag", json!({"name":"Tag"}))?["id"].clone();
    let task = ws.command(
        "save_task",
        json!({"task":{"title":"Tagged","tag_ids":[tag]}}),
    )?;
    let args = json!({"id":task["id"],"remove_tags":[tag],"idempotency_key":"remove-last","expected_version":task["version"]});
    let saved = call(&mut ws, token, "update_task", args.clone())?;
    assert_eq!(
        saved["structuredContent"],
        json!({"object_ids":[task["id"]],"saved":"local"})
    );
    let committed = ws.sync_heads()?;
    drop(ws);
    let mut ws = Workspace::open(tmp.path())?;
    assert_eq!(
        call(&mut ws, token, "list_tags", json!({}))?["structuredContent"]["total"],
        0
    );
    assert_eq!(saved, call(&mut ws, token, "update_task", args.clone())?);

    let mut changed = args.clone();
    changed["notes"] = json!("new request");
    assert_eq!(
        tool_error(&call(&mut ws, token, "update_task", changed)?)?["code"],
        "idempotency_conflict"
    );
    let mut fresh = args.clone();
    fresh["idempotency_key"] = json!("new key");
    assert_eq!(
        tool_error(&call(&mut ws, token, "update_task", fresh)?)?["code"],
        "object_unavailable"
    );
    let second = access::settings(&mut ws, "ai_create", json!({"name":"Different client"}))?;
    let mut second_grant = grant.clone();
    second_grant["id"] = second["id"].clone();
    access::settings(&mut ws, "ai_grant", second_grant)?;
    assert_eq!(
        tool_error(&call(
            &mut ws,
            second["token"].as_str().unwrap(),
            "update_task",
            args.clone()
        )?)?["code"],
        "object_unavailable"
    );
    assert_eq!(ws.sync_heads()?, committed);

    let mut no_lists = grant.clone();
    no_lists["list_ids"] = json!([]);
    access::settings(&mut ws, "ai_grant", no_lists)?;
    assert_eq!(
        tool_error(&call(&mut ws, token, "update_task", args.clone())?)?["code"],
        "object_unavailable"
    );
    let mut read_only = grant;
    read_only["tools"] = json!([]);
    access::settings(&mut ws, "ai_grant", read_only)?;
    assert_eq!(
        tool_error(&call(&mut ws, token, "update_task", args.clone())?)?["code"],
        "permission_denied"
    );
    access::settings(&mut ws, "ai_revoke", json!({"id":client["id"]}))?;
    assert_eq!(
        call(&mut ws, token, "update_task", args)
            .unwrap_err()
            .to_string(),
        "credential_denied"
    );
    Ok(())
}

#[test]
fn tagged_batch_replay_requires_every_returned_task_to_remain_in_scope() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let mut ws = Workspace::open(tmp.path())?;
    access::init(ws.connection())?;
    let client = access::settings(&mut ws, "ai_create", json!({"name":"Batch editor"}))?;
    let token = client["token"].as_str().unwrap();
    access::settings(
        &mut ws,
        "ai_grant",
        json!({"id":client["id"],"tools":["create_tasks"],"list_ids":["inbox"]}),
    )?;
    let tag = ws.command("create_tag", json!({"name":"Tag"}))?["id"].clone();
    let initial = ws.command(
        "save_task",
        json!({"task":{"title":"Original","tag_ids":[tag]}}),
    )?;
    let args = json!({"tasks":[{"title":"First","list_id":"inbox"},{"title":"Second","list_id":"inbox","tag_ids":[tag]}],"idempotency_key":"tagged-batch"});
    let saved = call(&mut ws, token, "create_tasks", args.clone())?;
    let ids = saved["structuredContent"]["object_ids"].as_array().unwrap();
    assert_eq!(ids.len(), 2);
    for id in [&initial["id"], &ids[1]] {
        ws.command("update_task", json!({"id":id,"remove_tags":[tag]}))?;
    }
    assert_eq!(saved, call(&mut ws, token, "create_tasks", args.clone())?);
    let mut fresh = args.clone();
    fresh["idempotency_key"] = json!("another-batch");
    let denied = call(&mut ws, token, "create_tasks", fresh)?;
    assert_eq!(
        tool_error(&denied)?,
        json!({"code":"object_unavailable","field":"/tasks/1/tag_ids"})
    );
    let private = ws.command("create_list", json!({"name":"Other"}))?;
    ws.command("update_task", json!({"id":ids[1],"list_id":private["id"]}))?;
    let before = ws.sync_heads()?;
    let denied = call(&mut ws, token, "create_tasks", args)?;
    assert_eq!(tool_error(&denied)?, json!({"code":"object_unavailable"}));
    assert!(!denied.to_string().contains(ids[1].as_str().unwrap()));
    assert_eq!(before, ws.sync_heads()?);
    Ok(())
}

#[test]
fn fresh_restore_cannot_reactivate_previous_local_access() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let local = tmp.path().join("installation");
    let root_b = tmp.path().join("other-device");
    let mut ws = Workspace::open(&local)?;
    let mut b = Workspace::open(&root_b)?;
    let aid = ws.workspace_id()?;
    let bid = b.workspace_id()?;
    let path_a = json!({"path":tmp.path().join("a.lcb")});
    let path_b = json!({"path":tmp.path().join("b.lcb")});
    listcove_host::local_command(&mut ws, &local, "backup", path_a.clone())?;
    listcove_host::local_command(&mut b, &root_b, "backup", path_b.clone())?;
    let bytes_a = ws.sync_snapshot()?;
    access::init(ws.connection())?;
    reminders::init(ws.connection())?;
    let local_auth = access::settings(&mut ws, "ai_create", json!({"name":"Original reader"}))?;
    let token = local_auth["token"].as_str().unwrap();
    reminders::set(ws.connection(), &aid, true)?;

    assert!(
        listcove_host::local_command(&mut ws, &local, "restore_backup", path_a.clone()).is_err()
    );
    ws.connection().execute_batch("CREATE TEMP TRIGGER fail_adopt BEFORE INSERT ON native BEGIN SELECT RAISE(ABORT,'forced save failure'); END;")?;
    assert!(
        listcove_host::local_command(&mut ws, &local, "restore_backup", path_b.clone()).is_err()
    );
    assert_eq!(ws.workspace_id()?, aid);
    assert_eq!(
        call(&mut ws, token, "list_lists", json!({}))?["isError"],
        false
    );
    ws.connection().execute_batch("DROP TRIGGER fail_adopt")?;
    listcove_host::local_command(&mut ws, &local, "restore_backup", path_b)?;
    drop(ws);

    let mut ws = Workspace::open(&local)?;
    // B also contains just its original Inbox. Neither a restore nor a join
    // can return the local host to A's former credential and reminder scopes.
    assert!(listcove_host::local_command(&mut ws, &local, "restore_backup", path_a).is_err());
    assert!(ws.join_workspace(&aid, &bytes_a).is_err());
    assert_eq!(ws.workspace_id()?, bid);
    let denied = call(&mut ws, token, "list_lists", json!({})).unwrap_err();
    assert_eq!(denied.to_string(), "credential_denied");
    assert!(!reminders::enabled(ws.connection(), &bid)?);
    assert!(reminders::enabled(ws.connection(), &aid)?);

    let task = b.command("save_task", json!({"task":{"title":"After pairing"}}))?;
    let bytes_b = b.sync_snapshot()?;
    ws.join_workspace(&bid, &bytes_b)?;
    ws.join_workspace(&bid, &bytes_b)?;
    assert_eq!(ws.sync_heads()?, b.sync_heads()?);
    assert_eq!(
        ws.command("get_task", json!({"id":task["id"]}))?["title"],
        "After pairing"
    );
    Ok(())
}

#[test]
fn legacy_migration_preserves_the_initialization_boundary() -> Result<()> {
    fn reopen_as_v1(ws: Workspace, path: &std::path::Path) -> Result<Workspace> {
        ws.connection()
            .execute_batch("DROP TABLE pending_workspace_adoption; PRAGMA user_version=1;")?;
        drop(ws);
        Workspace::open(path)
    }
    let tmp = tempfile::tempdir()?;
    let a = Workspace::open(&tmp.path().join("source"))?;
    let aid = a.workspace_id()?;
    let bytes = a.sync_snapshot()?;
    let root = tmp.path().join("pristine-legacy");
    let legacy = Workspace::open(&root)?;
    let mut eligible = reopen_as_v1(legacy, &root)?;
    eligible.join_workspace(&aid, &bytes)?;
    let mut adopted = reopen_as_v1(eligible, &root)?;

    let other = Workspace::open(&tmp.path().join("third"))?;
    assert!(
        adopted
            .join_workspace(&other.workspace_id()?, &other.sync_snapshot()?)
            .is_err()
    );
    assert_eq!(adopted.workspace_id()?, aid);

    for prior in ["mcp", "peers"] {
        let root = tmp.path().join(prior);
        let legacy = Workspace::open(&root)?;
        if prior == "mcp" {
            access::init(legacy.connection())?;
            legacy.connection().execute(
                "INSERT INTO mcp_client VALUES('old',?,'old','unused','[]','null')",
                [&aid],
            )?;
        } else {
            std::fs::create_dir(root.join("device"))?;
            std::fs::write(
                root.join("device/peers.json"),
                serde_json::to_vec(&json!({"peers":{"previous-device":{"workspace":aid}}}))?,
            )?;
        }
        let mut legacy = reopen_as_v1(legacy, &root)?;
        assert!(legacy.join_workspace(&aid, &bytes).is_err(), "{prior}");
    }
    let stale_root = tmp.path().join("retained-device");
    std::fs::create_dir_all(stale_root.join("device"))?;
    std::fs::write(
        stale_root.join("device/device-key.json"),
        b"existing identity",
    )?;
    let mut rebuilt = Workspace::open(&stale_root)?;
    assert!(rebuilt.join_workspace(&aid, &bytes).is_err());
    Ok(())
}

#[test]
fn scoped_client_loses_unassigned_tasks_and_their_tags_after_list_deletion() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut ws = Workspace::open(dir.path())?;
    access::init(ws.connection())?;
    let auth = access::settings(&mut ws, "ai_create", json!({"name":"Scoped"}))?;
    let full = access::settings(&mut ws, "ai_create", json!({"name":"Workspace"}))?;
    let token = auth["token"].as_str().unwrap();
    let full_token = full["token"].as_str().unwrap();
    let list = ws.command("create_list", json!({"name":"Former"}))?["id"].clone();
    let tag = ws.command("create_tag", json!({"name":"Former tag"}))?["id"].clone();
    let grant = json!({
        "id":auth["id"], "tools":["create_tasks","update_task","set_task_completed"],
        "list_ids":[list,"inbox"]
    });
    access::settings(&mut ws, "ai_grant", grant.clone())?;
    let batch = json!({"idempotency_key":"original","tasks":[
        {"title":"Live","list_id":"inbox"}, {"title":"Former","list_id":list}
    ]});
    let created = call(&mut ws, token, "create_tasks", batch.clone())?;
    let ids = &created["structuredContent"]["object_ids"];
    let id = &ids[1];
    ws.command("update_task", json!({"id":id,"add_tags":[tag]}))?;
    let update = json!({"id":id, "notes":"Before", "idempotency_key":"edit"});
    let saved = call(&mut ws, token, "update_task", update.clone())?;
    assert_eq!(saved["isError"], false);
    assert_eq!(call(&mut ws, token, "update_task", update.clone())?, saved);
    assert_eq!(
        call(&mut ws, token, "list_tags", json!({}))?["structuredContent"]["total"],
        1
    );
    let mut peer = Workspace::open(&dir.path().join("peer"))?;
    peer.join_workspace(&ws.workspace_id()?, &ws.sync_snapshot()?)?;
    peer.command("delete_list", json!({"id":list}))?;
    ws.sync_merge(&peer.sync_snapshot()?)?;
    ws.command("update_task", json!({"id":id,"notes":"Private"}))?;
    drop(ws);

    let mut ws = Workspace::open(dir.path())?;
    let heads = ws.sync_heads()?;
    let detail = json!({"id":id});
    for (op, input) in [
        ("get_task", detail.clone()),
        ("create_tasks", batch),
        ("update_task", update),
        (
            "update_task",
            json!({"id":id,"notes":"Late","idempotency_key":"late"}),
        ),
        (
            "set_task_completed",
            json!({"id":id,"completed":true,"idempotency_key":"done"}),
        ),
        (
            "update_task",
            json!({"id":ids[0],"add_tags":[tag],"idempotency_key":"tag"}),
        ),
    ] {
        let denied = call(&mut ws, token, op, input)?;
        assert_eq!(tool_error(&denied)?["code"], "object_unavailable", "{op}");
        assert!(!denied.to_string().contains(id.as_str().unwrap()));
    }
    assert!(access::settings(&mut ws, "ai_grant", grant).is_err());
    assert_eq!(ws.sync_heads()?, heads);
    let scoped = call(&mut ws, token, "search_tasks", json!({}))?;
    assert_eq!(scoped["structuredContent"]["total"], 1);
    assert_eq!(scoped["structuredContent"]["tasks"][0]["id"], ids[0]);
    assert_eq!(
        call(&mut ws, token, "list_tags", json!({}))?["structuredContent"]["total"],
        0
    );
    let all = call(&mut ws, full_token, "get_task", detail)?;
    assert_eq!(all["structuredContent"]["notes"], "Private");
    assert!(all["structuredContent"].get("active_list").is_none());
    let unassigned = call(
        &mut ws,
        full_token,
        "search_tasks",
        json!({"view":"unassigned"}),
    )?;
    assert_eq!(unassigned["structuredContent"]["tasks"][0]["id"], *id);
    let allowed = call(
        &mut ws,
        token,
        "update_task",
        json!({"id":ids[0],"notes":"Live edit","idempotency_key":"live"}),
    )?;
    assert_eq!(allowed["isError"], false);
    Ok(())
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
    let desktop = json!({"id":task["id"],"include_list":true});
    let core = ws.command("get_task", desktop.clone())?;
    assert_eq!(core["active_list"]["id"], "inbox");
    let rejected = call(&mut ws, token, "get_task", desktop)?;
    assert_eq!(tool_error(&rejected)?["code"], "invalid_input");
    let detail = call(&mut ws, token, "get_task", id)?;
    assert!(detail["structuredContent"].get("active_list").is_none());
    assert!(
        !detail["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("active_list")
    );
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

#[test]
fn reminder_permission_does_not_cross_a_workspace_change() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let peer = Workspace::open(&tmp.path().join("peer"))?;
    let after = peer.workspace_id()?;
    let bytes = peer.sync_snapshot()?;
    let local = Workspace::open(&tmp.path().join("local"))?;
    reminders::init(local.connection())?;
    let before = local.workspace_id()?;
    let db = std::sync::Mutex::new(local);
    let request = json!({"enabled":true, "expected_workspace_id":before,"expected_revision":0});

    // Simulate joining a peer while the OS is waiting for the user. The
    // permission dialog must not keep the workspace locked or change either preference.
    let reply = reminders::settings(
        &db,
        "reminder_set",
        &request,
        || {
            db.try_lock()
                .expect("workspace free during prompt")
                .join_workspace(&after, &bytes)?;
            Ok(())
        },
        || "authorized",
        || panic!("unexpected notification"),
    );
    assert_eq!(reply.unwrap_err().to_string(), "workspace_changed");
    {
        let ws = db.lock().unwrap();
        assert_eq!(ws.workspace_id()?, after);
        for wid in [&before, &after] {
            assert!(!reminders::enabled(ws.connection(), wid)?);
        }
        reminders::set(ws.connection(), &after, true)?;
    }
    for op in ["reminder_state", "reminder_set", "reminder_test"] {
        let reply = reminders::settings(
            &db,
            op,
            &request,
            || panic!("stale request prompted for permission"),
            || panic!("stale request read permission"),
            || panic!("stale request sent notification"),
        );
        assert_eq!(reply.unwrap_err().to_string(), "workspace_changed");
    }
    let sent = std::cell::Cell::new(0);
    reminders::settings(
        &db,
        "reminder_test",
        &json!({"expected_workspace_id":after,"expected_revision":1}),
        || panic!("unexpected prompt"),
        || "authorized",
        || {
            sent.set(sent.get() + 1);
            Ok(())
        },
    )?;
    assert_eq!(sent.get(), 1);
    Ok(())
}

#[test]
fn reminder_actions_require_the_reviewed_decision_before_and_after_permission() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let local = Workspace::open(tmp.path())?;
    reminders::init(local.connection())?;
    let wid = local.workspace_id()?;
    let db = std::sync::Mutex::new(local);
    let read = || {
        let ws = db.lock().unwrap();
        reminders::state(ws.connection(), &wid, "authorized")
    };
    let request = json!({"enabled":true, "expected_workspace_id":wid,"expected_revision":read()?["revision"]});
    let result = reminders::settings(
        &db,
        "reminder_set",
        &request,
        || {
            let ws = db
                .try_lock()
                .expect("prompt must not hold the workspace lock");
            reminders::set(ws.connection(), &wid, true)?;
            reminders::set(ws.connection(), &wid, false)
        },
        || "authorized",
        || panic!("unexpected test notification"),
    );
    assert_eq!(result.unwrap_err().to_string(), "reminder_changed");
    let off = read()?;
    assert_eq!(off["enabled"], false);
    assert_ne!(off["revision"], request["expected_revision"]);

    let fresh =
        json!({"expected_workspace_id":wid,"enabled":true,"expected_revision":off["revision"]});
    let on = reminders::settings(
        &db,
        "reminder_set",
        &fresh,
        || {
            let mut ws = db.try_lock().unwrap();
            ws.command("save_task", json!({"task":{"title":"independent"}}))?;
            Ok(())
        },
        || "authorized",
        || panic!("unexpected test notification"),
    )?;
    assert_eq!(on["enabled"], true);
    for op in ["reminder_set", "reminder_test"] {
        for old in [&fresh, &json!({"enabled":true})] {
            let stale = reminders::settings(
                &db,
                op,
                old,
                || panic!("stale permission prompt"),
                || panic!("stale permission check"),
                || panic!("stale test notification"),
            );
            assert_eq!(stale.unwrap_err().to_string(), "reminder_changed");
        }
    }
    assert_eq!(read()?["revision"], on["revision"]);
    Ok(())
}
