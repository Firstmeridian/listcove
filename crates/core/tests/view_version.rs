use anyhow::Result;
use listcove_core::Workspace;
use serde_json::{Value, json};

#[test]
fn view_preconditions_guard_both_creation_and_update() -> Result<()> {
    for first in ["reorder", "save_view"] {
        let dir = tempfile::tempdir()?;
        let mut ws = Workspace::open(dir.path())?;
        let task = ws.command("save_task", json!({"task":{"title":"original"}}))?;
        let input = |op: &str, expected: &Value| {
            let mut request = json!({"list_id":"inbox","expected_version":expected});
            if op == "reorder" {
                request["order"] = json!([task["id"]]);
            } else {
                request["sort"] = json!("manual");
            }
            request
        };
        let before = ws.sync_heads()?;
        let err = ws.command(first, input(first, &json!("old"))).unwrap_err();
        assert!(err.to_string().contains("stale_version"));
        assert_eq!(ws.sync_heads()?, before);
        ws.command(first, input(first, &Value::Null))?;
        let committed = ws.sync_heads()?;
        let version = ws.command("workspace_meta", json!({}))?["views"][0]["version"].clone();
        assert!(version.is_string());
        for op in ["save_view", "reorder"] {
            for stale in [Value::Null, json!("old")] {
                let err = ws.command(op, input(op, &stale)).unwrap_err();
                assert!(err.to_string().contains("stale_version"));
                assert_eq!(ws.sync_heads()?, committed);
            }
        }
        let mut update = input("save_view", &version);
        update["sort"] = json!("due");
        ws.command("save_view", update)?;
        assert_eq!(
            ws.command("workspace_meta", json!({}))?["views"][0]["sort"],
            "due"
        );
        assert!(
            ws.command("reorder", input("reorder", &version))
                .unwrap_err()
                .to_string()
                .contains("stale_version")
        );
        assert_eq!(
            ws.command("get_task", json!({"id":task["id"]}))?["version"],
            task["version"]
        );
    }
    Ok(())
}

#[test]
fn first_order_checks_both_handles_and_the_named_list_before_creating_a_view() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut ws = Workspace::open(dir.path())?;
    let list = ws.command("create_list", json!({"name":"Before"}))?;
    let mut add = |title| {
        ws.command(
            "save_task",
            json!({"task":{"title":title,"list_id":list["id"]}}),
        )
    };
    let (first, second) = (add("A")?, add("B")?);
    let a = first["id"].as_str().unwrap();
    let b = second["id"].as_str().unwrap();
    let mut request = json!({
        "list_id":list["id"],"expected_list_name":"Before","expected_version":null,"order":[b,a],
        "expected_titles":{a:"A",b:"B"}
    });
    let before = ws.sync_heads()?;
    for (titles, error) in [
        (json!({a:"A"}), "invalid_field: expected_titles"),
        (
            json!({a:"A","elsewhere":"B"}),
            "invalid_field: expected_titles",
        ),
        (json!({a:"A",b:"old"}), "stale_version"),
        (json!({a:"old",b:"B"}), "stale_version"),
    ] {
        let mut stale = request.clone();
        stale["expected_titles"] = titles;
        assert_eq!(ws.command("reorder", stale).unwrap_err().to_string(), error);
        assert_eq!(ws.sync_heads()?, before);
    }
    ws.command("rename_list", json!({"id":list["id"],"name":"After"}))?;
    let after = ws.sync_heads()?;
    assert_eq!(
        ws.command("reorder", request.clone())
            .unwrap_err()
            .to_string(),
        "stale_version"
    );
    assert_eq!(ws.sync_heads()?, after);
    assert_eq!(ws.command("workspace_meta", json!({}))?["views"], json!([]));
    request["expected_list_name"] = json!("After");
    ws.command("reorder", request)?;
    drop(ws);
    let mut ws = Workspace::open(dir.path())?;
    assert_eq!(
        ws.command("workspace_meta", json!({}))?["views"][0]["order"],
        json!([b, a])
    );
    Ok(())
}

#[test]
fn a_reviewed_order_requires_all_live_members_but_keeps_hidden_references() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut ws = Workspace::open(dir.path())?;
    let mut add = |title| ws.command("save_task", json!({"task":{"title":title}}));
    let (a, b, c) = (add("A")?, add("B")?, add("C")?);
    let (a, b, c) = (
        a["id"].as_str().unwrap(),
        b["id"].as_str().unwrap(),
        c["id"].as_str().unwrap(),
    );
    let order = |version: &Value| {
        json!({
            "list_id":"inbox", "order":[c,a], "expected_version":version,
            "expected_titles":{a:"A",c:"C"}
        })
    };
    let start = ws.sync_heads()?;
    let stale = ws.command("reorder", order(&Value::Null)).unwrap_err();
    assert_eq!(stale.to_string(), "stale_version");
    assert_eq!(ws.sync_heads()?, start);
    assert_eq!(ws.command("workspace_meta", json!({}))?["views"], json!([]));

    let old = ws.command("reorder", json!({"list_id":"inbox","order":[a,b,c]}))?;
    ws.command("delete_task", json!({"id":b}))?;
    ws.command("update_task", json!({"id":a,"notes":"new"}))?;
    let current = ws.command("reorder", order(&old["version"]))?;
    assert_eq!(current["order"], json!([c, a, b]));
    let mut reverse = order(&current["version"]);
    reverse["order"] = json!([a, c]);
    ws.command("restore_task", json!({"id":b}))?;
    let restored = ws.sync_heads()?;
    let stale = ws.command("reorder", reverse.clone()).unwrap_err();
    assert_eq!(stale.to_string(), "stale_version");
    assert_eq!(ws.sync_heads()?, restored);

    // A count alone would pass a simultaneous departure and arrival.
    ws.command("delete_task", json!({"id":a}))?;
    let changed = ws.sync_heads()?;
    assert!(ws.command("reorder", reverse).is_err());
    assert_eq!(ws.sync_heads()?, changed);
    drop(ws);
    let mut reopened = Workspace::open(dir.path())?;
    assert_eq!(
        reopened.command("workspace_meta", json!({}))?["views"][0],
        current
    );
    Ok(())
}
