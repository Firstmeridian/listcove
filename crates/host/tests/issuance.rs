use anyhow::Result;
use listcove_core::Workspace;
use listcove_host::access;
use serde_json::{Value, json};
use uuid::Uuid;

fn create(ws: &mut Workspace, request: &Value) -> Result<Value> {
    access::settings(ws, "ai_create", request.clone())
}

fn can_read(ws: &mut Workspace, response: &Value) -> bool {
    access::mcp(
        ws,
        response["token"].as_str().unwrap(),
        "tools/list",
        &json!({}),
    )
    .is_ok()
}

fn only_receipt(ws: &mut Workspace, req: &Value, id: &Value) -> Result<()> {
    let result = create(ws, req)?;
    // Avoid logging any unexpected secrets on failure.
    assert!(result == json!({"id":id,"processed":true}));
    Ok(())
}

#[test]
fn issuance_receipts_survive_replacement_revocation_and_restart() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut ws = Workspace::open(dir.path())?;
    access::init(ws.connection())?;
    let heads = ws.sync_heads()?;
    let wid = ws.workspace_id()?;
    let req = json!({"name":"Reader","expected_workspace_id":wid,"request_id":Uuid::new_v4().to_string()});
    let first = create(&mut ws, &req)?;
    only_receipt(&mut ws, &req, &first["id"])?;
    let mut other = req.clone();
    other["name"] = json!("Renamed");
    assert_eq!(
        create(&mut ws, &other).err().unwrap().to_string(),
        "idempotency_key_reused"
    );
    other = req.clone();
    other["expected_workspace_id"] = json!("other");
    assert_eq!(
        create(&mut ws, &other).err().unwrap().to_string(),
        "workspace_changed"
    );
    let replacement = json!({
        "name":"Reader","expected_workspace_id":wid,"request_id":Uuid::new_v4().to_string(),
        "replace":{"id":first["id"],"request_id":req["request_id"]}
    });
    // Reject a same-name but different target, including a lost replacement.
    let mut namesake = req.clone();
    namesake["request_id"] = json!(Uuid::new_v4().to_string());
    let separate = create(&mut ws, &namesake)?;
    let mut wrong = replacement.clone();
    wrong["replace"]["id"] = separate["id"].clone();
    assert_eq!(
        create(&mut ws, &wrong).err().unwrap().to_string(),
        "stale_issuance"
    );
    assert!(can_read(&mut ws, &first) && can_read(&mut ws, &separate));

    // Failure after deleting the original and recording the new request rolls
    // both changes back. The original key can still complete exactly once.
    ws.connection().execute_batch("CREATE TEMP TRIGGER reject_insert BEFORE INSERT ON mcp_client BEGIN SELECT RAISE(FAIL, 'client rejected'); END;")?;
    assert_eq!(
        create(&mut ws, &replacement).err().unwrap().to_string(),
        "client rejected"
    );
    assert!(can_read(&mut ws, &first));
    ws.connection()
        .execute_batch("DROP TRIGGER reject_insert")?;
    let next = create(&mut ws, &replacement)?;
    assert_ne!(first["id"], next["id"]);
    assert!(!can_read(&mut ws, &first));
    assert!(can_read(&mut ws, &next));
    let mut late = replacement.clone();
    late["request_id"] = json!(Uuid::new_v4().to_string());
    assert_eq!(
        create(&mut ws, &late).err().unwrap().to_string(),
        "stale_issuance"
    );
    for revoked in [false, true] {
        if revoked {
            access::settings(&mut ws, "ai_revoke", json!({"id":next["id"]}))?;
        }
        drop(ws);
        ws = Workspace::open(dir.path())?;
        access::init(ws.connection())?;
        only_receipt(&mut ws, &req, &first["id"])?;
        only_receipt(&mut ws, &replacement, &next["id"])?;
        assert!(!can_read(&mut ws, &first));
        assert_eq!(can_read(&mut ws, &next), !revoked);
        assert!(can_read(&mut ws, &separate));
        let state = access::settings(&mut ws, "ai_state", json!({}))?;
        assert_eq!(
            state["clients"].as_array().unwrap().len(),
            if revoked { 1 } else { 2 }
        );
        for result in [&first, &next, &separate] {
            let token = result["token"].as_str().unwrap();
            assert!(!state.to_string().contains(token));
            let secret_persisted:bool = ws.connection().query_row(
                "SELECT EXISTS(SELECT 1 FROM mcp_issuance WHERE instr(workspace||request||digest||client,?1)>0)
                    OR EXISTS(SELECT 1 FROM command_receipt WHERE instr(result,?1)>0)",
                [token],|r|r.get(0))?;
            assert!(!secret_persisted);
        }
        assert_eq!(ws.sync_heads()?, heads);
    }
    Ok(())
}

#[test]
fn replacement_never_expands_a_grant_or_crosses_workspaces() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut ws = Workspace::open(dir.path())?;
    access::init(ws.connection())?;
    let req = json!({"name":"Reader","expected_workspace_id":ws.workspace_id()?,"request_id":Uuid::new_v4().to_string()});
    let first = create(&mut ws, &req)?;
    let replacement = json!({
        "name":"Reader","expected_workspace_id":ws.workspace_id()?,"request_id":Uuid::new_v4().to_string(),
        "replace":{"id":first["id"],"request_id":req["request_id"]}
    });
    for (revision, tools, lists) in [
        (1, json!([]), json!(["inbox"])),
        (2, json!(["create_tasks"]), json!(null)),
    ] {
        access::settings(
            &mut ws,
            "ai_grant",
            json!({"id":first["id"],"tools":tools,"list_ids":lists}),
        )?;
        assert_eq!(
            create(&mut ws, &replacement).err().unwrap().to_string(),
            "stale_issuance"
        );
        assert!(can_read(&mut ws, &first));
        let state = access::settings(&mut ws, "ai_state", json!({}))?;
        assert_eq!(
            state["clients"],
            json!([{"id":first["id"],"name":"Reader","tools":tools,"list_ids":lists,"revision":revision}])
        );
    }
    let peer_dir = tempfile::tempdir()?;
    let peer = Workspace::open(peer_dir.path())?;
    ws.join_workspace(&peer.workspace_id()?, &peer.sync_snapshot()?)?;
    for input in [&req, &replacement] {
        assert_eq!(
            create(&mut ws, input).err().unwrap().to_string(),
            "workspace_changed"
        );
    }
    assert!(!can_read(&mut ws, &first));
    assert_eq!(
        access::settings(&mut ws, "ai_state", json!({}))?["clients"],
        json!([])
    );
    let mut own = req;
    own["expected_workspace_id"] = json!(ws.workspace_id()?);
    let new = create(&mut ws, &own)?;
    assert_ne!(new["id"], first["id"]);
    assert!(can_read(&mut ws, &new));
    Ok(())
}

#[test]
fn restored_permissions_do_not_revive_old_edits_or_replacements() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut ws = Workspace::open(dir.path())?;
    access::init(ws.connection())?;
    let heads = ws.sync_heads()?;
    let req = json!({"name":"Reader","expected_workspace_id":ws.workspace_id()?,"request_id":Uuid::new_v4().to_string()});
    let issued = create(&mut ws, &req)?;
    let id = &issued["id"];
    let mut replacement = json!({
        "name":"Reader","expected_workspace_id":ws.workspace_id()?,"request_id":Uuid::new_v4().to_string(),
        "replace":{"id":id,"request_id":req["request_id"],"revision":0}
    });
    let mut edit = json!({
        "id":id,"list_ids":null,"tools":["update_task"],
        "expected":{"list_ids":null,"tools":[],"revision":0}
    });
    // Save a restricted grant and explicitly return to the initial scope.
    for lists in [json!([]), json!(null)] {
        access::settings(
            &mut ws,
            "ai_grant",
            json!({"id":id,"tools":[],"list_ids":lists}),
        )?;
    }
    drop(ws);
    let mut ws = Workspace::open(dir.path())?;
    access::init(ws.connection())?;
    let state = access::settings(&mut ws, "ai_state", json!({}))?;
    assert_eq!(state["clients"][0]["revision"], 2);
    let stale = |ws: &mut Workspace, input: Value| {
        assert_eq!(
            access::settings(ws, "ai_grant", input)
                .unwrap_err()
                .to_string(),
            "stale_permissions"
        );
    };
    stale(&mut ws, edit.clone());
    assert_eq!(
        create(&mut ws, &replacement).err().unwrap().to_string(),
        "stale_issuance"
    );
    assert!(can_read(&mut ws, &issued));
    // Even a second explicit save of the same choice supersedes the old request.
    edit["expected"]["revision"] = json!(2);
    access::settings(
        &mut ws,
        "ai_grant",
        json!({"id":id,"tools":[],"list_ids":null,"expected":edit["expected"]}),
    )?;
    stale(&mut ws, edit);
    replacement["replace"]["revision"] = json!(3);
    let new = create(&mut ws, &replacement)?;
    assert!(!can_read(&mut ws, &issued));
    assert!(can_read(&mut ws, &new));
    only_receipt(&mut ws, &replacement, &new["id"])?;
    let revisions: i64 =
        ws.connection()
            .query_row("SELECT count(*) FROM mcp_grant_revision", [], |r| r.get(0))?;
    assert_eq!(revisions, 0);
    assert_eq!(ws.sync_heads()?, heads);
    Ok(())
}
