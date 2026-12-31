use anyhow::Result;
use listcove_core::Workspace;
use serde_json::json;

#[test]
fn displayed_minute_and_normalized_title_guard_only_the_identifying_endpoint() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut ws = Workspace::open(dir.path())?;
    let due = |minute, second| json!({"at":format!("2027-01-11T16:{minute:02}:{second:02}Z"),"timezone":"UTC"});
    let mut add = |title, minute| {
        ws.command(
            "save_task",
            json!({"task":{"title":title,"due":due(minute, 0)}}),
        )
    };
    let (one, two, three) = (
        add("Unrelated", 1)?,
        add("Café", 2)?,
        add("\u{feff}Cafe\u{301}", 3)?,
    );
    let (a, b, c) = (
        one["id"].as_str().unwrap(),
        two["id"].as_str().unwrap(),
        three["id"].as_str().unwrap(),
    );
    let request = json!({
        "list_id":"inbox","order":[b,a,c],"expected_version":null,"expected_titles":{a:"Unrelated",b:"Café"},
        "expected_schedules":{"timezone":"Asia/Hong_Kong","items":{
            a:null,b:{"planned_date":null,"due_day":"2027-01-12","due_minute":"00:02"}
        }}
    });
    let before = ws.sync_heads()?;
    for items in [
        json!({a:null,b:null}),
        json!({a:null,b:{"due_day":"2027-01-12","due_minute":"00:02"}}),
        json!({a:null,b:{"code":"#invalid"}}),
        json!({b:request["expected_schedules"]["items"][b]}),
        json!({a:null,c:null}),
    ] {
        let mut invalid = request.clone();
        invalid["expected_schedules"]["items"] = items;
        assert!(ws.command("reorder", invalid).is_err());
        assert_eq!(ws.sync_heads()?, before);
    }
    // Only the end target needs its displayed date. Notes and seconds in
    // the same minute aren't part of what the operator could have seen.
    ws.command("update_task", json!({"id":a,"due":due(4,0)}))?;
    ws.command("update_task", json!({"id":b,"due":due(3,0)}))?;
    ws.command("update_task", json!({"id":c,"due":due(2,0)}))?;
    let stale = ws.sync_heads()?;
    assert_eq!(
        ws.command("reorder", request.clone())
            .unwrap_err()
            .to_string(),
        "stale_version"
    );
    assert_eq!(ws.sync_heads()?, stale);
    assert_eq!(ws.command("workspace_meta", json!({}))?["views"], json!([]));
    ws.command("update_task", json!({"id":b,"due":due(2,57),"notes":"new"}))?;
    ws.command("update_task", json!({"id":c,"due":due(5,0)}))?;
    let result = ws.command("reorder", request)?;
    assert_eq!(result["order"], json!([b, a, c]));
    drop(ws);
    let mut ws = Workspace::open(dir.path())?;
    assert_eq!(
        ws.command("workspace_meta", json!({}))?["views"][0]["order"],
        json!([b, a, c])
    );
    assert_eq!(ws.command("get_task", json!({"id":b}))?["notes"], "new");
    Ok(())
}

#[test]
fn a_shared_short_code_depends_on_ambiguity_not_common_day() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut ws = Workspace::open(dir.path())?;
    let mut add = || ws.command("save_task", json!({"task":{"title":"Shared"}}));
    let (one, two) = (add()?, add()?);
    let (a, b) = (one["id"].as_str().unwrap(), two["id"].as_str().unwrap());
    let code = |id: &str| json!({"code":format!("#{}", &id[id.len()-8..])});
    let request = json!({"list_id":"inbox","order":[b,a],"expected_version":null,
        "expected_titles":{a:"Shared",b:"Shared"},
        "expected_schedules":{"timezone":"UTC","items":{a:code(a),b:code(b)}}});
    ws.command("update_task", json!({"id":a,"planned_date":"2027-01-12"}))?;
    let current = ws.sync_heads()?;
    assert_eq!(
        ws.command("reorder", request.clone())
            .unwrap_err()
            .to_string(),
        "stale_version"
    );
    assert_eq!(ws.sync_heads()?, current);
    ws.command("update_task", json!({"id":b,"planned_date":"2027-01-12"}))?;
    ws.command("reorder", request)?;
    Ok(())
}
