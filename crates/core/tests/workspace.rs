//! Exercise the same workspace entry points used by the native host.
use anyhow::Result;
use listcove_core::Workspace;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{fs, time::Instant};
use tempfile::TempDir;

fn ws() -> Result<(TempDir, Workspace)> {
    let dir = TempDir::new()?;
    let workspace = Workspace::open(dir.path())?;
    Ok((dir, workspace))
}
fn call(w: &mut Workspace, op: &str, v: Value) -> Value {
    w.command(op, v).unwrap_or_else(|e| panic!("{op}: {e:#}"))
}
fn create(w: &mut Workspace, name: &str) -> Value {
    call(w, "save_task", json!({"task":{"title":name}}))
}
fn get(w: &mut Workspace, id: &Value) -> Value {
    call(w, "get_task", json!({"id":id}))
}
fn fork(w: &Workspace) -> Result<(TempDir, Workspace)> {
    let (dir, mut b) = ws()?;
    b.join_workspace(&w.workspace_id()?, &w.sync_snapshot()?)?;
    Ok((dir, b))
}
#[test]
fn actual_sqlite_version_reopen_and_atomic_receipts() -> Result<()> {
    let (dir, mut a) = ws()?;
    let version: String = a
        .connection()
        .query_row("SELECT sqlite_version()", [], |r| r.get(0))?;
    println!("ListCove workspace SELECT sqlite_version() = {version}");
    assert_eq!(version, "3.54.1");
    assert!(Workspace::open(dir.path()).is_err());
    let initial = call(&mut a, "snapshot", json!({}));
    let draft =
        json!({"new_list":{"name":"cancel me"},"new_tags":[{"name":"temp"}],"task":{"title":""}});
    assert!(a.command("save_task", draft).is_err());
    assert_eq!(call(&mut a, "snapshot", json!({})), initial);
    let request = json!({"tasks":[{"title":"First"},{"title":" "}]});
    assert!(
        a.command_idempotent("create_tasks", request, "alice", "retry")
            .is_err()
    );
    let good = json!({"tasks":[{"title":"有效"}]});
    a.connection().execute_batch("CREATE TEMP TRIGGER fail_native BEFORE INSERT ON native BEGIN SELECT RAISE(ABORT,'injected failure');END;")?;
    let before = a.sync_heads()?;
    let compound = json!({"new_list":{"name":"work"},"new_tags":[{"name":"later"}],"task":{"title":"valid"},"idempotency_key":"compound"});
    assert!(a.command("save_task", compound).is_err());
    assert_eq!(call(&mut a, "snapshot", json!({})), initial);
    assert!(
        a.command_idempotent("create_tasks", good.clone(), "alice", "retry")
            .is_err()
    );
    assert_eq!(a.sync_heads()?, before);
    assert_eq!(call(&mut a, "snapshot", json!({})), initial);
    a.connection().execute("DROP TRIGGER fail_native", [])?;
    let first = a.command_idempotent("create_tasks", good.clone(), "alice", "retry")?;
    drop(a);
    let mut a = Workspace::open(dir.path())?;
    assert_eq!(
        a.command_idempotent("create_tasks", good, "alice", "retry")?,
        first
    );
    assert!(
        a.command_idempotent(
            "create_tasks",
            json!({"tasks":[{"title":"different"}]}),
            "alice",
            "retry"
        )
        .is_err()
    );
    assert_eq!(call(&mut a, "search_tasks", json!({}))["total"], 1);
    Ok(())
}
#[test]
fn offline_candidates_deletion_tags_and_field_restore() -> Result<()> {
    let (_d, mut a) = ws()?;
    let task = create(&mut a, "original");
    let t = &task["id"];
    let tag = call(&mut a, "create_tag", json!({"name":"home"}));
    call(
        &mut a,
        "update_task",
        json!({"id":t,"add_tags":[tag["id"]]}),
    );
    let (_f, mut b) = fork(&a)?;
    call(
        &mut a,
        "update_task",
        json!({"id":t,"title":"A","remove_tags":[tag["id"]]}),
    );
    call(
        &mut a,
        "set_task_completed",
        json!({"id":t,"completed":true}),
    );
    call(
        &mut b,
        "update_task",
        json!({"id":t,"title":"B","notes":"keep","add_tags":[tag["id"]]}),
    );
    call(
        &mut b,
        "set_task_completed",
        json!({"id":t,"completed":false}),
    );
    let left = a.sync_snapshot()?;
    let right = b.sync_snapshot()?;
    a.sync_merge(&right)?;
    b.sync_merge(&left)?;
    a.sync_merge(&right)?;
    let both = get(&mut a, t);
    assert_eq!(both, get(&mut b, t));
    assert_eq!(both["state"], "open");
    assert_eq!(both["conflicts"]["decision"].as_array().unwrap().len(), 2);
    assert_eq!(both["conflicts"]["title"].as_array().unwrap().len(), 2);
    assert_eq!(both["notes"], "keep");
    assert_eq!(both["tag_ids"], json!([tag["id"]]));
    let events = call(&mut a, "history", json!({"id":t}));
    let event = events["events"]
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["op"] == "create_task")
        .unwrap();
    call(
        &mut a,
        "restore_field",
        json!({"id":t,"event_id":event["id"],"field":"title"}),
    );
    assert_eq!(get(&mut a, t)["title"], "original");
    assert_eq!(get(&mut a, t)["notes"], "keep");
    call(&mut a, "delete_task", json!({"id":t}));
    call(&mut b, "update_task", json!({"id":t,"notes":"offline"}));
    a.sync_merge(&b.sync_snapshot()?)?;
    let deleted = get(&mut a, t);
    assert_eq!(deleted["deleted"], true);
    assert_eq!(deleted["notes"], "offline");
    b.sync_merge(&a.sync_snapshot()?)?;
    call(&mut a, "restore_task", json!({"id":t}));
    call(&mut b, "delete_task", json!({"id":t}));
    a.sync_merge(&b.sync_snapshot()?)?;
    assert_eq!(get(&mut a, t)["deleted"], true);
    call(&mut a, "restore_task", json!({"id":t}));
    assert_eq!(get(&mut a, t)["deleted"], false);
    Ok(())
}
#[test]
fn ordering_and_projection_rebuild() -> Result<()> {
    let (dir, mut a) = ws()?;
    let one = create(&mut a, "one");
    let two = create(&mut a, "two");
    let three = create(&mut a, "three");
    let (_e, mut b) = fork(&a)?;
    let (i, j, k) = (&one["id"], &two["id"], &three["id"]);
    call(
        &mut a,
        "reorder",
        json!({"list_id":"inbox","order":[k,i,j]}),
    );
    call(
        &mut b,
        "reorder",
        json!({"list_id":"inbox","order":[j,k,i]}),
    );
    call(&mut b, "delete_task", json!({"id":j}));
    let new = create(&mut b, "four");
    let remote = b.sync_snapshot()?;
    a.connection().execute_batch("CREATE TEMP TRIGGER fail_save BEFORE INSERT ON native BEGIN SELECT RAISE(ABORT,'disk'); END;")?;
    let before = a.sync_heads()?;
    assert!(a.sync_merge(&remote).is_err());
    assert_eq!(a.sync_heads()?, before);
    a.connection().execute("DROP TRIGGER fail_save", [])?;
    a.sync_merge(&remote)?;
    b.sync_merge(&a.sync_snapshot()?)?;
    assert_eq!(get(&mut a, i), one);
    let manual = call(
        &mut a,
        "search_tasks",
        json!({"sort":"manual","list_ids":["inbox"]}),
    )["tasks"]
        .clone();
    assert_eq!(manual.as_array().unwrap().len(), 3);
    assert_eq!(manual[2]["id"], new["id"]);
    let snap = call(&mut a, "snapshot", json!({}));
    assert_eq!(
        snap["views"][0]["conflicts"]["order"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    a.connection().execute_batch("UPDATE native SET projection_heads='stale'; DELETE FROM activity; DELETE FROM conflict; DELETE FROM object;")?;
    drop(a);
    let mut a = Workspace::open(dir.path())?;
    assert_eq!(call(&mut a, "snapshot", json!({})), snap);
    let n: i64 = a.connection().query_row(
        "SELECT count(*) FROM conflict WHERE field='order'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(n, 1);
    assert!(
        !call(&mut a, "history", json!({"id":i}))["events"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    Ok(())
}
#[test]
fn independent_occurrence_fields_and_calendar_rules() -> Result<()> {
    let (_dir, mut a) = ws()?;
    let seed = create(&mut a, "seed");
    let id = &seed["id"];
    call(
        &mut a,
        "set_recurrence",
        json!({"id":id,"frequency":"monthly","start":"2024-01-31","timezone":"America/New_York"}),
    );
    let (_bdir, mut b) = fork(&a)?;
    let req = json!({"id":id,"through":"2024-04-30"});
    let generated = call(&mut a, "generate_occurrences", req.clone());
    assert_eq!(generated["ids"].as_array().unwrap().len(), 2);
    assert_eq!(call(&mut b, "generate_occurrences", req), generated);
    let occ = &generated["ids"][1];
    call(
        &mut a,
        "update_task",
        json!({"id":occ,"planned_date":"2024-04-01","title":"on A"}),
    );
    call(&mut b, "update_task", json!({"id":occ,"notes":"on B"}));
    a.sync_merge(&b.sync_snapshot()?)?;
    b.sync_merge(&a.sync_snapshot()?)?;
    let instance = get(&mut a, occ);
    assert_eq!(instance, get(&mut b, occ));
    assert_eq!(instance["notes"], "on B");
    assert_eq!(instance["title"], "on A");
    assert_eq!(instance["original_date"], "2024-03-31");
    assert_eq!(call(&mut a, "search_tasks", json!({}))["total"], 3);
    call(
        &mut a,
        "set_recurrence",
        json!({"id":id,"frequency":"yearly","start":"2024-02-29","timezone":"Pacific/Auckland"}),
    );
    let dates = call(
        &mut a,
        "generate_occurrences",
        json!({"id":id,"through":"2028-02-29"}),
    );
    assert_eq!(dates["ids"].as_array().unwrap().len(), 2);
    call(
        &mut b,
        "set_recurrence",
        json!({"id":id,"frequency":"weekly","start":"2024-03-10","timezone":"America/New_York"}),
    );
    a.sync_merge(&b.sync_snapshot()?)?;
    assert!(
        a.command(
            "generate_occurrences",
            json!({"id":id,"through":"2028-02-29"})
        )
        .is_err()
    );
    Ok(())
}
#[test]
fn generation_checks_the_reviewed_list_before_advancing_coverage() -> Result<()> {
    let (dir, mut w) = ws()?;
    let list = w.command("create_list", json!({"name":"Before"}))?;
    let task = w.command(
        "save_task",
        json!({"task":{"title":"Series","list_id":list["id"]}}),
    )?;
    let id = &task["id"];
    let series = w.command(
        "set_recurrence",
        json!({"id":id,"start":"2026-12-01","frequency":"daily","timezone":"UTC"}),
    )?;
    let renamed = w.command("rename_list", json!({"id":list["id"],"name":"After"}))?;
    assert_eq!(get(&mut w, id)["version"], series["version"]);
    let before = w.sync_heads()?;
    let generate = "generate_occurrences";
    let mut batch = json!({
        "id":id, "through":"2026-12-02", "expected_list_version":list["version"]
    });
    assert_eq!(
        w.command(generate, batch.clone()).unwrap_err().to_string(),
        "expected_version_required"
    );
    batch["expected_version"] = series["version"].clone();
    for invalid in [list["version"].clone(), Value::Null] {
        batch["expected_list_version"] = invalid;
        assert_eq!(
            w.command(generate, batch.clone()).unwrap_err().to_string(),
            "stale_version"
        );
    }
    batch["expected_list_version"] = renamed["version"].clone();
    let mut unknown = batch.clone();
    unknown["list_id"] = list["id"].clone();
    assert_eq!(
        w.command(generate, unknown).unwrap_err().to_string(),
        "unknown_field: list_id"
    );
    assert_eq!(w.sync_heads()?, before);
    drop(w);
    let mut w = Workspace::open(dir.path())?;
    assert_eq!(w.command("search_tasks", json!({}))?["total"], 1);
    let generated = w.command(generate, batch.clone())?;
    assert_eq!(generated["ids"].as_array().unwrap().len(), 2);
    for instance in generated["ids"].as_array().unwrap() {
        assert_eq!(get(&mut w, instance)["list_id"], list["id"]);
    }
    batch["expected_version"] = get(&mut w, id)["version"].clone();
    assert_eq!(w.command(generate, batch)?["ids"], json!([]));
    Ok(())
}

#[test]
fn series_generation_checks_known_list_deletion_and_keeps_offline_instances() -> Result<()> {
    let (dir, mut a) = ws()?;
    let task = a.command(
        "save_task",
        json!({"task":{"title":"template"},"new_list":{"name":"A"}}),
    )?;
    let id = &task["id"];
    let series = a.command(
        "set_recurrence",
        json!({"id":id,"start":"2026-12-01","frequency":"daily","timezone":"UTC"}),
    )?;
    let batch = json!({"id":id,"expected_version":series["version"],"through":"2026-12-02"});
    let (_bdir, mut b) = fork(&a)?;
    let (_cdir, mut offline) = fork(&a)?;
    a.command("delete_list", json!({"id":task["list_id"]}))?;
    b.sync_merge(&a.sync_snapshot()?)?;
    for w in [&mut a, &mut b] {
        // Local and already-synced deletion leave the template version unchanged.
        assert_eq!(get(w, id)["version"], series["version"]);
        let heads = w.sync_heads()?;
        let err = w
            .command("generate_occurrences", batch.clone())
            .unwrap_err();
        assert_eq!(err.to_string(), "recurrence_list_unavailable");
        assert_eq!(w.sync_heads()?, heads);
        assert_eq!(w.command("search_tasks", json!({}))?["total"], 1);
    }
    drop(a);
    let mut a = Workspace::open(dir.path())?;
    let moved = a.command("update_task", json!({"id":id,"list_id":"inbox"}))?;
    let generated = a.command(
        "generate_occurrences",
        json!({"id":id,"expected_version":moved["version"],"through":"2026-12-02"}),
    )?;
    // The rejected generation hasn't advanced the coverage cursor.
    let ids = generated["ids"].as_array().unwrap();
    assert_eq!(ids.len(), 2);
    for instance in ids {
        assert_eq!(get(&mut a, instance)["list_id"], "inbox");
    }
    // A peer that couldn't see the deletion may still have generated and edited them.
    assert_eq!(offline.command("generate_occurrences", batch)?, generated);
    offline.command("update_task", json!({"id":ids[0],"notes":"keep"}))?;
    b.sync_merge(&offline.sync_snapshot()?)?;
    offline.sync_merge(&b.sync_snapshot()?)?;
    for instance in ids {
        let row = get(&mut b, instance);
        assert_eq!(row, get(&mut offline, instance));
        assert_eq!(row["unassigned"], true);
    }
    assert_eq!(get(&mut b, &ids[0])["notes"], "keep");
    Ok(())
}

#[test]
fn category_first_edit_preserves_independent_fields_on_both_peers() -> Result<()> {
    let (dir, mut a) = ws()?;
    let group = a.command("create_group", json!({"name":"Home"}))?;
    let list = a.command("create_list", json!({"name":"A","group_id":group["id"]}))?;
    let mut input = json!({
        "id":list["id"],"name":"A","group_id":group["id"],"expected_version":list["version"]
    });
    let untouched = a.sync_heads()?;
    assert_eq!(a.command("rename_list", input.clone())?, list);
    assert_eq!(a.sync_heads()?, untouched);
    let (_peer_dir, mut b) = fork(&a)?;
    let mut ungroup = input.clone();
    ungroup["group_id"] = Value::Null;
    input["name"] = json!("B");
    a.command("rename_list", input)?;
    b.command("rename_list", ungroup)?;
    let left = a.sync_snapshot()?;
    let right = b.sync_snapshot()?;
    for _ in 0..2 {
        a.sync_merge(&right)?;
        b.sync_merge(&left)?;
    }
    drop(a);
    let mut a = Workspace::open(dir.path())?;
    let lists = a.command("list_lists", json!({}))?;
    assert_eq!(lists, b.command("list_lists", json!({}))?);
    let merged = lists["lists"]
        .as_array()
        .unwrap()
        .iter()
        .find(|l| l["id"] == list["id"])
        .unwrap();
    assert_eq!(merged["name"], "B");
    assert_eq!(merged["group_id"], Value::Null);
    assert_eq!(merged["conflicts"], json!({}));
    Ok(())
}

#[test]
fn category_conflicts_require_current_explicit_field_choices() -> Result<()> {
    let (dir, mut a) = ws()?;
    let first = a.command("create_group", json!({"name":"A"}))?;
    let other = a.command("create_group", json!({"name":"B"}))?;
    let list = a.command("create_list", json!({"name":"Base"}))?;
    let id = &list["id"];
    let (_peer_dir, mut b) = fork(&a)?;
    a.command(
        "rename_list",
        json!({"id":id,"name":"Left","group_id":first["id"]}),
    )?;
    b.command(
        "rename_list",
        json!({"id":id,"name":"Right","group_id":other["id"]}),
    )?;
    let peer = b.sync_snapshot()?;
    a.sync_merge(&peer)?;
    let current = a.command("list_lists", json!({}))?["lists"]
        .as_array()
        .unwrap()
        .iter()
        .find(|l| l["id"] == *id)
        .unwrap()
        .clone();
    assert_eq!(
        current["conflicts"]["group_id"].as_array().unwrap().len(),
        2
    );
    assert_eq!(current["conflicts"]["name"].as_array().unwrap().len(), 2);
    let before = a.sync_heads()?;
    assert_eq!(
        a.command(
            "rename_list",
            json!({"id":id,"name":current["name"],"group_id":current["group_id"]})
        )?,
        current
    );
    for patch in [
        json!({"id":id,"name":"replacement"}),
        json!({"id":id,"group_id":null}),
    ] {
        assert_eq!(
            a.command("rename_list", patch).unwrap_err().to_string(),
            "category_conflict"
        );
    }
    let mut choose = json!({"kind":"list","id":id,"field":"name","candidate":current["name"]});
    assert_eq!(
        a.command("resolve_category", choose.clone())
            .unwrap_err()
            .to_string(),
        "expected_version_required"
    );
    choose["expected_version"] = current["version"].clone();
    for (field, value) in [
        ("name", json!("forged")),
        ("group_id", Value::Null),
        ("deleted", json!(true)),
    ] {
        let mut invalid = choose.clone();
        invalid["field"] = json!(field);
        invalid["candidate"] = value;
        assert!(a.command("resolve_category", invalid).is_err());
    }
    assert_eq!(a.sync_heads()?, before);
    // Keeping the displayed winner is a real resolution, not a no-op.
    let resolved = a.command("resolve_category", choose.clone())?;
    assert_eq!(resolved["name"], current["name"]);
    assert_eq!(
        resolved["conflicts"],
        json!({"group_id":current["conflicts"]["group_id"]})
    );
    choose["field"] = json!("group_id");
    choose["candidate"] = first["id"].clone();
    assert_eq!(
        a.command("resolve_category", choose.clone())
            .unwrap_err()
            .to_string(),
        "stale_version"
    );
    choose["expected_version"] = resolved["version"].clone();
    a.command("delete_group", json!({"id":first["id"]}))?;
    assert_eq!(
        a.command("resolve_category", choose.clone())
            .unwrap_err()
            .to_string(),
        "not_found"
    );
    a.command("delete_group", json!({"id":other["id"]}))?;
    choose.as_object_mut().unwrap().remove("candidate");
    assert_eq!(
        a.command("resolve_category", choose.clone())
            .unwrap_err()
            .to_string(),
        "missing_category_candidate"
    );
    choose["candidate"] = Value::Null;
    let final_list = a.command("resolve_category", choose)?;
    assert_eq!(final_list["conflicts"], json!({}));
    assert_eq!(final_list["group_id"], Value::Null);
    a.sync_merge(&peer)?;
    b.sync_merge(&a.sync_snapshot()?)?;
    drop(a);
    let mut a = Workspace::open(dir.path())?;
    let lists = a.command("list_lists", json!({}))?;
    assert_eq!(lists, b.command("list_lists", json!({}))?);
    assert!(lists["lists"].as_array().unwrap().contains(&final_list));
    Ok(())
}

#[test]
fn task_detail_tracks_effective_categories_without_changing_the_task_version() -> Result<()> {
    let (_dir, mut w) = ws()?;
    let list = w.command("create_list", json!({"name":"A"}))?;
    let group = w.command("create_group", json!({"name":"Work"}))?;
    let task = w.command(
        "save_task",
        json!({
            "task":{"title":"Check","list_id":list["id"],
                    "due":{"at":"2026-12-17T23:15:00Z","timezone":"UTC"}},
            "new_tags":[{"name":"One"},{"name":"Two"},{"name":"Three"}]
        }),
    )?;
    let id = &task["id"];
    let detail = json!({"id":id,"include_list":true,"timezone":"UTC"});
    let mut scoped = detail.clone();
    scoped["expected_query"] = json!({"list_ids":[list["id"]]});
    assert_eq!(get(&mut w, id), task);
    assert_eq!(
        w.command("get_task", json!({"id":id,"include_list":false}))?,
        task
    );
    assert_eq!(
        w.command("get_task", json!({"id":id,"include_list":"true"}))
            .unwrap_err()
            .to_string(),
        "invalid_field: include_list"
    );

    let initial = w.command("get_task", scoped.clone())?;
    assert_eq!(initial["version"], task["version"]);
    assert_eq!(
        initial["active_list"],
        json!({"id":list["id"],"name":"A","version":list["version"]})
    );
    assert!(initial.get("unassigned").is_none());
    assert_eq!(initial["editor_times"]["due"]["local"], "2026-12-17T23:15");
    let renamed = w.command("rename_list", json!({"id":list["id"],"name":"D"}))?;
    let mut expected = initial;
    expected["active_list"]["name"] = json!("D");
    expected["active_list"]["version"] = renamed["version"].clone();
    assert_eq!(w.command("get_task", scoped.clone())?, expected);

    let grouped = w.command(
        "rename_list",
        json!({"id":list["id"],"name":"D","group_id":group["id"]}),
    )?;
    assert_ne!(renamed["version"], grouped["version"]);
    expected["active_list"]["version"] = grouped["version"].clone();
    assert_eq!(w.command("get_task", scoped.clone())?, expected);
    let tags = &task["tag_ids"];
    w.command("delete_tag", json!({"id":tags[1]}))?;
    expected["tag_ids"] = json!([tags[0], tags[2]]);
    assert_eq!(w.command("get_task", scoped.clone())?, expected);
    let hk = w.command(
        "get_task",
        json!({"id":id,"include_list":true,"timezone":"Asia/Hong_Kong"}),
    )?;
    assert_eq!(hk["editor_times"]["due"]["local"], "2026-12-18T07:15");
    assert_eq!(hk["version"], task["version"]);
    assert_eq!(hk["active_list"], expected["active_list"]);

    w.command("delete_list", json!({"id":list["id"]}))?;
    let heads = w.sync_heads()?;
    assert_eq!(
        w.command("get_task", scoped).unwrap_err().to_string(),
        "task_left_query"
    );
    expected["active_list"] = Value::Null;
    expected["unassigned"] = json!(true);
    assert_eq!(w.command("get_task", detail.clone())?, expected);
    assert_eq!(w.sync_heads()?, heads);

    // A receipt describes the task registers, not the active categories.
    let saved = w.command(
        "save_task",
        json!({"id":id,"expected_version":task["version"],"task":{"notes":"Still unassigned"}}),
    )?;
    assert_eq!(saved["tag_ids"], *tags);
    for field in ["active_list", "unassigned", "editor_times"] {
        assert!(saved.get(field).is_none());
    }
    let current = w.command("get_task", detail.clone())?;
    assert_eq!(current["version"], saved["version"]);
    assert_eq!(current.get("active_list"), Some(&Value::Null));
    assert_eq!(current["unassigned"], true);
    assert_eq!(current["tag_ids"], expected["tag_ids"]);
    w.command(
        "save_task",
        json!({"id":id,"expected_version":saved["version"],"task":{"list_id":"inbox"}}),
    )?;
    let reassigned = w.command("get_task", detail)?;
    assert_eq!(reassigned["active_list"]["id"], "inbox");
    assert!(reassigned.get("unassigned").is_none());
    Ok(())
}

#[test]
fn independent_edits_check_the_reviewed_list_even_when_the_task_version_matches() -> Result<()> {
    let (dir, mut w) = ws()?;
    let path = dir.path().join("proof.txt");
    let list = w.command("create_list", json!({"name":"A"}))?;
    let task = w.command(
        "save_task",
        json!({"task":{"list_id":list["id"],"title":"Check"}}),
    )?;
    let id = &task["id"];
    let step = w.command("add_step", json!({"id":id,"title":"Initial"}))?;
    let sid = &step["steps"][0]["id"];
    let before = w.sync_heads()?;
    let mut add = json!({"id":id,"title":"Second","expected_list_version":list["version"]});
    assert_eq!(
        w.command("add_step", add.clone()).unwrap_err().to_string(),
        "expected_version_required"
    );
    add["expected_version"] = step["version"].clone();
    add["expected_list_version"] = Value::Null;
    assert_eq!(
        w.command("add_step", add.clone()).unwrap_err().to_string(),
        "stale_version"
    );
    assert_eq!(w.sync_heads()?, before);

    let renamed = w.command("rename_list", json!({"id":list["id"],"name":"B"}))?;
    add["expected_list_version"] = list["version"].clone();
    assert_eq!(
        w.command("add_step", add.clone()).unwrap_err().to_string(),
        "stale_version"
    );
    add["expected_list_version"] = renamed["version"].clone();
    let reviewed = w.command("add_step", add)?;
    let (_peer_dir, mut peer) = fork(&w)?;
    peer.command("delete_list", json!({"id":list["id"]}))?;
    w.sync_merge(&peer.sync_snapshot()?)?;
    let unassigned = get(&mut w, id);
    assert_eq!(unassigned["version"], reviewed["version"]);
    let history = w.command("history", json!({"id":id}))?;
    let before = w.sync_heads()?;
    assert!(!path.try_exists()?);
    let rule = json!({"frequency":"daily","start":"2026-12-01","timezone":"UTC"});
    for (op, mut args) in [
        // No file exists yet. Reject the stale target before trying to read it.
        ("add_attachment", json!({"path":path})),
        ("remove_attachment", json!({"attachment_id":"missing"})),
        ("add_step", json!({"title":"Next"})),
        ("set_step", json!({"step_id":sid,"completed":true})),
        ("remove_step", json!({"step_id":sid})),
        ("resolve_step", json!({"step_id":sid,"candidate":null})),
        ("set_recurrence", rule.clone()),
    ] {
        args["id"] = id.clone();
        args["expected_version"] = reviewed["version"].clone();
        args["expected_list_version"] = renamed["version"].clone();
        assert_eq!(
            w.command(op, args).unwrap_err().to_string(),
            "stale_version",
            "{op}"
        );
    }
    assert_eq!(w.sync_heads()?, before);
    assert_eq!(get(&mut w, id), unassigned);
    assert_eq!(w.command("history", json!({"id":id}))?, history);
    assert!(!dir.path().join("attachments").try_exists()?);
    drop(w);
    let mut w = Workspace::open(dir.path())?;
    let mut row = get(&mut w, id);
    assert_eq!(row, unassigned);
    assert_eq!(row["unassigned"], true);
    assert_eq!(row["version"], reviewed["version"]);
    fs::write(&path, b"evidence")?;
    // Null means the user has now seen that this task is unassigned.
    for (op, mut args) in [
        ("add_step", json!({"title":"Next"})),
        ("set_step", json!({"step_id":sid,"completed":true})),
        ("remove_step", json!({"step_id":sid})),
        ("set_recurrence", rule),
        ("add_attachment", json!({"path":path})),
    ] {
        args["id"] = id.clone();
        args["expected_version"] = row["version"].clone();
        args["expected_list_version"] = Value::Null;
        row = w.command(op, args)?;
    }
    assert_eq!(row["steps"].as_array().unwrap().len(), 2);
    assert_eq!(row["recurrence"]["frequency"], "daily");
    let cleaned = w.command(
        "remove_attachment",
        json!({
            "id":id,"attachment_id":row["attachments"][0]["id"],
            "expected_version":row["version"],"expected_list_version":null
        }),
    )?;
    assert_eq!(cleaned["attachments"], json!([]));
    // Acknowledging that the task is unassigned permits editing it, but
    // doesn't provide a destination for newly generated tasks.
    let before = w.sync_heads()?;
    for (op, mut args, reason) in [
        (
            "generate_occurrences",
            json!({"through":"2026-12-02"}),
            "recurrence_list_unavailable",
        ),
        (
            "delete_task",
            json!({}),
            "unknown_field: expected_list_version",
        ),
    ] {
        args["id"] = id.clone();
        args["expected_version"] = cleaned["version"].clone();
        args["expected_list_version"] = Value::Null;
        assert_eq!(w.command(op, args).unwrap_err().to_string(), reason, "{op}");
    }
    assert_eq!(w.sync_heads()?, before);
    // A real step conflict can also be resolved after reviewing an unassigned task.
    let (_dir, mut concurrent) = fork(&w)?;
    let target = &cleaned["steps"][0]["id"];
    w.command("remove_step", json!({"id":id,"step_id":target}))?;
    concurrent.command(
        "set_step",
        json!({"id":id,"step_id":target,"completed":true}),
    )?;
    w.sync_merge(&concurrent.sync_snapshot()?)?;
    let merged = get(&mut w, id);
    let resolved = w.command(
        "resolve_step",
        json!({"id":id,"step_id":target,"candidate":null,
               "expected_version":merged["version"],"expected_list_version":null}),
    )?;
    assert_eq!(resolved["steps"].as_array().unwrap().len(), 1);
    assert!(resolved["conflicts"].as_object().unwrap().is_empty());
    Ok(())
}

#[test]
fn scoped_exchange_and_native_restore_with_real_file() -> Result<()> {
    let (dir, mut a) = ws()?;
    let raw = b"test\x00attachment\r\n\xff";
    let input = dir.path().join("sample.bin");
    fs::write(&input, raw)?;
    let task = call(
        &mut a,
        "save_task",
        json!({"new_list":{"name":"Picked"},"new_tags":[{"name":"Tag"}],"task":{"title":"Included"}}),
    );
    create(&mut a, "Excluded");
    let tid = &task["id"];
    call(&mut a, "add_step", json!({"id":tid,"title":"step one"}));
    let full = call(&mut a, "add_attachment", json!({"id":tid,"path":input}));
    let att = &full["attachments"][0];
    let sum = format!("{:x}", Sha256::digest(raw));
    assert_eq!(att["sha256"], sum);
    let doc = call(
        &mut a,
        "export_json",
        json!({"scope":"selected","ids":[tid],"include_attachments":true}),
    );
    assert_eq!(doc["tasks"].as_array().unwrap().len(), 1);
    assert!(!doc.to_string().contains("Excluded"));
    assert_eq!(doc["lists"].as_array().unwrap().len(), 1);
    assert_eq!(doc["tags"].as_array().unwrap().len(), 1);
    let (_dirb, mut b) = ws()?;
    let mut wrong_size = doc.clone();
    wrong_size["tasks"][0]["attachments"][0]["size"] = json!(raw.len() - 1);
    assert!(
        b.command("preview_import", json!({"document":wrong_size}))
            .is_err()
    );
    assert!(
        b.command(
            "import_json",
            json!({"document":wrong_size,"job_id":"bad_size"})
        )
        .is_err()
    );
    let req = json!({"job_id":"first","document":doc});
    let copy = call(&mut b, "import_json", req.clone());
    assert_eq!(call(&mut b, "import_json", req), copy);
    let imported = get(&mut b, &copy["ids"][0]);
    assert_ne!(imported["id"], *tid);
    assert_ne!(imported["list_id"], full["list_id"]);
    assert_eq!(imported["source"]["id"], *tid);
    assert_eq!(imported["steps"][0]["title"], "step one");
    assert_eq!(imported["attachments"][0]["sha256"], sum);
    let backup = dir.path().join("backup.lcbackup");
    call(&mut a, "backup", json!({"path":backup}));
    let (fresh, mut c) = ws()?;
    let result = call(&mut c, "restore_backup", json!({"path":backup}));
    assert_ne!(
        result["writer_id"],
        call(&mut a, "snapshot", json!({}))["writer_id"]
    );
    assert_eq!(get(&mut c, tid), full);
    assert_eq!(fs::read(fresh.path().join("attachments").join(&sum))?, raw);
    assert_eq!(
        call(&mut c, "history", json!({"id":tid})),
        call(&mut a, "history", json!({"id":tid}))
    );
    let (_d, mut damaged) = ws()?;
    let mut packed: Value = serde_json::from_slice(&fs::read(backup)?)?;
    packed["files"][&sum] = json!("AA==");
    assert!(
        damaged
            .join_workspace(&a.workspace_id()?, &serde_json::to_vec(&packed)?)
            .is_err()
    );
    assert_eq!(call(&mut damaged, "search_tasks", json!({}))["total"], 0);
    fs::remove_file(dir.path().join("attachments").join(&sum))?;
    let options = json!({"scope":"all","include_attachments":true});
    assert_eq!(call(&mut a, "preview_export", options.clone())["files"], 1);
    assert!(a.command("export_json", options).is_err());
    assert!(
        a.command("backup", json!({"path":dir.path().join("missing")}))
            .is_err()
    );
    assert!(!dir.path().join("missing").exists());
    Ok(())
}
#[test]
fn preserves_corrupt_and_future_stores() -> Result<()> {
    let (dir, mut w) = ws()?;
    create(&mut w, "remember");
    w.connection()
        .execute("UPDATE native SET blob=X'010203'", [])?;
    drop(w);
    assert!(Workspace::open(dir.path()).is_err());
    let c = listcove_core::rusqlite::Connection::open(dir.path().join("workspace.sqlite3"))?;
    let raw: Vec<u8> = c.query_row("SELECT blob FROM native", [], |r| r.get(0))?;
    assert_eq!(raw, [1, 2, 3]);
    c.pragma_update(None, "user_version", 99)?;
    assert!(Workspace::open(dir.path()).is_err());
    Ok(())
}
#[test]
#[ignore = "run explicitly to record a host-specific timing baseline"]
fn performance_baseline() -> Result<()> {
    for count in [50, 200, 500] {
        let d = TempDir::new()?;
        let start = Instant::now();
        let mut w = Workspace::open(d.path())?;
        let launch = start.elapsed();
        let start = Instant::now();
        for batch in (0..count).step_by(50) {
            call(
                &mut w,
                "create_tasks",
                json!({"tasks":(batch..batch+50).map(|i|json!({"title":format!("Task {i}")})).collect::<Vec<_>>()}),
            );
        }
        let batch = start.elapsed();
        drop(w);
        let start = Instant::now();
        let mut w = Workspace::open(d.path())?;
        let reopen = start.elapsed();
        let exported = call(&mut w, "export_json", json!({"scope":"all"}));
        let (_copy, mut copies) = ws()?;
        let request = json!({"job_id":"bench","document":exported});
        let start = Instant::now();
        assert_eq!(call(&mut copies, "import_json", request)["tasks"], count);
        let import = start.elapsed();
        let start = Instant::now();
        let task = create(&mut w, "late");
        let save = start.elapsed();
        let start = Instant::now();
        assert_eq!(
            call(&mut w, "search_tasks", json!({"text":"Task"}))["total"],
            count
        );
        let search = start.elapsed();
        let raw: Vec<u8> = w
            .connection()
            .query_row("SELECT blob FROM native", [], |r| r.get(0))?;
        let mut doc = automerge::AutoCommit::load(&raw)?;
        let start = Instant::now();
        let saved = doc.save();
        let serialize = start.elapsed();
        assert!(!saved.is_empty());
        let start = Instant::now();
        let bytes = w.sync_snapshot()?;
        let pack = start.elapsed();
        let (_d, mut peer) = ws()?;
        let start = Instant::now();
        peer.join_workspace(&w.workspace_id()?, &bytes)?;
        let join = start.elapsed();
        assert_eq!(get(&mut peer, &task["id"]), task);
        call(
            &mut w,
            "update_task",
            json!({"id":task["id"],"title":"left modification"}),
        );
        call(
            &mut peer,
            "update_task",
            json!({"id":task["id"],"notes":"right modification"}),
        );
        let start = Instant::now();
        w.sync_merge(&peer.sync_snapshot()?)?;
        peer.sync_merge(&w.sync_snapshot()?)?;
        let catchup = start.elapsed();
        assert_eq!(get(&mut peer, &task["id"]), get(&mut w, &task["id"]));
        println!(
            "tasks={} launch_empty={launch:?} reopen_populated={reopen:?} batches_of_50={batch:?} json_import={import:?} save_one={save:?} search={search:?} crdt_serialize={serialize:?} envelope={pack:?} fresh_peer_apply={join:?} local_offline_catchup={catchup:?} bytes={}",
            count,
            bytes.len()
        );
    }
    Ok(())
}

#[test]
fn five_export_scopes_match_shared_queries_and_dependencies() -> Result<()> {
    let (_dir, mut w) = ws()?;
    let group = call(&mut w, "create_group", json!({"name":"Home"}));
    let list = call(
        &mut w,
        "create_list",
        json!({"name":"Trips","group_id":group["id"]}),
    );
    let tag = call(&mut w, "create_tag", json!({"name":"A"}));
    let tag2 = call(&mut w, "create_tag", json!({"name":"B"}));
    let data = json!({"tasks":[
        {"title":"DST midnight","list_id":list["id"],"planned_date":"2024-03-10","due":{"at":"2024-03-10T06:30:00Z","timezone":"America/New_York"},"tag_ids":[tag["id"],tag2["id"]]},
        {"title":"Second","list_id":"inbox","tag_ids":[tag["id"]]},
        {"title":"Third","list_id":"inbox"}]});
    let created = call(&mut w, "create_tasks", data)["tasks"].clone();
    let two = json!([list["id"], "inbox"]);
    let both = json!([tag["id"], tag2["id"]]);
    let query = json!({"list_ids":two,"tag_ids":both,"tag_mode":"all"});
    let search = call(&mut w, "search_tasks", query.clone());
    assert_eq!(search["total"], 1);
    let options = [
        (json!({"scope":"all"}), 3),
        (json!({"scope":"group","group_id":group["id"]}), 1),
        (json!({"scope":"list","list_id":list["id"]}), 1),
        (json!({"scope":"filter","query":query}), 1),
        (json!({"scope":"selected","ids":[created[1]["id"]]}), 1),
    ];
    for (req, count) in options {
        let info = call(&mut w, "preview_export", req.clone());
        assert_eq!(info["tasks"], count);
        assert_eq!(info["revision"], w.sync_heads()?);
        let doc = call(&mut w, "export_json", req.clone());
        assert_eq!(doc["tasks"].as_array().unwrap().len(), count);
        let preview = call(&mut w, "preview_import", json!({"document":doc}));
        assert_eq!(preview["tasks"], count);
        if req["scope"] == "filter" {
            assert_eq!(doc["tasks"][0]["id"], search["tasks"][0]["id"]);
        }
    }
    let mut q = json!({"dimension":"due","from":"2024-03-10","to":"2024-03-10","timezone":"America/New_York"});
    assert_eq!(call(&mut w, "search_tasks", q.clone())["total"], 1);
    q["timezone"] = json!("America/Los_Angeles");
    assert_eq!(call(&mut w, "search_tasks", q)["total"], 0);
    assert_eq!(
        call(
            &mut w,
            "search_tasks",
            json!({"dimension":"planned","from":"2024-03-10","to":"2024-03-10","timezone":"America/Los_Angeles"})
        )["total"],
        1
    );
    call(&mut w, "delete_list", json!({"id":list["id"]}));
    assert_eq!(
        call(&mut w, "search_tasks", json!({"view":"unassigned"}))["total"],
        1
    );
    let empty = call(
        &mut w,
        "create_list",
        json!({"name":"Removed empty list","group_id":group["id"]}),
    );
    call(&mut w, "delete_list", json!({"id":empty["id"]}));
    for include_deleted in [false, true] {
        let options =
            json!({"scope":"group","group_id":group["id"],"include_deleted":include_deleted});
        let preview = call(&mut w, "preview_export", options.clone());
        let doc = call(&mut w, "export_json", options);
        let lists = doc["lists"].as_array().unwrap();
        // Neither deleted list contributes tasks to the old group. The trash
        // option still controls whether the list tombstones are present.
        assert_eq!(preview["tasks"], 0);
        assert_eq!(doc["tasks"], json!([]));
        assert_eq!(lists.iter().any(|l| l["id"] == list["id"]), include_deleted);
        assert_eq!(
            lists.iter().any(|l| l["id"] == empty["id"]),
            include_deleted
        );
        assert_eq!(
            call(&mut w, "preview_import", json!({"document":doc}))["tasks"],
            0
        );
    }
    Ok(())
}

#[test]
fn import_switches_series_on_only_by_explicit_choice() -> Result<()> {
    let (_a, mut w) = ws()?;
    let seed = create(&mut w, "week");
    call(
        &mut w,
        "set_recurrence",
        json!({"id":seed["id"],"frequency":"daily","start":"2024-03-09","timezone":"America/New_York"}),
    );
    let occ = call(
        &mut w,
        "generate_occurrences",
        json!({"id":seed["id"],"through":"2024-03-11"}),
    );
    assert_eq!(occ["ids"].as_array().unwrap().len(), 3);
    assert_eq!(
        call(
            &mut w,
            "generate_occurrences",
            json!({"id":seed["id"],"through":"2024-03-11"})
        )["ids"],
        json!([])
    );
    for include in [false, true] {
        let doc = call(
            &mut w,
            "export_json",
            json!({"scope":"all","include_series":include}),
        );
        let (_d, mut copy) = ws()?;
        call(
            &mut copy,
            "import_json",
            json!({"job_id":"test","document":doc}),
        );
        let rows = call(&mut copy, "snapshot", json!({}))["tasks"]
            .as_array()
            .unwrap()
            .clone();
        assert_eq!(rows.len(), 4);
        let next_seed = rows
            .iter()
            .find(|t| t["source"]["id"] == seed["id"])
            .unwrap();
        let op = json!({"id":next_seed["id"],"through":"2024-03-12"});
        if include {
            let dates = call(&mut copy, "generate_occurrences", op);
            assert_eq!(dates["ids"].as_array().unwrap().len(), 4);
            assert_eq!(call(&mut copy, "search_tasks", json!({}))["total"], 5);
        } else {
            assert!(copy.command("generate_occurrences", op).is_err());
        }
    }
    Ok(())
}

#[test]
fn extend_and_import_long_series_count_only_missing_occurrences() -> Result<()> {
    let (_dir, mut w) = ws()?;
    let series = create(&mut w, "long series")["id"].clone();
    let mut rule = json!({"id":series,"frequency":"daily","start":"2024-01-01","until":"2025-05-16","timezone":"UTC"});
    call(&mut w, "set_recurrence", rule.clone());
    let through = |id: &Value, day: &str| json!({"id":id,"through":day});
    let heads = w.sync_heads()?;
    let over_budget = w.command("generate_occurrences", through(&series, "2025-05-15"));
    assert!(over_budget.unwrap_err().to_string().contains("maximum 500"));
    assert_eq!(heads, w.sync_heads()?);
    for (day, expected) in [("2025-02-03", 400), ("2025-05-15", 101)] {
        let result = call(&mut w, "generate_occurrences", through(&series, day));
        assert_eq!(result["ids"].as_array().unwrap().len(), expected);
    }
    let oid = |series: &Value, date: &str| format!("r-{}-{date}", series.as_str().unwrap());
    call(
        &mut w,
        "update_task",
        json!({"id":oid(&series,"2024-01-10"),"planned_date":"2024-06-06"}),
    );
    call(
        &mut w,
        "delete_task",
        json!({"id":oid(&series,"2024-01-11")}),
    );
    let document = call(
        &mut w,
        "export_json",
        json!({"scope":"all","include_series":true,"include_deleted":true}),
    );
    let tasks = document["tasks"].as_array().unwrap();
    assert_eq!(tasks.len(), 502);
    let series_pos = tasks.iter().position(|task| task["id"] == series).unwrap();

    rule["until"] = json!("2025-05-17");
    call(&mut w, "set_recurrence", rule);
    let extra = call(
        &mut w,
        "generate_occurrences",
        through(&series, "2025-05-16"),
    );
    assert_eq!(extra["ids"], json!([oid(&series, "2025-05-16")]));

    let (dir, mut copy) = ws()?;
    let imported = call(
        &mut copy,
        "import_json",
        json!({"job_id":"long-series","document":document}),
    );
    let copied = &imported["ids"][series_pos];
    let next = through(copied, "2025-05-16");
    let result = call(&mut copy, "generate_occurrences", next.clone());
    // A copy has no cursor yet. Return every newly covered ID (existing API),
    // but only the last occurrence needed a new task and a generation event.
    assert_eq!(result["ids"].as_array().unwrap().len(), 502);
    assert_eq!(result["ids"][501], oid(copied, "2025-05-16"));
    drop(copy);
    let mut copy = Workspace::open(dir.path())?;
    assert_eq!(
        call(&mut copy, "generate_occurrences", next)["ids"],
        json!([])
    );
    assert_eq!(
        get(&mut copy, &json!(oid(copied, "2024-01-10")))["planned_date"],
        "2024-06-06"
    );
    assert_eq!(
        get(&mut copy, &json!(oid(copied, "2024-01-11")))["deleted"],
        true
    );
    let generated: i64 = copy.connection().query_row(
        "SELECT count(*) FROM activity WHERE json_extract(body,'$.op')='generate_occurrence'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(generated, 1);
    Ok(())
}

#[test]
fn fill_gaps_in_a_partial_series_after_changing_its_interval() -> Result<()> {
    let (_dir, mut w) = ws()?;
    let series = create(&mut w, "partial")["id"].clone();
    let mut rule =
        json!({"id":series,"frequency":"daily","start":"9999-12-25","timezone":"UTC","interval":3});
    call(&mut w, "set_recurrence", rule.clone());
    let request = json!({"id":series,"through":"9999-12-31"});
    let sparse = call(&mut w, "generate_occurrences", request.clone());
    assert_eq!(sparse["ids"].as_array().unwrap().len(), 3);
    // Change the interval; the old end date is no proof of coverage for this schedule.
    rule["interval"] = json!(1);
    call(&mut w, "set_recurrence", rule);
    let selected = json!([series, sparse["ids"][0], sparse["ids"][2]]);
    let doc = call(
        &mut w,
        "export_json",
        json!({"scope":"selected","ids":selected,"include_series":true}),
    );
    assert_eq!(
        call(&mut w, "generate_occurrences", request)["ids"]
            .as_array()
            .unwrap()
            .len(),
        7
    );
    let series_pos = doc["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .position(|t| t["id"] == series)
        .unwrap();
    let (_dir, mut copy) = ws()?;
    let imported = call(
        &mut copy,
        "import_json",
        json!({"job_id":"partial","document":doc}),
    );
    let copied = &imported["ids"][series_pos];
    let generated = call(
        &mut copy,
        "generate_occurrences",
        json!({"id":copied,"through":"9999-12-31"}),
    );
    assert_eq!(generated["ids"].as_array().unwrap().len(), 7);
    let gap = get(&mut copy, &generated["ids"][3]);
    assert_eq!(gap["original_date"], "9999-12-28");
    assert_eq!(gap["series_id"], *copied);
    assert_eq!(call(&mut copy, "search_tasks", json!({}))["total"], 8);
    Ok(())
}

#[test]
fn attachment_rollback_keeps_preexisting_objects_and_discards_its_new_file() -> Result<()> {
    let (dir, mut w) = ws()?;
    let task = create(&mut w, "file holder");
    let tid = task["id"].clone();
    let first = dir.path().join("first");
    fs::write(&first, b"first")?;
    call(&mut w, "add_attachment", json!({"id":tid,"path":first}));
    let second = dir.path().join("second");
    fs::write(&second, b"second")?;
    w.connection().execute_batch("CREATE TEMP TRIGGER force_error BEFORE INSERT ON native BEGIN SELECT RAISE(ABORT,'disk'); END;")?;
    assert!(
        w.command("add_attachment", json!({"id":tid,"path":second}))
            .is_err()
    );
    let dir = dir.path().join("attachments");
    assert_eq!(
        fs::read(dir.join(format!("{:x}", Sha256::digest(b"first"))))?,
        b"first"
    );
    assert!(
        !dir.join(format!("{:x}", Sha256::digest(b"second")))
            .exists()
    );
    assert_eq!(
        get(&mut w, &tid)["attachments"].as_array().unwrap().len(),
        1
    );
    Ok(())
}
#[test]
fn reminder_revision_tracks_only_the_shared_intent() -> Result<()> {
    let (_d, mut a) = ws()?;
    let t = create(&mut a, "alarm");
    let id = &t["id"];
    let instant = json!({"at":"2026-12-06T09:00:00Z","timezone":"Asia/Hong_Kong"});
    let initial = call(&mut a, "update_task", json!({"id":id,"reminder":instant}));
    let stamp = &initial["reminder_revision"];
    assert!(stamp.is_string());
    let edited = call(
        &mut a,
        "update_task",
        json!({"id":id,"notes":"ordinary edit"}),
    );
    assert_eq!(edited["reminder_revision"], *stamp);
    call(&mut a, "update_task", json!({"id":id,"reminder":null}));
    let restored = call(&mut a, "update_task", json!({"id":id,"reminder":instant}));
    assert_ne!(restored["reminder_revision"], *stamp);
    let (_b, mut peer) = fork(&a)?;
    assert_eq!(
        get(&mut peer, id)["reminder_revision"],
        restored["reminder_revision"]
    );
    assert!(
        call(&mut a, "export_json", json!({"scope":"all"}))["tasks"][0]
            .get("reminder_revision")
            .is_none()
    );
    Ok(())
}

#[test]
fn reminder_instants_rebuild_from_native_in_a_v1_workspace() -> Result<()> {
    let (dir, mut w) = ws()?;
    let stamps = ["2026-12-07t09:00:01.123Z", "2026-12-07T17:00:01.123+08:00"];
    let mut ids = Vec::new();
    for stamp in stamps {
        let task = call(
            &mut w,
            "save_task",
            json!({"task":{"title":"alarm","reminder":{"at":stamp,"timezone":"Asia/Hong_Kong"}}}),
        );
        assert_eq!(task["reminder_due_ms"], 1_796_634_001_123i64);
        ids.push(task["id"].clone());
    }
    let before = w.sync_heads()?;
    w.connection().execute_batch("UPDATE native SET projection_version=1; UPDATE object SET body=json_remove(body,'$.reminder_due_ms') WHERE kind='task'")?;
    drop(w);
    let mut w = Workspace::open(dir.path())?;
    assert_eq!(w.sync_heads()?, before);
    for (id, original) in ids.iter().zip(stamps) {
        let task = get(&mut w, id);
        assert_eq!(task["reminder"]["at"], original);
        assert_eq!(task["reminder_due_ms"], 1_796_634_001_123i64);
    }
    let export = call(&mut w, "export_json", json!({"scope":"all"}));
    assert!(
        export["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .all(|t| t.get("reminder_due_ms").is_none())
    );
    let cleared = call(&mut w, "update_task", json!({"id":ids[0],"reminder":null}));
    assert!(cleared.get("reminder_due_ms").is_none());
    Ok(())
}

#[test]
fn three_branch_delivery_permutations_agree_with_native_winner() -> Result<()> {
    use automerge::{ROOT, ReadDoc};
    let (_d, mut origin) = ws()?;
    let task = create(&mut origin, "original");
    let id = task["id"].as_str().unwrap();
    let mut peers = Vec::new();
    for _ in 0..3 {
        let (dir, mut peer) = fork(&origin)?;
        let writer = call(&mut peer, "workspace_meta", json!({}))["writer_id"]
            .as_str()
            .unwrap()
            .to_owned();
        peers.push((writer, dir, peer));
    }
    peers.sort_by(|a, b| a.0.cmp(&b.0));
    let mut packets = Vec::new();
    for ((_, _, mut peer), title) in peers.into_iter().zip(["X", "Y", "X"]) {
        call(&mut peer, "update_task", json!({"id":id,"title":title}));
        packets.push(peer.sync_snapshot()?);
    }
    let mut expected = None;
    for order in [
        [0, 1, 2],
        [0, 2, 1],
        [1, 0, 2],
        [1, 2, 0],
        [2, 0, 1],
        [2, 1, 0],
    ] {
        let (_d, mut peer) = fork(&origin)?;
        for n in order {
            peer.sync_merge(&packets[n])?;
        }
        peer.sync_merge(&packets[order[0]])?;
        let t = get(&mut peer, &json!(id));
        let raw: Vec<u8> = peer
            .connection()
            .query_row("SELECT blob FROM native", [], |r| r.get(0))?;
        let doc = automerge::AutoCommit::load(&raw)?;
        let (scalar, _) = doc.get(ROOT, format!("o|task|{id}|title"))?.unwrap();
        let native: Value = serde_json::from_str(scalar.as_str().unwrap())?;
        assert_eq!(t["title"], native);
        assert_eq!(t["conflicts"]["title"].as_array().unwrap().len(), 2);
        let evidence = json!({"task":t,"events":call(&mut peer,"history",json!({"id":id}))});
        if let Some(ref known) = expected {
            assert_eq!(&evidence, known);
        } else {
            expected = Some(evidence);
        }
    }
    Ok(())
}
