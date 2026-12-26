//! Both peers see the first conflict before making independent decisions.
//! The previous temporary winner must count as a fresh choice too.
use anyhow::Result;
use listcove_core::Workspace;
use serde_json::{Value, json};
use tempfile::tempdir;

fn exchange(a: &mut Workspace, b: &mut Workspace) -> Result<()> {
    let left = a.sync_snapshot()?;
    let right = b.sync_snapshot()?;
    a.sync_merge(&right)?;
    b.sync_merge(&left)?;
    b.sync_merge(&right)?;
    a.sync_merge(&left)?;
    assert_eq!(a.sync_heads()?, b.sync_heads()?);
    Ok(())
}

#[test]
fn opposite_step_resolutions_survive_either_displayed_winner() -> Result<()> {
    for removed_first in [true, false] {
        let left = tempdir()?;
        let right = tempdir()?;
        let mut a = Workspace::open(left.path())?;
        let mut b = Workspace::open(right.path())?;
        let t = a.command("save_task", json!({"task":{"title":"Decide"}}))?;
        let id = &t["id"];
        let s = a.command("add_step", json!({"id":id,"title":"Check"}))?;
        let sid = &s["steps"][0]["id"];
        let key = format!("step.{}", sid.as_str().unwrap());
        b.join_workspace(&a.workspace_id()?, &a.sync_snapshot()?)?;
        // Bias op order independently of the generated writer identifiers.
        let first = if removed_first { &mut a } else { &mut b };
        first.command("update_task", json!({"id":id,"notes":"untouched"}))?;
        a.command("remove_step", json!({"id":id,"step_id":sid}))?;
        b.command("set_step", json!({"id":id,"step_id":sid,"completed":true}))?;
        exchange(&mut a, &mut b)?;
        let merged = a.command("get_task", json!({"id":id}))?;
        assert_eq!(
            merged["steps"].as_array().unwrap().is_empty(),
            removed_first
        );
        let keep = json!({"title":"Check","completed":true});
        let choose = |v: &Value| json!({"id":id,"step_id":sid,"candidate":v,"expected_version":merged["version"]});
        let old = a.sync_heads()?;
        a.connection().execute_batch("CREATE TEMP TRIGGER fail_save BEFORE INSERT ON native BEGIN SELECT RAISE(ABORT,'disk'); END;")?;
        assert!(
            a.command("resolve_step", choose(&Value::Null))
                .unwrap_err()
                .to_string()
                .contains("disk")
        );
        a.connection().execute("DROP TRIGGER fail_save", [])?;
        assert_eq!(old, a.sync_heads()?);
        assert_eq!(a.command("get_task", json!({"id":id}))?, merged);
        let deleted = a.command("resolve_step", choose(&Value::Null))?;
        let kept = b.command("resolve_step", choose(&keep))?;
        assert_eq!(deleted["conflicts"], json!({}));
        assert_eq!(kept["conflicts"], json!({}));
        exchange(&mut a, &mut b)?;
        drop((a, b));
        for dir in [&left, &right] {
            let mut w = Workspace::open(dir.path())?;
            let row = w.command("get_task", json!({"id":id}))?;
            assert_eq!(row["notes"], "untouched");
            let events = w.command("history", json!({"id":id}))?;
            let decisions = events["events"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|e| e["op"] == "resolve_step")
                .map(|e| &e["fields"][&key])
                .collect::<Vec<_>>();
            assert_eq!(decisions.len(), 2);
            assert!(decisions.contains(&&Value::Null) && decisions.contains(&&keep));
            assert_eq!(
                row["conflicts"][&key].as_array().map(Vec::len),
                Some(2),
                "removed first: {removed_first}"
            );
            let again = |version: &Value| json!({"id":id,"step_id":sid,"candidate":keep,"expected_version":version});
            assert!(w.command("resolve_step", again(&kept["version"])).is_err());
            assert_eq!(
                w.command("resolve_step", again(&row["version"]))?["conflicts"],
                json!({})
            );
        }
    }
    Ok(())
}

#[test]
fn concurrent_task_reaffirmations_preserve_explicit_fields_and_history() -> Result<()> {
    let left = tempdir()?;
    let right = tempdir()?;
    let mut a = Workspace::open(left.path())?;
    let mut b = Workspace::open(right.path())?;
    let t = a.command("save_task", json!({"task":{"title":"Start"}}))?;
    let id = &t["id"];
    b.join_workspace(&a.workspace_id()?, &a.sync_snapshot()?)?;
    for (w, name, freq) in [(&mut a, "A", "daily"), (&mut b, "B", "weekly")] {
        w.command("update_task", json!({"id":id,"title":name,"notes":name}))?;
        w.command(
            "set_recurrence",
            json!({"id":id,"frequency":freq,"start":"2027-01-01","timezone":"UTC"}),
        )?;
    }
    exchange(&mut a, &mut b)?;
    let get = |w: &mut Workspace| w.command("get_task", json!({"id":id}));
    let row = get(&mut a)?;
    let history = a.command("history", json!({"id":id}))?;
    for (w, n) in [(&mut a, 0), (&mut b, 1)] {
        let choice = |k: &str| &row["conflicts"][k][n];
        let title = choice("title");
        if n == 0 {
            w.command(
                "save_task",
                json!({"id":id,"expected_version":row["version"],"task":{"title":title}}),
            )?;
        } else {
            w.command(
                "update_task",
                json!({"id":id,"expected_version":row["version"],"title":title}),
            )?;
        }
        let event = history["events"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["fields"]["notes"] == *choice("notes"))
            .unwrap();
        w.command(
            "restore_field",
            json!({"id":id,"event_id":event["id"],"field":"notes"}),
        )?;
        let mut rule = choice("recurrence").clone();
        rule["id"] = id.clone();
        w.command("set_recurrence", rule)?;
        assert_eq!(get(w)?["conflicts"], json!({}));
    }
    exchange(&mut a, &mut b)?;
    let merged = get(&mut b)?;
    assert_eq!(merged, get(&mut a)?);
    for name in ["title", "notes", "recurrence"] {
        let choices = &merged["conflicts"][name];
        assert_eq!(choices.as_array().map(Vec::len), Some(2), "{name}");
        for value in row["conflicts"][name].as_array().unwrap() {
            assert!(choices.as_array().unwrap().contains(value));
        }
    }
    assert!(
        a.command(
            "generate_occurrences",
            json!({"id":id,"through":"2027-01-02"})
        )
        .unwrap_err()
        .to_string()
        .contains("resolve_recurrence_conflict")
    );
    Ok(())
}

#[test]
fn concurrent_category_choices_keep_distinct_names_and_coalesce_equal_ones() -> Result<()> {
    for same in [true, false] {
        let left = tempdir()?;
        let right = tempdir()?;
        let mut a = Workspace::open(left.path())?;
        let mut b = Workspace::open(right.path())?;
        let tag = a.command("create_tag", json!({"name":"Start"}))?;
        let id = &tag["id"];
        b.join_workspace(&a.workspace_id()?, &a.sync_snapshot()?)?;
        a.command("rename_tag", json!({"id":id,"name":"A"}))?;
        b.command("rename_tag", json!({"id":id,"name":"B"}))?;
        exchange(&mut a, &mut b)?;
        let get = |w: &mut Workspace| -> Result<Value> {
            Ok(w.command("workspace_meta", json!({}))?["tags"][0].clone())
        };
        let row = get(&mut a)?;
        for (w, choice) in [(&mut a, "A"), (&mut b, if same { "A" } else { "B" })] {
            let decided = w.command(
                "resolve_category",
                json!({
                    "kind":"tag", "id":id, "field":"name",
                    "candidate":choice, "expected_version":row["version"]
                }),
            )?;
            assert_eq!(decided["name"], choice);
            assert_eq!(decided["conflicts"], json!({}));
        }
        exchange(&mut a, &mut b)?;
        let result = get(&mut a)?;
        assert_eq!(result, get(&mut b)?);
        if same {
            assert_eq!(result["conflicts"], json!({}));
            assert_eq!(result["name"], "A");
        } else {
            assert_eq!(
                result["conflicts"]["name"].as_array().map(Vec::len),
                Some(2)
            );
        }
    }
    Ok(())
}

fn check_view_choices(order: bool) -> Result<()> {
    let left = tempdir()?;
    let right = tempdir()?;
    let mut a = Workspace::open(left.path())?;
    let mut b = Workspace::open(right.path())?;
    let t = a.command("save_task", json!({"task":{"title":"One"}}))?;
    let u = a.command("save_task", json!({"task":{"title":"Two"}}))?;
    b.join_workspace(&a.workspace_id()?, &a.sync_snapshot()?)?;
    let get = |w: &mut Workspace| -> Result<Value> {
        Ok(w.command("workspace_meta", json!({}))?["views"][0].clone())
    };
    let key = if order { "order" } else { "sort" };
    let mut version = Value::Null;
    for _ in 0..2 {
        for (w, sort, ids) in [
            (&mut a, "due", json!([t["id"], u["id"]])),
            (&mut b, "created", json!([u["id"], t["id"]])),
        ] {
            let mut input = json!({"list_id":"inbox","expected_version":version});
            input[key] = if order { ids } else { json!(sort) };
            let result = w.command(if order { "reorder" } else { "save_view" }, input)?;
            assert_eq!(result["conflicts"], json!({}));
        }
        exchange(&mut a, &mut b)?;
        let result = get(&mut a)?;
        assert_eq!(result, get(&mut b)?);
        assert_eq!(
            result["conflicts"][key].as_array().map(Vec::len),
            Some(2),
            "{key}"
        );
        version = result["version"].clone();
    }
    Ok(())
}
#[test]
fn concurrent_sort_choices_survive_a_second_merge() -> Result<()> {
    check_view_choices(false)
}
#[test]
fn concurrent_order_choices_survive_a_second_merge() -> Result<()> {
    check_view_choices(true)
}
