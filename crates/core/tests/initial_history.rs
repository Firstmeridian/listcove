//! Read and restore the initial state from an actual workspace, including after
//! the current task has diverged from the event.
use anyhow::Result;
use listcove_core::Workspace;
use serde_json::{Value, json};
use tempfile::tempdir;

fn events(w: &mut Workspace, task: &Value) -> Result<Vec<Value>> {
    let data = w.command("history", json!({"id":task}))?;
    Ok(serde_json::from_value(data["events"].clone())?)
}

fn restore(w: &mut Workspace, task: &Value, event: &Value, field: &str) -> Result<Value> {
    let row = w.command("get_task", json!({"id":task}))?;
    w.command(
        "restore_field",
        json!({"id":task,"expected_version":row["version"],"event_id":event["id"],"field":field}),
    )
}

#[test]
fn imported_copy_starts_with_its_actual_status_rule_and_remapped_tags() -> Result<()> {
    let source = tempdir()?;
    let mut a = Workspace::open(source.path())?;
    let seed = a.command(
        "save_task",
        json!({"new_tags":[{"name":"home"}],"task":{"title":"seed"}}),
    )?;
    let series = a.command(
        "set_recurrence",
        json!({
            "id":seed["id"], "frequency":"weekly", "start":"2026-12-10",
            "interval":2, "timezone":"Asia/Hong_Kong"
        }),
    )?;
    let done = a.command(
        "set_task_completed",
        json!({"id":seed["id"],"completed":true}),
    )?;
    let doc = a.command(
        "export_json",
        json!({"scope":"all","include_series":true,"include_completed":true}),
    )?;
    let dest = tempdir()?;
    let mut b = Workspace::open(dest.path())?;
    let request = json!({"document":doc,"job_id":"one"});
    let receipt = b.command("import_json", request.clone())?;
    assert_eq!(receipt, b.command("import_json", request)?);
    let task = &receipt["ids"][0];
    let initial = b.command("get_task", json!({"id":task}))?;
    assert_ne!(initial["tag_ids"], seed["tag_ids"]);
    b.command(
        "update_task",
        json!({"id":task,"notes":"later","remove_tags":initial["tag_ids"]}),
    )?;
    b.command(
        "set_recurrence",
        json!({"id":task,"frequency":"daily","start":"2027-01-01","timezone":"UTC"}),
    )?;
    b.command("set_task_completed", json!({"id":task,"completed":false}))?;
    drop(b);
    let mut b = Workspace::open(dest.path())?;
    let all = events(&mut b, task)?;
    let first = all.iter().find(|e| e["op"] == "import_copy").unwrap();
    let fields = &first["fields"];
    assert_eq!(fields["source"]["id"], seed["id"]);
    assert_eq!(fields["decision"]["state"], "completed");
    assert_eq!(fields["decision"]["completed_at"], done["completed_at"]);
    assert_eq!(fields["recurrence"], series["recurrence"]);
    assert_eq!(fields["tag_ids"], initial["tag_ids"]);
    assert_eq!(
        all.iter()
            .filter(|e| e["op"] == "set_task_completed")
            .count(),
        1
    );
    assert!(!all.iter().any(|e| e["op"] == "create_task"));
    let restored = restore(&mut b, task, first, "decision")?;
    assert_eq!(restored["state"], "completed");
    assert_eq!(restored["completed_at"], done["completed_at"]);
    assert_eq!(restored["recurrence"]["frequency"], "daily");
    assert_eq!(restored["tag_ids"], json!([]));
    restore(&mut b, task, first, "recurrence")?;
    let restored = restore(&mut b, task, first, "tag_ids")?;
    assert_eq!(restored["recurrence"], series["recurrence"]);
    assert_eq!(restored["tag_ids"], initial["tag_ids"]);
    assert_eq!(restored["notes"], "later");
    Ok(())
}

#[test]
fn independent_generations_preserve_their_own_seed_tags_and_open_decisions() -> Result<()> {
    let one = tempdir()?;
    let mut a = Workspace::open(one.path())?;
    let seed = a.command("save_task", json!({"task":{"title":"seed"}}))?;
    a.command(
        "set_recurrence",
        json!({"id":seed["id"],"frequency":"daily","start":"2026-04-08","timezone":"UTC"}),
    )?;
    let two = tempdir()?;
    let mut b = Workspace::open(two.path())?;
    b.join_workspace(&a.workspace_id()?, &a.sync_snapshot()?)?;
    let generate = |w: &mut Workspace, name: &str| -> Result<(Value, Value)> {
        let tag = w.command("create_tag", json!({"name":name}))?["id"].clone();
        w.command("update_task", json!({"id":seed["id"],"add_tags":[tag]}))?;
        let occ = w.command(
            "generate_occurrences",
            json!({"id":seed["id"],"through":"2026-04-08"}),
        )?["ids"][0]
            .clone();
        w.command("update_task", json!({"id":occ,"remove_tags":[tag]}))?;
        Ok((occ, tag))
    };
    let (task, tag_a) = generate(&mut a, "A")?;
    let (other, tag_b) = generate(&mut b, "B")?;
    assert_eq!(task, other);
    a.command("update_task", json!({"id":task,"notes":"keep"}))?;
    b.command("set_task_completed", json!({"id":task,"completed":true}))?;
    a.sync_merge(&b.sync_snapshot()?)?;
    b.sync_merge(&a.sync_snapshot()?)?;
    let history = events(&mut a, &task)?;
    assert_eq!(history, events(&mut b, &task)?);
    let generated = history
        .iter()
        .filter(|e| e["op"] == "generate_occurrence")
        .collect::<Vec<_>>();
    assert_eq!(generated.len(), 2);
    for tag in [tag_a, tag_b] {
        let first = generated
            .iter()
            .find(|e| e["fields"]["tag_ids"] == json!([tag]))
            .expect("missing tag at generation");
        assert_eq!(
            first["fields"]["decision"],
            json!({"state":"open","completed_at":null})
        );
        let restored = restore(&mut a, &task, first, "tag_ids")?;
        assert_eq!(restored["tag_ids"], json!([tag]));
        assert_eq!(restored["state"], "completed");
        assert_eq!(restored["notes"], "keep");
    }
    let restored = restore(&mut a, &task, generated[0], "decision")?;
    assert_eq!(restored["state"], "open");
    assert!(restored["completed_at"].is_null());
    assert_eq!(restored["notes"], "keep");
    Ok(())
}

#[test]
fn event_titles_match_the_normalized_values_saved_by_the_core() -> Result<()> {
    let dir = tempdir()?;
    let mut w = Workspace::open(dir.path())?;
    let seed = w.command("create_tasks", json!({"tasks":[{"title":"  A  "}]}))?["tasks"][0].clone();
    let edited = w.command("update_task", json!({"id":seed["id"],"title":"  B  "}))?;
    let history = events(&mut w, &seed["id"])?;
    assert_eq!(history.len(), 2);
    for event in history {
        let row = if event["op"] == "create_task" {
            &seed
        } else {
            &edited
        };
        assert_eq!(event["fields"]["title"], row["title"]);
    }
    Ok(())
}

#[test]
fn history_reports_the_version_that_owns_the_current_events() -> Result<()> {
    let dir = tempdir()?;
    let mut w = Workspace::open(dir.path())?;
    let seed = w.command("save_task", json!({"task":{"title":"A"}}))?;
    let query = json!({"id":seed["id"]});
    let before = w.command("history", query.clone())?;
    assert_eq!(before["task_version"], seed["version"]);
    let edited = w.command("add_step", json!({"id":seed["id"],"title":"first step"}))?;
    let after = w.command("history", query.clone())?;
    assert_ne!(before["task_version"], after["task_version"]);
    assert_eq!(after["task_version"], edited["version"]);
    assert_eq!(after["events"].as_array().unwrap().len(), 2);
    w.command("save_task", json!({"task":{"title":"unrelated"}}))?;
    drop(w);
    let mut w = Workspace::open(dir.path())?;
    assert_eq!(w.command("history", query.clone())?, after);
    let deleted = w.command("delete_task", query.clone())?;
    let trash = w.command("history", query)?;
    assert_eq!(trash["task_version"], deleted["version"]);
    assert_eq!(trash["events"].as_array().unwrap().len(), 3);
    assert!(w.command("history", json!({"id":"missing"})).is_err());
    Ok(())
}

#[test]
fn generated_tags_and_their_history_exclude_deleted_categories() -> Result<()> {
    let dir = tempdir()?;
    let mut w = Workspace::open(dir.path())?;
    let seed = w.command(
        "save_task",
        json!({"task":{"title":"series"},"new_tags":[{"name":"X"},{"name":"Y"}]}),
    )?;
    let deleted = &seed["tag_ids"][0];
    let active = &seed["tag_ids"][1];
    w.command(
        "set_recurrence",
        json!({"id":seed["id"],"start":"2026-12-01","frequency":"daily","timezone":"UTC"}),
    )?;
    w.command("delete_tag", json!({"id":deleted}))?;
    let generated = w.command(
        "generate_occurrences",
        json!({"id":seed["id"],"through":"2026-12-02"}),
    )?;
    drop(w);
    let mut w = Workspace::open(dir.path())?;
    let ids = generated["ids"].as_array().unwrap();
    assert_eq!(ids.len(), 2);
    for id in ids {
        let first = &events(&mut w, id)?[0];
        assert_eq!(first["fields"]["tag_ids"], json!([active]));
        // A raw command result also catches a hidden, still-linked tombstone.
        let edited = w.command("update_task", json!({"id":id,"notes":"keep"}))?;
        assert_eq!(edited["tag_ids"], json!([active]));
        w.command("update_task", json!({"id":id,"remove_tags":[active]}))?;
        let restored = restore(&mut w, id, first, "tag_ids")?;
        assert_eq!(restored["tag_ids"], json!([active]));
        assert_eq!(restored["notes"], "keep");
    }
    Ok(())
}

#[test]
fn tag_edits_record_only_effective_memberships_after_category_deletion() -> Result<()> {
    let dir = tempdir()?;
    let mut w = Workspace::open(dir.path())?;
    let seed = w.command(
        "save_task",
        json!({"task":{"title":"A"},"new_tags":[{"name":"X"}]}),
    )?;
    let id = &seed["id"];
    w.command("delete_tag", json!({"id":seed["tag_ids"][0]}))?;
    let next = w.command("create_tag", json!({"name":"new"}))?;
    w.command("update_task", json!({"id":id,"add_tags":[next["id"]]}))?;
    let all = events(&mut w, id)?;
    let edit = all.iter().find(|e| e["op"] == "update_task").unwrap();
    assert_eq!(edit["fields"]["tag_ids"], json!([next["id"]]));
    w.command(
        "save_task",
        json!({"id":id,"task":{"remove_tags":[next["id"]]}}),
    )?;
    assert_eq!(
        restore(&mut w, id, edit, "tag_ids")?["tag_ids"],
        json!([next["id"]])
    );
    Ok(())
}

#[test]
fn restoring_deleted_categories_cannot_drop_later_edits() -> Result<()> {
    let dir = tempdir()?;
    let mut w = Workspace::open(dir.path())?;
    let seed = w.command(
        "save_task",
        json!({"task":{"title":"A"},"new_tags":[{"name":"X"}],"new_list":{"name":"work"}}),
    )?;
    let id = &seed["id"];
    let first = &events(&mut w, id)?[0];
    w.command("delete_tag", json!({"id":seed["tag_ids"][0]}))?;
    w.command("delete_list", json!({"id":seed["list_id"]}))?;
    let active = w.command("create_tag", json!({"name":"X"}))?;
    w.command(
        "update_task",
        json!({"id":id,"notes":"keep","list_id":"inbox","add_tags":[active["id"]]}),
    )?;
    // The deleted tag still has a raw task relation, so an add-only check misses it.
    let before = w.sync_heads()?;
    for (field, error) in [
        ("tag_ids", "restore_tag_unavailable"),
        ("list_id", "restore_list_unavailable"),
    ] {
        assert_eq!(
            restore(&mut w, id, first, field).unwrap_err().to_string(),
            error
        );
    }
    drop(w);
    let mut w = Workspace::open(dir.path())?;
    assert_eq!(w.sync_heads()?, before);
    let task = w.command("get_task", json!({"id":id}))?;
    assert_eq!(task["tag_ids"], json!([active["id"]]));
    assert_eq!(task["list_id"], "inbox");
    assert_eq!(task["notes"], "keep");
    assert!(events(&mut w, id)?.contains(first));
    Ok(())
}
