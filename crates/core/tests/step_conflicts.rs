use anyhow::Result;
use listcove_core::Workspace;
use serde_json::{Value, json};
use tempfile::tempdir;

#[test]
fn resolve_the_original_step_after_either_concurrent_outcome() -> Result<()> {
    for deletion_visible in [true, false] {
        for keep in [true, false] {
            let a_dir = tempdir()?;
            let b_dir = tempdir()?;
            let mut a = Workspace::open(a_dir.path())?;
            let id = a.command("save_task", json!({"task":{"title":"Release"}}))?["id"].clone();
            let sid =
                a.command("add_step", json!({"id":id,"title":"Ship"}))?["steps"][0]["id"].clone();
            let key = format!("step.{}", sid.as_str().unwrap());
            let mut b = Workspace::open(b_dir.path())?;
            b.join_workspace(&a.workspace_id()?, &a.sync_snapshot()?)?;

            // A separate edit orders the native operations independently of
            // actor IDs. Each peer sees its own change first.
            let first = if deletion_visible { &mut a } else { &mut b };
            first.command("update_task", json!({"id":id,"notes":"Unrelated"}))?;
            a.command("remove_step", json!({"id":id,"step_id":sid}))?;
            b.command("set_step", json!({"id":id,"step_id":sid,"completed":true}))?;
            let deletion = a.sync_snapshot()?;
            let completion = b.sync_snapshot()?;
            a.sync_merge(&completion)?;
            b.sync_merge(&deletion)?;
            drop(a);
            let mut a = Workspace::open(a_dir.path())?;
            let get = || json!({"id":id});
            let merged = a.command("get_task", get())?;
            assert_eq!(merged, b.command("get_task", get())?);
            assert_eq!(
                merged["steps"].as_array().unwrap().is_empty(),
                deletion_visible
            );
            let completed = json!({"title":"Ship","completed":true});
            let candidates = merged["conflicts"][&key].as_array().unwrap();
            assert_eq!(candidates.len(), 2);
            assert!(candidates.contains(&Value::Null) && candidates.contains(&completed));

            // A same-named step is a different identity. No stale selection
            // should overwrite a change that arrived after opening the panel.
            let added = a.command("add_step", json!({"id":id,"title":"Ship"}))?;
            let other = added["steps"]
                .as_array()
                .unwrap()
                .iter()
                .find(|s| s["id"] != sid)
                .unwrap();
            let choice = if keep { completed } else { Value::Null };
            let mut args = json!({"id":id,"step_id":sid,"expected_version":added["version"],"candidate":choice});
            if deletion_visible {
                args["expected_list_version"] =
                    a.command("workspace_meta", json!({}))?["lists"][0]["version"].clone();
            }
            let before = a.sync_heads()?;
            for (key, val) in [
                ("expected_version", Some(merged["version"].clone())),
                ("expected_version", None),
                ("candidate", None),
                (
                    "candidate",
                    Some(json!({"title":"Unseen","completed":false})),
                ),
                ("step_id", Some(other["id"].clone())),
            ] {
                let mut bad = args.clone();
                if let Some(v) = val {
                    bad[key] = v;
                } else {
                    bad.as_object_mut().unwrap().remove(key);
                }
                assert!(a.command("resolve_step", bad).is_err());
            }
            for op in ["remove_step", "set_step"] {
                assert!(a.command(op, json!({"id":id,"step_id":sid})).is_err());
            }
            assert_eq!(a.sync_heads()?, before);
            let result = a.command("resolve_step", args.clone())?;
            assert!(result["conflicts"].get(&key).is_none());
            let steps = result["steps"].as_array().unwrap();
            assert!(steps.contains(other));
            assert_eq!(steps.len(), 1 + usize::from(keep));
            assert_eq!(
                steps.contains(&json!({"id":sid,"title":"Ship","completed":true})),
                keep
            );
            assert_eq!(result["notes"], "Unrelated");
            assert!(a.command("resolve_step", args).is_err());
            let solved = a.sync_snapshot()?;
            for snapshot in [&solved, &deletion, &completion, &solved] {
                b.sync_merge(snapshot)?;
            }
            a.sync_merge(&b.sync_snapshot()?)?;
            drop(a);
            drop(b);
            for dir in [&a_dir, &b_dir] {
                let mut db = Workspace::open(dir.path())?;
                assert_eq!(db.command("get_task", get())?, result);
                let history = db.command("history", get())?;
                let mut decisions = history["events"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|e| e["op"] == "resolve_step");
                assert_eq!(decisions.next().unwrap()["fields"].get(&key), Some(&choice));
                assert!(decisions.next().is_none());
            }
        }
    }
    Ok(())
}
