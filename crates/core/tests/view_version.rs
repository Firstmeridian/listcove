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
